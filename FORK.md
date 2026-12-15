# Fork notes

This is [lasne/aula-mcp](https://github.com/lasne/aula-mcp), Lasse's fork of [Casperjuel/aula-mcp](https://github.com/Casperjuel/aula-mcp). Home Assistant installs the add-on `aula-mcp (lasne)` from this repository and rebuilds the image when `version` in [`homeassistant-addon/config.yaml`](homeassistant-addon/config.yaml) changes.

The npm package version follows upstream. The add-on version is separate, so Supervisor can see an update without waiting for an upstream add-on release. The add-on is currently `1.9.0-lasne.3` (upstream package [v1.9.0](https://github.com/Casperjuel/aula-mcp/releases/tag/v1.9.0)).

## What differs from upstream

- **Separate add-on.** Name `aula-mcp (lasne)`, slug `aula_mcp_lasne`, panel title and `url` point here. It does not replace upstream's `aula_mcp` entry. Stop the other add-on if it is installed; both publish host port 7878. The image clones `https://github.com/lasne/aula-mcp.git` (`AULA_MCP_REPO` in `homeassistant-addon/build.yaml` and the Dockerfile).
- **MitID session on `/data`.** Upstream pins the `homeassistant_config` mount at `/config` and stores tokens at `/config/aula-mcp`. This fork keeps that mount pin, and keeps the live session on the add-on volume `/data/aula-mcp`, which is where the installed add-on already saved it. The copy logic is [`homeassistant-addon/fork-persist.sh`](homeassistant-addon/fork-persist.sh). A bundle at host `/config/aula-mcp` (or `/homeassistant/aula-mcp`) is imported when `/data` has no `tokens.json`. Logout stays logged out until that bundle's fingerprint changes.
- **Read-only tools.** `AULA_MCP_WRITE` and `AULA_MCP_RAW` are unset, so these tools are not registered: `aula.presence.set_template`, `aula.presence.report_sick`, `aula.messages.mark_read`, `aula.messages.reply`, `aula.raw_request`. fam replies through the account route below, not by turning those tools on.
- **Setup UI path.** The login page names the directory from `AULA_MCP_DIR` instead of a hardcoded `/config/aula-mcp/`.
- **Add-on version** is `<upstream package>-lasne.<n>` (currently `1.9.0-lasne.3`). Supervisor compares versions with AwesomeVersion. A hyphen suffix on the same `major.minor.patch` sorts *below* the plain release, so the counter stays on `-lasne.N` and moves to `<next release>-lasne.1` when upstream releases.

Upstream behavior this fork now ships, unchanged:

- Optional `mcp_token` → `AULA_MCP_TOKEN` on `/mcp` and `/sse` ([#175](https://github.com/Casperjuel/aula-mcp/pull/175)). Empty still means the port is open.
- One shared `AulaContext` for every MCP session ([#136](https://github.com/Casperjuel/aula-mcp/pull/136)): one token refresh, one client, one cache, one token-file watcher.
- Messages Aula marks sensitive are withheld unless `include_sensitive` is on ([#186](https://github.com/Casperjuel/aula-mcp/pull/186)).
- The setup UI on port 8099 accepts only `AULA_MCP_INGRESS_ALLOW_IPS` (the add-on sets Supervisor's Ingress proxy, `172.30.32.2`).

## Staying current

[`.github/workflows/upstream-sync.yml`](.github/workflows/upstream-sync.yml) runs every Monday at 06:15 UTC, and when started by hand (`workflow_dispatch`). It merges `Casperjuel/aula-mcp` `main`, reapplies the fork overlay, bumps the add-on version, and runs typecheck, lint, and tests.

Patches that would otherwise conflict live in [`homeassistant-addon/apply-fork.ts`](homeassistant-addon/apply-fork.ts). The workflow takes upstream's copy of these files when they conflict, then runs that script:

- `homeassistant-addon/config.yaml` — name, slug, url, panel title (version is bumped afterwards; new upstream options are kept)
- `homeassistant-addon/run.sh` — `/data` token dir, source of `fork-persist.sh`, no `AULA_MCP_WRITE` / `AULA_MCP_RAW`. Upstream's env handling (`mcp_token`, `include_sensitive`, ingress allow-list) stays
- `homeassistant-addon/Dockerfile` and `build.yaml` — clone this fork, copy `fork-persist.sh` into the image
- `repository.yaml` — fork identity
- `README.md` — a short fork banner
- `docs/home-assistant.md` — install URLs, the token-store paragraph, a fork callout. Issue links stay on upstream
- `homeassistant-addon/README.md` — install URLs only. The rest of that file is written for this fork; a conflict keeps our copy

These files are kept on conflict (`git checkout --ours`): `FORK.md`, the add-on changelog, `fork-persist.sh`, `apply-fork.ts` and its test, `persist.test.ts`, the version-bump scripts, and this workflow. A conflict in any other file is pushed as a pull request and **not** merged.

- A clean result is opened as a pull request. The workflow runs typecheck, lint, and tests, then merges with a **merge commit** when they pass. A push from the workflow token does not start the separate CI workflow.
- The add-on tests refuse a tree that drops the fork slug, points `AULA_MCP_DIR` at `/config/aula-mcp`, exports `AULA_MCP_WRITE`, or drifts from `apply-fork.ts`. A sync that fails those tests is left open.

## More than one Aula login

Tokens for each parent live in `accounts/<account_id>/` under `AULA_MCP_DIR` (`/data/aula-mcp` in the add-on). The id is lowercase (`lasse`, `maria`). A bundle that is still a single `tokens.json` in the root of that directory is moved to `accounts/default` the first time the process starts, together with `.key`, `cookies.json` and `transcripts`. The move does not run again once any account directory exists.

MCP calls choose the account with the header `X-Aula-Account`. Zero or one account and no header keeps the old behaviour (that account, or `default`). Two or more accounts and no header is an error. The account is chosen per request. Sessions for different accounts do not share an `AulaContext`: each has its own token file, cookie jar, caches and refresh. Two sessions for the *same* account still share that account's context, which is upstream [#136](https://github.com/Casperjuel/aula-mcp/pull/136) inside one login.

The account API is on the MCP port, not only on Ingress:

- `GET /accounts`
- `POST /accounts/:id/login/start` with `{ "username" }`
- `GET /accounts/:id/login/events?sessionId=…` (SSE: `qr`, `otp`, `identity`, `success`, `error`)
- `POST /accounts/:id/login/identity?sessionId=…` with `{ "index" }`
- `GET /accounts/:id/status` — `ok`, `login_needed` or `expired`, plus `identity_name`
- `POST /accounts/:id/logout`
- `DELETE /accounts/:id`
- `POST /accounts/:id/messages/reply` — send a reply as that account. Contract below.

Every one of those requires `Authorization: Bearer <AULA_MCP_TOKEN>`. A query-string token is not accepted. If `mcp_token` is empty they answer 401. The Ingress UI on port 8099 still logs into `default` only, behind Home Assistant.

`expired` means the stored refresh was rejected (or there is no refresh token). A normal access-token expiry stays `ok`; the server renews it. Status does not include the MitID username. Logs from these routes do not include tokens, usernames, or message bodies.

## Replying from fam

Assist and other MCP clients still cannot send. `AULA_MCP_WRITE` stays unset, so `aula.messages.reply` is not registered. Upstream's two-step preview on that tool (call without `send`, then again with `send: true`) is unchanged, and this add-on does not expose it. There is no new add-on option and no new environment variable. The route is on whenever the add-on is running. It still refuses unless `mcp_token` matches and the named account is logged in.

fam sends with one request. The person already pressed Send in fam, so this route posts immediately. It does not preview.

`POST http://<home-assistant>:7878/accounts/<accountId>/messages/reply`

`<accountId>` is the parent login that owns the thread. It is the same id fam stores on the Aula connection and sends as `X-Aula-Account` on MCP reads (`lasse`, `maria`, or `default`). The route opens that account's token file and client and no other. It does not fall back to `default`, to the only logged-in parent, or to another parent's login. `default` is the migrated single login, not a session shared between parents.

Headers:

- `Authorization: Bearer <mcp_token>` — required. `?token=` is rejected with 401, same as the other account routes.
- `Content-Type: application/json`
- `X-Aula-Account` — optional. The account is the path. If the header is present it must be the same id, or the route answers 400 `account_mismatch` and sends nothing.

Request:

```json
{ "threadId": 123456, "text": "Vi henter kl. 15." }
```

- `threadId` is a JSON number, not a string. It is `thread.id` from `aula.messages.list_threads`, the same value fam passes to `aula.messages.get_thread`. It is not the opaque message id (`latestMessage.id`).
- `text` is plain text, 1–5000 characters (JavaScript string length). Whitespace-only text is rejected. `<`, `>` and `&` are escaped. A blank line starts a new paragraph; a single newline becomes `<br>`. The reply is posted to that guardian's personal inbox (`commonInboxId` is null). This cannot start a new thread, and it cannot post as a shared institution inbox.

Success is HTTP 200:

```json
{ "sent": true, "accountId": "lasse", "threadId": 123456 }
```

The body does not include the text. Only this response means Aula accepted the reply.

Any other response means the reply was not confirmed. 401 bodies are the account API's existing ones and have no `sent` field. Every other error body from this route has `"sent": false`. `message` is a fixed sentence. It does not contain the reply text, a token, a MitID username, or a CPR.

| HTTP | `error` | When |
| --- | --- | --- |
| 401 | `unauthorized` | Missing or wrong bearer. No `sent` field. |
| 401 | `AULA_MCP_TOKEN is not configured` | `mcp_token` is empty. The route is not open. No `sent` field. |
| 400 | `invalid_account` | The path id, or a present `X-Aula-Account`, is not a lowercase account id. `message` is the account-id rule. |
| 400 | `account_mismatch` | Header and path name different accounts. Nothing is sent as either. |
| 400 | `invalid_json` | The body is not JSON. |
| 400 | `invalid_body` | `threadId` or `text` is missing or out of range. `message` is one of: `body must be a JSON object`, `threadId must be a positive integer`, `text must be a string`, `text must be 1–5000 characters`, `text must not be blank`. |
| 404 | `not_found` | No account with that id. `message` is `No Aula account "<id>".` |
| 409 | `login_needed` | That account has no stored login. |
| 409 | `expired` | That account's refresh was already rejected or is missing, this send's refresh was rejected, or Aula returned HTTP 401. `GET /accounts/<id>/status` stays `ok` on an HTTP 401 until the refresh token itself fails; fam should show this response and ask that parent to log in again if sending keeps failing. |
| 403 | `aula_rejected` | Aula refused the reply (HTTP 403, or envelope code 403). `status` is that code. The thread may not be in this login's inbox, or MitID step-up may be required. Nothing was sent as another parent. |
| 403 | `step_up_required` | Aula asked for a MitID step-up before the call could finish. |
| 502 | `aula_rejected` | Aula returned another error. `status` is set when Aula sent one. |
| 502 | `network` | The add-on could not reach Aula. |
| 502 | `send_failed` | The send failed for another reason. |
| 503 | `aula_unavailable` | Aula is in maintenance. |

`accountId` is included once the path id is valid. `threadId` is included when the send was attempted (Aula answered, the refresh failed during the send, or the connection failed). A 404 for an unknown account and a 409 from the login check before the send include `accountId` only.

Retries: repeat the call after 400, 401, 404, or 409 — nothing was posted. Do not automatically retry 502, 503, or a timeout. Aula may already have stored the reply.

Logs from this route contain the account id, the thread id, and an error name. They do not contain the text, the bearer token, the MitID username, or a CPR.

Anyone who holds `mcp_token` can call this route, same as logout and delete. Home Assistant's conversation agent cannot: it only sees registered MCP tools, and the reply tool is not one of them.

## More than one MCP client

Upstream accepts concurrent MCP sessions. Each Streamable HTTP client has its own transport, keyed by `Mcp-Session-Id`, with a cap of 16 and a 5 minute idle sweep. When the cap is full, the least recently active idle session is evicted. Legacy `/sse` sessions are separate and capped the same way. Home Assistant's MCP integration uses `/sse`. A second client can call `http://<home-assistant>:7878/mcp` at the same time. `AULA_MCP_TOKEN` is a shared secret for the port, not a per-parent login — the account header is what separates parents.
