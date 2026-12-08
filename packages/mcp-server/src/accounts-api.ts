/**
 * Account management for a trusted backend (fam), on the MCP port.
 *
 * Every route requires `Authorization: Bearer <AULA_MCP_TOKEN>`. The query
 * form used by Home Assistant's MCP client is not accepted here. When the
 * token is unset the routes refuse, rather than falling open.
 *
 * Nothing on these routes is logged with a token, a MitID username, a CPR,
 * or a message body.
 */

import { mkdir, rm } from 'node:fs/promises';
import type { Logger } from '@aula-mcp/aula-auth';
import { silentLogger } from '@aula-mcp/aula-auth';
import type { Context, Hono } from 'hono';
import {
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

export interface AccountApiOptions {
  root: string;
  hub: AccountHub;
  logger?: Logger;
  /** Defaults to `process.env` at request time. */
  env?: Record<string, string | undefined>;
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
