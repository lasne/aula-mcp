/**
 * One MitID session per account id.
 *
 * The add-on used to keep a single encrypted `tokens.json` under
 * `AULA_MCP_DIR`. Parents now each have a directory:
 *
 *   accounts/<account_id>/tokens.json
 *   accounts/<account_id>/.key
 *
 * Upstream shares one AulaContext (and therefore one cookie jar and one
 * token refresh) across every MCP session. That is right for one login and
 * wrong for two: this module keeps a context per account id and selects it
 * from the request, so Lasse's cookies never ride on Maria's calls.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  EncryptedFileTokenStore,
  type Logger,
  OAuthError,
  type StoredTokenRecord,
  type TokenStore,
  type WireTracer,
} from '@aula-mcp/aula-auth';
import { AulaContext } from './aula-context.ts';

export const DEFAULT_ACCOUNT_ID = 'default';
export const ACCOUNT_HEADER = 'x-aula-account';

/** Lowercase, so paths cannot escape the accounts directory. */
const ACCOUNT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export class AccountSelectionError extends Error {
  override readonly name = 'AccountSelectionError';
}

export function isAccountId(value: string): boolean {
  return ACCOUNT_ID_RE.test(value);
}

export function parseAccountId(raw: string | undefined): string {
  const id = (raw ?? '').trim();
  if (!isAccountId(id)) {
    throw new AccountSelectionError(
      'Account id must be 1–32 characters: a lowercase letter, then letters, digits, "_" or "-"',
    );
  }
  return id;
}

export function accountDir(root: string, id: string): string {
  return join(root, 'accounts', parseAccountId(id));
}

export function openAccountStore(root: string, id: string): EncryptedFileTokenStore {
  const dir = accountDir(root, id);
  return new EncryptedFileTokenStore({
    filePath: join(dir, 'tokens.json'),
    keyFilePath: join(dir, '.key'),
  });
}

export async function listAccountIds(root: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(join(root, 'accounts'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const ids: string[] = [];
  for (const name of names) {
    if (!isAccountId(name)) continue;
    const info = await stat(join(root, 'accounts', name));
    if (info.isDirectory()) ids.push(name);
  }
  ids.sort();
  return ids;
}

/**
 * Move a pre-multi-account bundle (`tokens.json` at the root of
 * `AULA_MCP_DIR`) into `accounts/default`. Skipped once any account
 * directory exists, so a later logout is not undone by the old file.
 */
export async function migrateLegacyTokenStore(root: string): Promise<'migrated' | 'skipped'> {
  const legacyTokens = join(root, 'tokens.json');
  let legacyExists = true;
  try {
    await stat(legacyTokens);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') legacyExists = false;
    else throw err;
  }
  if (!legacyExists) return 'skipped';
  const existing = await listAccountIds(root);
  if (existing.length > 0) return 'skipped';

  const dest = accountDir(root, DEFAULT_ACCOUNT_ID);
  await mkdir(dest, { recursive: true });
  for (const name of ['tokens.json', '.key', 'cookies.json']) {
    await moveIfPresent(join(root, name), join(dest, name));
  }
  await moveIfPresent(join(root, 'transcripts'), join(dest, 'transcripts'));
  return 'migrated';
}

async function moveIfPresent(from: string, to: string): Promise<void> {
  try {
    await stat(from);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  await rename(from, to);
}

export interface AccountStatus {
  status: 'ok' | 'login_needed' | 'expired';
  identity_name: string | null;
  /** Access-token expiry, unix seconds. Absent when nobody is logged in. */
  expires_at: number | null;
}

/**
 * `expired` means the stored session can no longer be refreshed (the last
 * refresh was rejected, or there is no refresh token). A live access token,
 * or a refresh token we have not seen fail, is `ok` — the server renews it.
 */
export function describeAccount(
  record: StoredTokenRecord | null,
  refreshFailed: boolean,
): AccountStatus {
  if (!record) return { status: 'login_needed', identity_name: null, expires_at: null };
  const identity_name = record.identityName ?? null;
  const expires_at = record.tokens.expires_at;
  if (refreshFailed || !record.tokens.refresh_token) {
    return { status: 'expired', identity_name, expires_at };
  }
  return { status: 'ok', identity_name, expires_at };
}

export function isRefreshRejected(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof OAuthError || err.name === 'OAuthError') return true;
  return /invalid_grant/i.test(err.message);
}

/**
 * Which account an MCP request uses.
 *
 * No header and at most one account: that account, or `default` when nobody
 * has logged in yet (the previous single-login behaviour).
 * No header and two or more accounts: error. The caller must say which parent.
 * A header names that account and nothing else — it is not created here.
 */
export async function resolveRequestAccount(root: string, header: string | null): Promise<string> {
  const requested = header?.trim() ?? '';
  if (requested) {
    const id = parseAccountId(requested);
    const ids = await listAccountIds(root);
    if (!ids.includes(id)) {
      throw new AccountSelectionError(
        `No Aula account "${id}". Log in with the account API first.`,
      );
    }
    return id;
  }
  const ids = await listAccountIds(root);
  if (ids.length <= 1) return ids[0] ?? DEFAULT_ACCOUNT_ID;
  throw new AccountSelectionError(
    `Multiple Aula accounts (${ids.join(', ')}). Send the X-Aula-Account header.`,
  );
}

export const accountAls = new AsyncLocalStorage<string>();

export function currentAccountId(): string {
  const id = accountAls.getStore();
  if (!id) {
    throw new AccountSelectionError('No Aula account is selected for this request.');
  }
  return id;
}

export interface AccountHubOptions {
  root: string;
  logger: Logger;
  tracer?: WireTracer;
  /** Tests inject stores. Production opens the encrypted file for the id. */
  storeFor?: (id: string) => TokenStore;
}

/**
 * One AulaContext per account id: own token file, own HTTP client, own
 * cookie jar, own caches, own refresh. MCP sessions share the hub and pick
 * a context per request.
 */
export class AccountHub {
  private readonly contexts = new Map<string, AulaContext>();
  private readonly refreshFailed = new Set<string>();
  private readonly options: AccountHubOptions;

  constructor(options: AccountHubOptions) {
    this.options = options;
  }

  get root(): string {
    return this.options.root;
  }

  contextFor(id: string): AulaContext {
    const accountId = parseAccountId(id);
    const existing = this.contexts.get(accountId);
    if (existing) return existing;
    const store = this.options.storeFor
      ? this.options.storeFor(accountId)
      : openAccountStore(this.root, accountId);
    const ctx = new AulaContext({
      logger: this.options.logger,
      store,
      ...(this.options.tracer ? { tracer: this.options.tracer } : {}),
    });
    this.contexts.set(accountId, ctx);
    return ctx;
  }

  /** Drop cookies, caches and the token-file watcher for this account. */
  dispose(id: string): void {
    const accountId = parseAccountId(id);
    const ctx = this.contexts.get(accountId);
    this.contexts.delete(accountId);
    this.refreshFailed.delete(accountId);
    ctx?.dispose();
  }

  refreshHasFailed(id: string): boolean {
    return this.refreshFailed.has(id);
  }

  noteRefreshResult(id: string, err: unknown | undefined): void {
    if (err === undefined) {
      this.refreshFailed.delete(id);
      return;
    }
    if (isRefreshRejected(err)) this.refreshFailed.add(id);
  }

  /**
   * Forwards every call to the account selected on this async context.
   * `sensitiveMemoryKey` is per account too, so withheld thread ids do not
   * cross parents.
   */
  proxy(): AulaContext {
    const hub = this;
    return new Proxy({} as AulaContext, {
      get(_target, prop) {
        if (prop === 'sensitiveMemoryKey') {
          return () => hub.contextFor(currentAccountId());
        }
        if (prop === 'then') return undefined;
        const id = currentAccountId();
        const ctx = hub.contextFor(id);
        const value: unknown = Reflect.get(ctx, prop, ctx);
        if (typeof value !== 'function') return value;
        if (prop === 'getClient' || prop === 'refreshIfExpiringWithin') {
          return async (...args: unknown[]) => {
            try {
              const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(
                ctx,
                args,
              );
              hub.noteRefreshResult(id, undefined);
              return result;
            } catch (err) {
              hub.noteRefreshResult(id, err);
              throw err;
            }
          };
        }
        return (value as (...a: unknown[]) => unknown).bind(ctx);
      },
    });
  }
}
