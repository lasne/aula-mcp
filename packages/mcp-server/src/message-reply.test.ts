import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AulaMaintenanceError,
  type AulaTokens,
  EncryptedFileTokenStore,
  type Logger,
  MemoryTokenStore,
  OAuthError,
  type StoredTokenRecord,
  silentLogger,
  TokenStoreError,
} from '@aula-mcp/aula-auth';
import { AulaApiError, AulaStepUpRequiredError } from '@aula-mcp/aula-client';
import { Hono } from 'hono';
import { AccountHub, accountDir } from './accounts.ts';
import { mountAccountApi } from './accounts-api.ts';
import {
  type AccountReplyClient,
  accountHeaderConflict,
  classifyReplyFailure,
  MAX_REPLY_CHARS,
  openAccountReplyClient,
  parseReplyBody,
} from './message-reply.ts';
import { registerTools } from './tools.ts';

const TOKEN = 'test-bearer-token-not-in-logs';
const SECRET = 'HemmeligSætning-010203-1234';
const USERNAME = 'mitid-user-not-in-logs';

function captureLogger(): { logger: Logger; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const push =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      events.push({ level, message, ...meta });
    };
  return {
    events,
    logger: { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') },
  };
}

function bearer(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${TOKEN}`);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  return { ...init, headers };
}

async function saveLogin(root: string, id: string, name: string): Promise<void> {
  const dir = accountDir(root, id);
  const store = new EncryptedFileTokenStore({
    filePath: join(dir, 'tokens.json'),
    keyFilePath: join(dir, '.key'),
  });
  const now = Math.floor(Date.now() / 1000);
  const tokens: AulaTokens = {
    access_token: 'access-token-not-in-logs',
    refresh_token: 'refresh-token-not-in-logs',
    token_type: 'Bearer',
    expires_in: 3600,
    expires_at: now + 3600,
    obtained_at: now,
  };
  const record: StoredTokenRecord = {
    version: 1,
    username: USERNAME,
    tokens,
    identityName: name,
    saved_at: now,
  };
  await store.save(record);
}

interface ReplyHarness {
  app: Hono;
  hub: AccountHub;
  events: Array<Record<string, unknown>>;
  sent: Array<{ accountId: string; threadId: number; html: string }>;
}

function harness(
  root: string,
  openReplyClient?: (accountId: string) => Promise<AccountReplyClient>,
): ReplyHarness {
  const app = new Hono();
  const hub = new AccountHub({ root, logger: silentLogger });
  const { logger, events } = captureLogger();
  const sent: ReplyHarness['sent'] = [];
  const open =
    openReplyClient ??
    ((accountId: string) =>
      Promise.resolve({
        async replyToThread(threadId: number, html: string) {
          sent.push({ accountId, threadId, html });
        },
      }));
  mountAccountApi(app, {
    root,
    hub,
    logger,
    env: { AULA_MCP_TOKEN: TOKEN },
    openReplyClient: open,
  });
  return { app, hub, events, sent };
}

function reply(accountId: string, body: unknown, headers?: Record<string, string>): Request {
  return new Request(
    `http://test/accounts/${accountId}/messages/reply`,
    bearer({
      method: 'POST',
      body: JSON.stringify(body),
      headers,
    }),
  );
}

describe('parseReplyBody', () => {
  test('accepts a positive integer thread and plain text', () => {
    expect(parseReplyBody({ threadId: 42, text: 'Tak' })).toEqual({
      ok: true,
      threadId: 42,
      text: 'Tak',
    });
  });

  test('rejects a string thread id, a blank body, and text past the cap', () => {
    expect(parseReplyBody({ threadId: '42', text: 'Tak' }).ok).toBe(false);
    expect(parseReplyBody({ threadId: 42, text: '\n\n  ' })).toMatchObject({
      ok: false,
      message: 'text must not be blank',
    });
    expect(parseReplyBody({ threadId: 42, text: 'a'.repeat(MAX_REPLY_CHARS + 1) })).toMatchObject({
      ok: false,
      message: `text must be 1–${MAX_REPLY_CHARS} characters`,
    });
  });
});

describe('accountHeaderConflict', () => {
  test('an omitted header agrees, and a different account does not', () => {
    expect(accountHeaderConflict('maria', undefined)).toBeUndefined();
    expect(accountHeaderConflict('maria', ' maria ')).toBeUndefined();
    expect(accountHeaderConflict('maria', 'lasse')?.error).toBe('account_mismatch');
    expect(accountHeaderConflict('maria', 'Lasse')?.error).toBe('invalid_account');
  });
});

describe('classifyReplyFailure', () => {
  test('does not copy the error message or the Aula body', () => {
    const api = new AulaApiError(
      `API error code 403: ${SECRET}`,
      200,
      'https://www.aula.dk/api/v24/?method=messaging.reply',
      SECRET,
    );
    const refused = classifyReplyFailure('maria', 42, api);
    expect(refused.httpStatus).toBe(403);
    expect(refused.body).toMatchObject({ sent: false, error: 'aula_rejected', status: 403 });
    expect(JSON.stringify(refused)).not.toContain(SECRET);

    const blown = classifyReplyFailure('maria', 42, new Error(SECRET));
    expect(blown.body.error).toBe('send_failed');
    expect(JSON.stringify(blown)).not.toContain(SECRET);

    const down = classifyReplyFailure('maria', 42, new TypeError(`fetch failed ${SECRET}`));
    expect(down.body.error).toBe('network');
    expect(JSON.stringify(down)).not.toContain(SECRET);
  });

  test('maps step-up, maintenance, a rejected refresh, and a missing login', () => {
    expect(classifyReplyFailure('lasse', 7, new AulaStepUpRequiredError(SECRET)).body.error).toBe(
      'step_up_required',
    );
    expect(classifyReplyFailure('lasse', 7, new AulaMaintenanceError('reply')).httpStatus).toBe(
      503,
    );
    expect(classifyReplyFailure('lasse', 7, new OAuthError('invalid_grant')).body.error).toBe(
      'expired',
    );
    expect(
      classifyReplyFailure(
        'lasse',
        7,
        new TokenStoreError('No tokens on disk. Run `aula login` first.'),
      ).body.error,
    ).toBe('login_needed');
    const http401 = new AulaApiError(
      'API returned status 401',
      401,
      'https://www.aula.dk/api',
      SECRET,
    );
    expect(classifyReplyFailure('lasse', 7, http401)).toMatchObject({
      httpStatus: 409,
      body: { error: 'expired', status: 401 },
    });
    expect(JSON.stringify(classifyReplyFailure('lasse', 7, http401))).not.toContain(SECRET);
  });
});

describe('openAccountReplyClient', () => {
  test('loads only the named account and does not treat a missing login as a rejected refresh', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-open-'));
    const loads: string[] = [];
    const hub = new AccountHub({
      root,
      logger: silentLogger,
      storeFor: (id) => {
        loads.push(id);
        return new MemoryTokenStore();
      },
    });
    await expect(openAccountReplyClient(hub, 'maria')).rejects.toBeInstanceOf(TokenStoreError);
    expect(loads).toEqual(['maria']);
    expect(hub.refreshHasFailed('maria')).toBe(false);
    hub.dispose('maria');
  });
});

describe('POST /accounts/:id/messages/reply', () => {
  test('refuses a missing, wrong, or query-string token and does not send', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-auth-'));
    const { app, sent } = harness(root);
    const url = 'http://test/accounts/maria/messages/reply';
    const body = JSON.stringify({ threadId: 1, text: SECRET });

    expect((await app.fetch(new Request(url, { method: 'POST', body }))).status).toBe(401);
    expect(
      (await app.fetch(new Request(`${url}?token=${TOKEN}`, { method: 'POST', body }))).status,
    ).toBe(401);
    const wrong = await app.fetch(
      new Request(url, { method: 'POST', body, headers: { authorization: 'Bearer nope' } }),
    );
    expect(wrong.status).toBe(401);
    expect(sent).toEqual([]);

    const open = new Hono();
    mountAccountApi(open, {
      root,
      hub: new AccountHub({ root, logger: silentLogger }),
      logger: silentLogger,
      env: {},
    });
    const unset = await open.fetch(new Request(url, bearer({ method: 'POST', body })));
    expect(unset.status).toBe(401);
    expect(await unset.json()).toEqual({ error: 'AULA_MCP_TOKEN is not configured' });
  });

  test('sends immediately as the path account and returns no message text', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-send-'));
    const { app, sent, events } = harness(root);
    await saveLogin(root, 'lasse', 'Lasse');
    await saveLogin(root, 'maria', 'Maria');

    const res = await app.fetch(reply('maria', { threadId: 42, text: `Tak <3\n\n${SECRET}` }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true, accountId: 'maria', threadId: 42 });
    expect(sent).toEqual([
      { accountId: 'maria', threadId: 42, html: `<p>Tak &lt;3</p><p>${SECRET}</p>` },
    ]);
    const leaked = JSON.stringify(events);
    expect(leaked).not.toContain(SECRET);
    expect(leaked).not.toContain(TOKEN);
    expect(leaked).not.toContain(USERNAME);
    expect(leaked).not.toContain('access-token-not-in-logs');
  });

  test('a matching X-Aula-Account is accepted and a different one sends nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-header-'));
    const { app, sent } = harness(root);
    await saveLogin(root, 'lasse', 'Lasse');
    await saveLogin(root, 'maria', 'Maria');

    const ok = await app.fetch(
      reply('maria', { threadId: 7, text: 'Tak' }, { 'x-aula-account': 'maria' }),
    );
    expect(ok.status).toBe(200);
    expect(sent.map((call) => call.accountId)).toEqual(['maria']);

    const mismatch = await app.fetch(
      reply('maria', { threadId: 7, text: SECRET }, { 'x-aula-account': 'lasse' }),
    );
    expect(mismatch.status).toBe(400);
    const mismatchBody = await mismatch.json();
    expect(mismatchBody).toMatchObject({ sent: false, error: 'account_mismatch' });
    expect(JSON.stringify(mismatchBody)).not.toContain(SECRET);
    expect(sent).toHaveLength(1);
  });

  test('refuses an account that is missing, logged out, or expired without opening a client', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-login-'));
    let opened = false;
    const { app, hub } = harness(root, async () => {
      opened = true;
      throw new Error('should not open');
    });
    await saveLogin(root, 'lasse', 'Lasse');
    await mkdir(accountDir(root, 'maria'), { recursive: true });

    const missing = await app.fetch(reply('nope', { threadId: 1, text: SECRET }));
    const missingBody = await missing.json();
    expect(missing.status).toBe(404);
    expect(missingBody).toMatchObject({ sent: false, error: 'not_found' });

    const loggedOut = await app.fetch(reply('maria', { threadId: 1, text: SECRET }));
    const loggedOutBody = await loggedOut.json();
    expect(loggedOut.status).toBe(409);
    expect(loggedOutBody).toMatchObject({
      sent: false,
      error: 'login_needed',
      accountId: 'maria',
    });

    hub.noteRefreshResult('lasse', new OAuthError('invalid_grant'));
    const expired = await app.fetch(reply('lasse', { threadId: 1, text: SECRET }));
    const expiredBody = await expired.json();
    expect(expired.status).toBe(409);
    expect(expiredBody).toMatchObject({ sent: false, error: 'expired', accountId: 'lasse' });
    expect(opened).toBe(false);
    expect(JSON.stringify({ missingBody, loggedOutBody, expiredBody })).not.toContain(SECRET);
  });

  test('the default client is the path account, and a refusal does not echo Aula', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-default-'));
    const loads: string[] = [];
    const app = new Hono();
    const hub = new AccountHub({
      root,
      logger: silentLogger,
      storeFor: (id) => {
        loads.push(id);
        return {
          async load() {
            throw new OAuthError('invalid_grant');
          },
          async save() {},
          async clear() {},
        };
      },
    });
    const { logger, events } = captureLogger();
    mountAccountApi(app, { root, hub, logger, env: { AULA_MCP_TOKEN: TOKEN } });
    await saveLogin(root, 'lasse', 'Lasse');
    await saveLogin(root, 'maria', 'Maria');

    const res = await app.fetch(reply('maria', { threadId: 9, text: SECRET }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ sent: false, error: 'expired', accountId: 'maria' });
    expect(loads).toEqual(['maria']);
    expect(hub.refreshHasFailed('maria')).toBe(true);
    expect(hub.refreshHasFailed('lasse')).toBe(false);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain(USERNAME);
    hub.dispose('maria');
  });

  test('an Aula refusal is returned without the reply text or the response body', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-reject-'));
    const { app, events } = harness(root, async () => ({
      async replyToThread() {
        throw new AulaApiError(
          `API error code 403: ${SECRET}`,
          200,
          'https://www.aula.dk/api/v24/?access_token=should-not-leak',
          SECRET,
        );
      },
    }));
    await saveLogin(root, 'maria', 'Maria');
    const res = await app.fetch(reply('maria', { threadId: 42, text: SECRET }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({
      sent: false,
      error: 'aula_rejected',
      accountId: 'maria',
      threadId: 42,
      status: 403,
    });
    const dumped = JSON.stringify({ body, events });
    expect(dumped).not.toContain(SECRET);
    expect(dumped).not.toContain('should-not-leak');
    expect(dumped).not.toContain(TOKEN);
    expect(dumped).not.toContain(USERNAME);
  });

  test('rejects a bad body before opening a client', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-reply-body-'));
    let opened = false;
    const { app, events } = harness(root, async () => {
      opened = true;
      throw new Error('should not open');
    });
    await saveLogin(root, 'maria', 'Maria');
    const res = await app.fetch(
      reply('maria', { threadId: 1, text: `${'x'.repeat(MAX_REPLY_CHARS)}${SECRET}` }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ sent: false, error: 'invalid_body' });
    expect(opened).toBe(false);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});

describe('write tools stay unregistered', () => {
  test('the reply route does not turn on AULA_MCP_WRITE tools', () => {
    const names: string[] = [];
    const previousWrite = process.env.AULA_MCP_WRITE;
    const previousRaw = process.env.AULA_MCP_RAW;
    delete process.env.AULA_MCP_WRITE;
    delete process.env.AULA_MCP_RAW;
    try {
      registerTools(
        {
          registerTool(name: string) {
            names.push(name);
          },
        } as unknown as Parameters<typeof registerTools>[0],
        {} as Parameters<typeof registerTools>[1],
      );
    } finally {
      if (previousWrite === undefined) delete process.env.AULA_MCP_WRITE;
      else process.env.AULA_MCP_WRITE = previousWrite;
      if (previousRaw === undefined) delete process.env.AULA_MCP_RAW;
      else process.env.AULA_MCP_RAW = previousRaw;
    }
    expect(names).not.toContain('aula.messages.reply');
    expect(names).not.toContain('aula.messages.mark_read');
    expect(names).not.toContain('aula.presence.set_template');
    expect(names).not.toContain('aula.presence.report_sick');
    expect(names).not.toContain('aula.raw_request');
  });
});
