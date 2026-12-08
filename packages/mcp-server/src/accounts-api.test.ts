import { describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AulaTokens,
  EncryptedFileTokenStore,
  type StoredTokenRecord,
  silentLogger,
} from '@aula-mcp/aula-auth';
import { Hono } from 'hono';
import { AccountHub, accountDir } from './accounts.ts';
import { mountAccountApi } from './accounts-api.ts';

const TOKEN = 'test-bearer-token';

function appFor(root: string): Hono {
  const app = new Hono();
  const hub = new AccountHub({ root, logger: silentLogger });
  mountAccountApi(app, { root, hub, logger: silentLogger, env: { AULA_MCP_TOKEN: TOKEN } });
  return app;
}

function bearer(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${TOKEN}`);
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
    access_token: 'access',
    refresh_token: 'refresh',
    token_type: 'Bearer',
    expires_in: 3600,
    expires_at: now + 3600,
    obtained_at: now,
  };
  const record: StoredTokenRecord = {
    version: 1,
    username: 'not-returned',
    tokens,
    identityName: name,
    saved_at: now,
  };
  await store.save(record);
}

describe('account API auth', () => {
  test('refuses missing, wrong, and query-string tokens', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-api-'));
    const app = appFor(root);
    const url = 'http://test/accounts';

    expect((await app.fetch(new Request(url))).status).toBe(401);
    expect((await app.fetch(new Request(`${url}?token=${TOKEN}`))).status).toBe(401);
    const wrong = new Request(url, { headers: { authorization: 'Bearer nope' } });
    expect((await app.fetch(wrong)).status).toBe(401);

    const open = new Hono();
    mountAccountApi(open, {
      root,
      hub: new AccountHub({ root, logger: silentLogger }),
      logger: silentLogger,
      env: {},
    });
    const unset = await open.fetch(new Request(url, bearer()));
    expect(unset.status).toBe(401);
    expect(await unset.json()).toEqual({ error: 'AULA_MCP_TOKEN is not configured' });
  });

  test('status, logout and delete stay on that account and omit the username', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-api-'));
    const app = appFor(root);
    await saveLogin(root, 'lasse', 'Lasse');
    await saveLogin(root, 'maria', 'Maria');

    const listed = await app.fetch(new Request('http://test/accounts', bearer()));
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      accounts: Array<{ id: string; status: string; identity_name: string }>;
    };
    expect(body.accounts.map((a) => a.id)).toEqual(['lasse', 'maria']);
    expect(JSON.stringify(body)).not.toContain('not-returned');
    expect(JSON.stringify(body)).not.toContain('access');

    const maria = await app.fetch(new Request('http://test/accounts/maria/status', bearer()));
    expect(await maria.json()).toMatchObject({ id: 'maria', status: 'ok', identity_name: 'Maria' });

    const bad = await app.fetch(new Request('http://test/accounts/Lasse/status', bearer()));
    expect(bad.status).toBe(400);

    const missingUser = await app.fetch(
      new Request('http://test/accounts/lasse/login/start', bearer({ method: 'POST', body: '{}' })),
    );
    expect(missingUser.status).toBe(400);

    const events = await app.fetch(
      new Request('http://test/accounts/lasse/login/events', bearer()),
    );
    expect(events.status).toBe(400);

    await app.fetch(new Request('http://test/accounts/maria/logout', bearer({ method: 'POST' })));
    const after = await app.fetch(new Request('http://test/accounts/maria/status', bearer()));
    expect(await after.json()).toMatchObject({ status: 'login_needed', identity_name: null });
    const lasse = await app.fetch(new Request('http://test/accounts/lasse/status', bearer()));
    expect(await lasse.json()).toMatchObject({ status: 'ok', identity_name: 'Lasse' });

    await app.fetch(new Request('http://test/accounts/maria', bearer({ method: 'DELETE' })));
    const gone = await app.fetch(new Request('http://test/accounts/maria/status', bearer()));
    expect(gone.status).toBe(404);
  });
});
