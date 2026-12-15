/**
 * Send one reply in an existing Aula thread, as one parent account.
 *
 * This is the fam backend route. It is not an MCP tool: `aula.messages.reply`
 * stays behind `AULA_MCP_WRITE`, with its preview step, and this add-on does
 * not set that variable. Nothing here is logged with the message text, a
 * token, a MitID username, or a CPR.
 */

import { AulaMaintenanceError, TokenStoreError } from '@aula-mcp/aula-auth';
import { AulaApiError, AulaStepUpRequiredError } from '@aula-mcp/aula-client';
import {
  type AccountHub,
  AccountSelectionError,
  isRefreshRejected,
  parseAccountId,
} from './accounts.ts';
import { plainTextToHtml } from './tools.ts';

/** Same cap as the MCP tool's `text` field. JavaScript string length. */
export const MAX_REPLY_CHARS = 5000;

export interface AccountReplyClient {
  replyToThread(threadId: number, html: string): Promise<unknown>;
}

export type ParsedReplyBody =
  | { ok: true; threadId: number; text: string }
  | { ok: false; message: string };

export function parseReplyBody(value: unknown): ParsedReplyBody {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'body must be a JSON object' };
  }
  const body = value as Record<string, unknown>;
  const threadId = body.threadId;
  if (typeof threadId !== 'number' || !Number.isSafeInteger(threadId) || threadId <= 0) {
    return { ok: false, message: 'threadId must be a positive integer' };
  }
  const text = body.text;
  if (typeof text !== 'string') {
    return { ok: false, message: 'text must be a string' };
  }
  if (text.length < 1 || text.length > MAX_REPLY_CHARS) {
    return { ok: false, message: `text must be 1–${MAX_REPLY_CHARS} characters` };
  }
  if (plainTextToHtml(text).length === 0) {
    return { ok: false, message: 'text must not be blank' };
  }
  return { ok: true, threadId, text };
}

export interface AccountHeaderConflict {
  error: 'invalid_account' | 'account_mismatch';
  message: string;
}

/**
 * The path is the account. A missing header agrees with the path. A header
 * that names another account is a refusal — the reply is not sent as either.
 */
export function accountHeaderConflict(
  pathId: string,
  header: string | null | undefined,
): AccountHeaderConflict | undefined {
  const raw = header?.trim() ?? '';
  if (!raw) return undefined;
  let selected: string;
  try {
    selected = parseAccountId(raw);
  } catch (err) {
    if (err instanceof AccountSelectionError) {
      return { error: 'invalid_account', message: err.message };
    }
    throw err;
  }
  if (selected === pathId) return undefined;
  return {
    error: 'account_mismatch',
    message:
      `X-Aula-Account "${selected}" does not match path account "${pathId}". ` +
      'The reply was not sent.',
  };
}

export interface ReplyErrorBody {
  sent: false;
  error: string;
  message: string;
  accountId?: string;
  threadId?: number;
  /** Aula's HTTP status, or its envelope code when HTTP was 200. */
  status?: number;
}

export interface ReplyFailure {
  httpStatus: 403 | 409 | 502 | 503;
  body: ReplyErrorBody;
}

/**
 * Map a send failure to a response that does not repeat `err.message` or
 * `err.body`. Those can echo the reply or carry a response snippet.
 */
export function classifyReplyFailure(
  accountId: string,
  threadId: number,
  err: unknown,
): ReplyFailure {
  const where = { accountId, threadId };
  if (err instanceof AulaStepUpRequiredError) {
    return failure(
      403,
      'step_up_required',
      `Aula requires a MitID step-up for account "${accountId}". The reply was not sent.`,
      where,
    );
  }
  if (err instanceof AulaMaintenanceError) {
    return failure(
      503,
      'aula_unavailable',
      'Aula is down for maintenance. The reply was not sent.',
      where,
    );
  }
  if (err instanceof AulaApiError) {
    const status = aulaStatus(err);
    if (status === 401) {
      return failure(
        409,
        'expired',
        `Aula account "${accountId}" must log in again. The reply was not sent.`,
        { ...where, status },
      );
    }
    const httpStatus = status === 403 ? 403 : 502;
    return failure(
      httpStatus,
      'aula_rejected',
      'Aula refused the reply for this account. The reply was not sent.',
      status === undefined ? where : { ...where, status },
    );
  }
  if (err instanceof TokenStoreError && /No tokens/i.test(err.message)) {
    return failure(
      409,
      'login_needed',
      `Aula account "${accountId}" is not logged in. The reply was not sent.`,
      where,
    );
  }
  if (isRefreshRejected(err)) {
    return failure(
      409,
      'expired',
      `Aula account "${accountId}" must log in again. The reply was not sent.`,
      where,
    );
  }
  if (isNetworkError(err)) {
    return failure(502, 'network', 'Could not reach Aula. The reply was not sent.', where);
  }
  return failure(502, 'send_failed', 'The reply was not sent.', where);
}

function failure(
  httpStatus: ReplyFailure['httpStatus'],
  error: string,
  message: string,
  extra: { accountId: string; threadId?: number; status?: number },
): ReplyFailure {
  const body: ReplyErrorBody = { sent: false, error, message, accountId: extra.accountId };
  if (extra.threadId !== undefined) body.threadId = extra.threadId;
  if (extra.status !== undefined) body.status = extra.status;
  return { httpStatus, body };
}

/** HTTP status, or the envelope code when Aula answered HTTP 200 with an error. */
function aulaStatus(err: AulaApiError): number | undefined {
  if (err.status !== 200) return err.status;
  const match = /^API error code (\d+)\b/.exec(err.message);
  return match?.[1] ? Number(match[1]) : undefined;
}

function isNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT' || code === 'ECONNRESET'
  );
}

/**
 * Open the Aula client for this account id and no other. Caller has already
 * checked that the account is logged in.
 */
export async function openAccountReplyClient(
  hub: AccountHub,
  accountId: string,
): Promise<AccountReplyClient> {
  const ctx = hub.contextFor(accountId);
  try {
    const client = await ctx.getClient();
    // Same guardian-profile priming as aula.messages.reply.
    await ctx.getGuardianUserId();
    hub.noteRefreshResult(accountId, undefined);
    return client;
  } catch (err) {
    hub.noteRefreshResult(accountId, err);
    throw err;
  }
}
