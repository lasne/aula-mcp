import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AulaHttpClient,
  type AulaTokens,
  MemoryTokenStore,
  type StoredTokenRecord,
  silentLogger,
} from '@aula-mcp/aula-auth';
import {
  AccountHub,
  AccountSelectionError,
  accountAls,
  accountDir,
  DEFAULT_ACCOUNT_ID,
  describeAccount,
  migrateLegacyTokenStore,
  resolveRequestAccount,
} from './accounts.ts';
import { sensitiveMemoryFor } from './sensitive-gate.ts';

function tokens(name: string): StoredTokenRecord {
  const now = Math.floor(Date.now() / 1000);
  const aula: AulaTokens = {
    access_token: `access-${name}`,
    refresh_token: `refresh-${name}`,
    token_type: 'Bearer',
    expires_in: 3600,
    expires_at: now + 3600,
    obtained_at: now,
  };
  return {
    version: 1,
    username: `${name}@example.test`,
    tokens: aula,
    identityName: name,
    saved_at: now,
  };
}

describe('account ids and migration', () => {
  test('rejects path traversal and empty ids', () => {
    expect(() => accountDir('/data/aula-mcp', '../etc')).toThrow(AccountSelectionError);
    expect(() => accountDir('/data/aula-mcp', 'Lasse')).toThrow(AccountSelectionError);
    expect(() => accountDir('/data/aula-mcp', '')).toThrow(AccountSelectionError);
    expect(accountDir('/data/aula-mcp', 'lasse')).toBe('/data/aula-mcp/accounts/lasse');
  });

  test('moves a root tokens.json into accounts/default once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-accounts-'));
    await writeFile(join(root, 'tokens.json'), '{"from":"root"}');
    await writeFile(join(root, '.key'), 'key');
    await writeFile(join(root, 'cookies.json'), '{"session":"root"}');
    await mkdir(join(root, 'transcripts'));
    await writeFile(join(root, 'transcripts', 'login.jsonl'), '{}\n');

    expect(await migrateLegacyTokenStore(root)).toBe('migrated');
    expect(await readFile(join(root, 'accounts', 'default', 'tokens.json'), 'utf8')).toBe(
      '{"from":"root"}',
    );
    expect(await readFile(join(root, 'accounts', 'default', '.key'), 'utf8')).toBe('key');
    expect(await readFile(join(root, 'accounts', 'default', 'cookies.json'), 'utf8')).toContain(
      'root',
    );
    expect(
      await readFile(join(root, 'accounts', 'default', 'transcripts', 'login.jsonl'), 'utf8'),
    ).toBe('{}\n');
    await expect(stat(join(root, 'tokens.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    await writeFile(join(root, 'tokens.json'), '{"from":"later"}');
    expect(await migrateLegacyTokenStore(root)).toBe('skipped');
    expect(await readFile(join(root, 'accounts', 'default', 'tokens.json'), 'utf8')).toBe(
      '{"from":"root"}',
    );
    expect(await readFile(join(root, 'tokens.json'), 'utf8')).toBe('{"from":"later"}');
  });

  test('resolveRequestAccount stays compatible until a second account exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aula-resolve-'));
    expect(await resolveRequestAccount(root, null)).toBe(DEFAULT_ACCOUNT_ID);

    await mkdir(accountDir(root, 'lasse'), { recursive: true });
    expect(await resolveRequestAccount(root, null)).toBe('lasse');
    expect(await resolveRequestAccount(root, 'lasse')).toBe('lasse');

    await mkdir(accountDir(root, 'maria'), { recursive: true });
    await expect(resolveRequestAccount(root, null)).rejects.toThrow(/X-Aula-Account/);
    expect(await resolveRequestAccount(root, 'maria')).toBe('maria');
    await expect(resolveRequestAccount(root, '../maria')).rejects.toThrow(AccountSelectionError);
    await expect(resolveRequestAccount(root, 'unknown')).rejects.toThrow(/No Aula account/);
  });
});

describe('per-account context', () => {
  test('cookie jars do not cross HTTP clients, and contexts are distinct', async () => {
    const left = new AulaHttpClient();
    const right = new AulaHttpClient();
    await left.jar.storeFromResponse(
      new Headers({ 'set-cookie': 'sid=lasse; Path=/' }),
      'https://www.aula.dk/',
    );
    expect(await left.jar.getCookieValue('https://www.aula.dk/', 'sid')).toBe('lasse');
    expect(await right.jar.getCookieValue('https://www.aula.dk/', 'sid')).toBeUndefined();

    const lasse = new MemoryTokenStore();
    const maria = new MemoryTokenStore();
    await lasse.save(tokens('Lasse'));
    await maria.save(tokens('Maria'));
    const hub = new AccountHub({
      root: '/unused',
      logger: silentLogger,
      storeFor: (id) => (id === 'lasse' ? lasse : maria),
    });
    expect(hub.contextFor('lasse')).not.toBe(hub.contextFor('maria'));
    expect(hub.contextFor('lasse')).toBe(hub.contextFor('lasse'));
  });

  test('concurrent requests keep their own tokens and sensitive-thread memory', async () => {
    const lasse = new MemoryTokenStore();
    const maria = new MemoryTokenStore();
    await lasse.save(tokens('Lasse'));
    await maria.save(tokens('Maria'));
    const hub = new AccountHub({
      root: '/unused',
      logger: silentLogger,
      storeFor: (id) => (id === 'lasse' ? lasse : maria),
    });
    const proxy = hub.proxy();
    const memory = sensitiveMemoryFor(proxy);

    await Promise.all([
      accountAls.run('lasse', async () => {
        await proxy.getClient();
        memory.remember(11);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(proxy.record?.identityName).toBe('Lasse');
        expect(proxy.record?.tokens.access_token).toBe('access-Lasse');
        expect(memory.has(11)).toBe(true);
        expect(memory.has(22)).toBe(false);
      }),
      accountAls.run('maria', async () => {
        await proxy.getClient();
        memory.remember(22);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(proxy.record?.identityName).toBe('Maria');
        expect(proxy.record?.tokens.access_token).toBe('access-Maria');
        expect(memory.has(22)).toBe(true);
        expect(memory.has(11)).toBe(false);
      }),
    ]);
  });

  test('describeAccount reports login_needed, ok, and a rejected refresh', () => {
    expect(describeAccount(null, false).status).toBe('login_needed');
    const record = tokens('Lasse');
    expect(describeAccount(record, false)).toMatchObject({
      status: 'ok',
      identity_name: 'Lasse',
    });
    expect(describeAccount(record, true).status).toBe('expired');
    expect(
      describeAccount({ ...record, tokens: { ...record.tokens, refresh_token: '' } }, false).status,
    ).toBe('expired');
  });
});
