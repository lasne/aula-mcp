/**
 * MitID login over HTTP: start, SSE events, identity choice.
 *
 * The Ingress UI mounts this at `/login/*` for the migrated default account.
 * The account API mounts the same handlers under `/accounts/:accountId/login/*`
 * so a trusted backend can run one login per parent. Each mount has its own
 * session map; the MitID HTTP client inside a login is created per attempt
 * and is not the account's AulaContext.
 *
 * Event payloads (QR, OTP, identity names) go to the client. They are not
 * written to the log. Neither are tokens, usernames, or message bodies.
 */

import {
  AulaHttpClient,
  AulaLoginClient,
  type IdentityOption,
  type Logger,
  type StoredTokenRecord,
  type TokenStore,
} from '@aula-mcp/aula-auth';
import type { Context, Hono } from 'hono';
import { type SSEStreamingApi, streamSSE } from 'hono/streaming';
import QRCode from 'qrcode';

/** How long a login waits for the identity picker before it is dropped. */
const IDENTITY_PICK_TIMEOUT_MS = 5 * 60 * 1000;

interface LoginSession {
  sessionId: string;
  username: string;
  /** Set when this login belongs to an account id. Not a MitID username. */
  accountId?: string;
  stream?: SSEStreamingApi;
  pendingIdentity: ((index: number) => void) | null;
  bufferedEvents: Array<{ event: string; data: string }>;
  abort: AbortController;
  terminal?: { event: 'success' | 'error'; data: string };
  done: Promise<void>;
  signalDone: () => void;
}

export interface MitidLoginOptions {
  logger: Logger;
  /** `''` for the Ingress UI, `'/accounts/:accountId'` for the account API. */
  prefix?: string;
  storeFor: (c: Context) => Promise<TokenStore> | TokenStore;
  /** Account id for logs and for dropping that account's cached context. */
  accountIdFor?: (c: Context) => string | undefined;
  /** After tokens are saved, or not at all when login fails. */
  onStored?: (accountId: string | undefined) => void;
}

export function mountMitidLogin(app: Hono, options: MitidLoginOptions): void {
  const prefix = options.prefix ?? '';
  const loginSessions = new Map<string, LoginSession>();

  app.post(`${prefix}/login/start`, async (c) => {
    let body: { username?: string };
    try {
      body = (await c.req.json()) as { username?: string };
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    const username = (body.username ?? '').trim();
    if (!username) return c.json({ error: 'username is required' }, 400);

    let store: TokenStore;
    try {
      store = await options.storeFor(c);
    } catch (err) {
      return storeError(c, err);
    }
    const accountId = options.accountIdFor?.(c);

    const sessionId = crypto.randomUUID();
    let signalDone!: () => void;
    const done = new Promise<void>((resolve) => {
      signalDone = resolve;
    });
    const session: LoginSession = {
      sessionId,
      username,
      pendingIdentity: null,
      bufferedEvents: [],
      abort: new AbortController(),
      done,
      signalDone,
      ...(accountId !== undefined ? { accountId } : {}),
    };
    loginSessions.set(sessionId, session);

    runLogin(session, store, options.logger, () => options.onStored?.(accountId)).catch((err) => {
      options.logger.error('setup.login.unexpected_error', {
        error: err instanceof Error ? err.name : 'Error',
      });
    });

    return c.json({ sessionId, ...(accountId !== undefined ? { accountId } : {}) });
  });

  app.get(`${prefix}/login/events`, (c) => {
    const sessionId = c.req.query('sessionId');
    if (!sessionId) return c.json({ error: 'missing sessionId' }, 400);
    const session = loginSessions.get(sessionId);
    if (!session) return c.json({ error: 'unknown sessionId' }, 404);

    return streamSSE(c, async (stream) => {
      session.stream = stream;
      for (const ev of session.bufferedEvents) {
        await stream.writeSSE(ev);
      }
      session.bufferedEvents.length = 0;

      const aborted = new Promise<'aborted'>((resolve) => {
        stream.onAbort(() => {
          session.abort.abort();
          resolve('aborted');
        });
      });
      const finished = session.done.then(() => 'finished' as const);
      await Promise.race([aborted, finished]);
      loginSessions.delete(sessionId);
    });
  });

  app.post(`${prefix}/login/identity`, async (c) => {
    const sessionId = c.req.query('sessionId');
    if (!sessionId) return c.json({ error: 'missing sessionId' }, 400);
    const session = loginSessions.get(sessionId);
    if (!session) return c.json({ error: 'unknown sessionId' }, 404);
    if (!session.pendingIdentity) return c.json({ error: 'no pending identity choice' }, 409);
    let body: { index?: number };
    try {
      body = (await c.req.json()) as { index?: number };
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    const index = Number(body.index);
    if (!Number.isInteger(index) || index < 1) {
      return c.json({ error: 'index must be a positive integer' }, 400);
    }
    session.pendingIdentity(index);
    session.pendingIdentity = null;
    return c.body(null, 202);
  });
}

function storeError(c: Context, err: unknown): Response {
  const message = err instanceof Error ? err.message : 'invalid account';
  const status = err instanceof Error && err.name === 'AccountSelectionError' ? 400 : 500;
  return c.json({ error: status === 400 ? message : 'could not open the account' }, status);
}

async function runLogin(
  session: LoginSession,
  store: TokenStore,
  logger: Logger,
  onStored: () => void,
): Promise<void> {
  const http = new AulaHttpClient({ logger });
  const client = new AulaLoginClient({ http, logger });
  let lastQrCount = -1;
  let identityName: string | undefined;
  let identityIndex: number | undefined;

  const emit = async (event: string, data: unknown): Promise<void> => {
    const payload = { event, data: JSON.stringify(data) };
    if (session.stream && !session.stream.aborted) {
      try {
        await session.stream.writeSSE(payload);
        return;
      } catch (err) {
        logger.error('setup.login.sse_write_error', {
          error: err instanceof Error ? err.name : 'Error',
        });
      }
    }
    session.bufferedEvents.push(payload);
  };

  try {
    const tokens = await client.login({
      username: session.username,
      method: 'APP',
      signal: session.abort.signal,
      selectIdentity: async (options: IdentityOption[]) => {
        await emit('identity', {
          options: options.map((o) => ({ index: o.index, name: o.name })),
        });
        const choice = await new Promise<number>((resolve, reject) => {
          let settled = false;
          const settle = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            session.abort.signal.removeEventListener('abort', onAbort);
            fn();
          };
          session.pendingIdentity = (idx) => settle(() => resolve(idx));
          const onAbort = (): void => settle(() => reject(new Error('aborted')));
          session.abort.signal.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(
            () => settle(() => reject(new Error('identity selection timed out'))),
            IDENTITY_PICK_TIMEOUT_MS,
          );
        });
        session.pendingIdentity = null;
        identityIndex = choice;
        identityName = options.find((o) => o.index === choice)?.name;
        await emit('identity-selected', { index: choice, name: identityName ?? null });
        return choice;
      },
      appCallbacks: {
        onOtp: async (otp) => {
          await emit('otp', { code: otp });
        },
        onQr: async ({ qr1Json, qr2Json, updateCount }) => {
          if (updateCount === lastQrCount) return;
          lastQrCount = updateCount;
          const [svg1, svg2] = await Promise.all([
            QRCode.toString(qr1Json, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }),
            QRCode.toString(qr2Json, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }),
          ]);
          await emit('qr', { svg1, svg2, refreshCount: updateCount });
        },
        onVerified: async () => {
          await emit('verified', {});
        },
      },
    });

    const now = Math.floor(Date.now() / 1000);
    const record: StoredTokenRecord = {
      version: 1,
      username: session.username,
      tokens,
      saved_at: now,
      ...(identityIndex !== undefined ? { identityIndex } : {}),
      ...(identityName ? { identityName } : {}),
    };
    await store.save(record);
    onStored();

    const terminal = {
      event: 'success' as const,
      data: JSON.stringify({
        identityName: identityName ?? null,
        expiresInSec: Math.max(0, tokens.expires_at - now),
      }),
    };
    session.terminal = terminal;
    await emit('success', JSON.parse(terminal.data));
    logger.info('setup.login.success', { account: session.accountId ?? 'default' });
  } catch (err) {
    const error = err as Error;
    const terminal = {
      event: 'error' as const,
      data: JSON.stringify({ message: error.message, name: error.name ?? 'Error' }),
    };
    session.terminal = terminal;
    await emit('error', JSON.parse(terminal.data));
    // Name only. The message can echo IdP text; the client already receives it.
    logger.error('setup.login.failed', {
      account: session.accountId ?? 'default',
      name: error.name,
    });
  } finally {
    session.signalDone();
  }
}
