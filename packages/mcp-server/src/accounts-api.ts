/**
 * Account management for a trusted backend (fam), on the MCP port.
 *
 * Every route requires `Authorization: Bearer <AULA_MCP_TOKEN>`. The query
 * form used by Home Assistant's MCP client is not accepted here. When the
 * token is unset the routes refuse, rather than falling open.
 *
 * Nothing on these routes is logged with a token, a MitID username, a CPR,
 * or a message body.
 *
 * `POST /accounts/:accountId/messages/reply` sends one reply as that parent.
 * It is not gated by `AULA_MCP_WRITE`. The MCP tool stays unregistered.
 */

import { mkdir, rm } from 'node:fs/promises';
import type { Logger } from '@aula-mcp/aula-auth';
import { silentLogger } from '@aula-mcp/aula-auth';
import type { Context, Hono } from 'hono';
import {
  ACCOUNT_HEADER,
  type AccountHub,
  AccountSelectionError,
  accountDir,
  describeAccount,
  listAccountIds,
  openAccountStore,
  parseAccountId,
} from './accounts.ts';
import { mountMitidLogin } from './login-routes.ts';
import { bearerTokenMatches, resolveMcpToken } from './mcp-auth.ts';
import {
  type AccountReplyClient,
  accountHeaderConflict,
  classifyReplyFailure,
  openAccountReplyClient,
  parseReplyBody,
} from './message-reply.ts';
import { plainTextToHtml } from './tools.ts';

export interface AccountApiOptions {
  root: string;
  hub: AccountHub;
  logger?: Logger;
  /** Defaults to `process.env` at request time. */
  env?: Record<string, string | undefined>;
  /**
   * Opens the Aula client for a reply. Tests inject this. Production uses
   * the hub context for that account id only.
   */
  openReplyClient?: (accountId: string) => Promise<AccountReplyClient>;
}

export function mountAccountApi(app: Hono, options: AccountApiOptions): void {
  const logger = options.logger ?? silentLogger;
  const env = options.env ?? process.env;

  const requireBearer = async (
    c: Context,
    next: () => Promise<void>,
  ): Promise<Response | undefined> => {
    const expected = resolveMcpToken(env);
    if (!expected) {
      return c.json({ error: 'AULA_MCP_TOKEN is not configured' }, 401);
    }
    if (!bearerTokenMatches(c.req.raw, expected)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    await next();
    return undefined;
  };

  app.use('/accounts', requireBearer);
  app.use('/accounts/*', requireBearer);

  app.get('/accounts', async (c) => {
    const ids = await listAccountIds(options.root);
    const accounts = [];
    for (const id of ids) {
      accounts.push({ id, ...(await statusFor(options, id)) });
    }
    return c.json({ accounts });
  });

  mountMitidLogin(app, {
    logger,
    prefix: '/accounts/:accountId',
    accountIdFor: (c) => {
      try {
        return parseAccountId(c.req.param('accountId'));
      } catch {
        return undefined;
      }
    },
    storeFor: async (c) => {
      const id = parseAccountId(c.req.param('accountId'));
      await mkdir(accountDir(options.root, id), { recursive: true });
      return openAccountStore(options.root, id);
    },
    onStored: (accountId) => {
      if (accountId) options.hub.dispose(accountId);
    },
  });

  app.get('/accounts/:accountId/status', async (c) => {
    const id = idOr400(c);
    if (id instanceof Response) return id;
    if (!(await accountExists(options.root, id))) {
      return c.json({ error: `No Aula account "${id}"` }, 404);
    }
    return c.json({ id, ...(await statusFor(options, id)) });
  });

  app.post('/accounts/:accountId/logout', async (c) => {
    const id = idOr400(c);
    if (id instanceof Response) return id;
    if (!(await accountExists(options.root, id))) {
      return c.json({ error: `No Aula account "${id}"` }, 404);
    }
    await openAccountStore(options.root, id).clear();
    options.hub.dispose(id);
    return c.json({ ok: true, id });
  });

  app.delete('/accounts/:accountId', async (c) => {
    const id = idOr400(c);
    if (id instanceof Response) return id;
    options.hub.dispose(id);
    await rm(accountDir(options.root, id), { recursive: true, force: true });
    return c.json({ ok: true, id });
  });

  app.post('/accounts/:accountId/messages/reply', (c) => replyToThread(c, options, logger));
}

/**
 * Send as the path account. A present `X-Aula-Account` must name that same
 * account. The handler does not read another account's store or client.
 */
async function replyToThread(
  c: Context,
  options: AccountApiOptions,
  logger: Logger,
): Promise<Response> {
  let id: string;
  try {
    id = parseAccountId(c.req.param('accountId'));
  } catch (err) {
    if (err instanceof AccountSelectionError) {
      logger.error('accounts.reply.rejected', { error: 'invalid_account' });
      return c.json({ sent: false, error: 'invalid_account', message: err.message }, 400);
    }
    throw err;
  }

  const conflict = accountHeaderConflict(id, c.req.header(ACCOUNT_HEADER));
  if (conflict) {
    logger.error('accounts.reply.rejected', { account: id, error: conflict.error });
    return c.json(
      { sent: false, error: conflict.error, accountId: id, message: conflict.message },
      400,
    );
  }

  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    logger.error('accounts.reply.rejected', { account: id, error: 'invalid_json' });
    return c.json(
      { sent: false, error: 'invalid_json', accountId: id, message: 'invalid JSON body' },
      400,
    );
  }

  const parsed = parseReplyBody(payload);
  if (!parsed.ok) {
    logger.error('accounts.reply.rejected', { account: id, error: 'invalid_body' });
    return c.json(
      { sent: false, error: 'invalid_body', accountId: id, message: parsed.message },
      400,
    );
  }

  if (!(await accountExists(options.root, id))) {
    logger.error('accounts.reply.rejected', { account: id, error: 'not_found' });
    return c.json(
      { sent: false, error: 'not_found', accountId: id, message: `No Aula account "${id}".` },
      404,
    );
  }

  const login = await loginStatus(options, id, logger);
  if (login !== 'ok') {
    logger.error('accounts.reply.rejected', { account: id, error: login });
    const message =
      login === 'login_needed'
        ? `Aula account "${id}" is not logged in. The reply was not sent.`
        : `Aula account "${id}" must log in again. The reply was not sent.`;
    return c.json({ sent: false, error: login, accountId: id, message }, 409);
  }

  const open =
    options.openReplyClient ?? ((accountId) => openAccountReplyClient(options.hub, accountId));
  try {
    const client = await open(id);
    await client.replyToThread(parsed.threadId, plainTextToHtml(parsed.text));
  } catch (err) {
    options.hub.noteRefreshResult(id, err);
    const failure = classifyReplyFailure(id, parsed.threadId, err);
    logger.error('accounts.reply.failed', {
      account: id,
      threadId: parsed.threadId,
      error: err instanceof Error ? err.name : 'Error',
      status: failure.httpStatus,
    });
    return c.json(failure.body, failure.httpStatus);
  }

  logger.info('accounts.reply.sent', { account: id, threadId: parsed.threadId });
  return c.json({ sent: true, accountId: id, threadId: parsed.threadId });
}

async function loginStatus(
  options: AccountApiOptions,
  id: string,
  logger: Logger,
): Promise<'ok' | 'login_needed' | 'expired'> {
  try {
    const record = await openAccountStore(options.root, id).load();
    return describeAccount(record, options.hub.refreshHasFailed(id)).status;
  } catch (err) {
    logger.error('accounts.reply.status_failed', {
      account: id,
      error: err instanceof Error ? err.name : 'Error',
    });
    return 'expired';
  }
}

function idOr400(c: Context): string | Response {
  try {
    return parseAccountId(c.req.param('accountId'));
  } catch (err) {
    if (err instanceof AccountSelectionError) return c.json({ error: err.message }, 400);
    throw err;
  }
}

async function accountExists(root: string, id: string): Promise<boolean> {
  const ids = await listAccountIds(root);
  return ids.includes(id);
}

async function statusFor(
  options: AccountApiOptions,
  id: string,
): Promise<{ status: string; identity_name: string | null; expires_at: number | null }> {
  try {
    const record = await openAccountStore(options.root, id).load();
    return describeAccount(record, options.hub.refreshHasFailed(id));
  } catch (err) {
    options.logger?.error('accounts.status_failed', {
      account: id,
      name: err instanceof Error ? err.name : 'Error',
    });
    return { status: 'expired', identity_name: null, expires_at: null };
  }
}
