# Changelog

## 1.9.0-lasne.3

- fam can reply in an existing Aula thread as one parent. `POST /accounts/<id>/messages/reply` on port 7878, with `Authorization: Bearer <mcp_token>` and `{ "threadId", "text" }`, sends immediately as that login. If that parent is not logged in, the reply is refused.
- No new add-on option. MCP write tools stay off, including `aula.messages.reply`, so Assist still cannot send. The call contract is in FORK.md.

## 1.9.0-lasne.2

- Each parent can have their own MitID login. Tokens live in `/data/aula-mcp/accounts/<id>/` (still AES-256-GCM). A `tokens.json` left at `/data/aula-mcp/` is moved to `accounts/default` on startup, once, and is not copied back after logout.
- Account login, status, logout and delete are on port 7878 and require `Authorization: Bearer <mcp_token>`. The header `X-Aula-Account` picks the account for an MCP call. With only one account the header can be omitted; with two or more it is required.
- Sessions for different accounts do not share cookies or token refresh. The sidebar UI still logs into the `default` account.

## 1.9.0-lasne.1

- Merge upstream [v1.9.0](https://github.com/Casperjuel/aula-mcp/releases/tag/v1.9.0) and bump the add-on so Home Assistant offers an update.
- Fork defaults stay: tokens on `/data/aula-mcp`, write and raw tools off, image built from this fork. A session already in `/data/aula-mcp` is not moved.
- New add-on options from upstream: `mcp_token` (shared secret for port 7878; add `?token=` to the MCP URL) and `include_sensitive` (default off — sensitive Aula messages stay out of the AI).
- MCP sessions on this process share one Aula login (upstream #136). The setup UI on port 8099 accepts only Home Assistant's Ingress proxy.

## 1.6.2-lasne.1

- Merge upstream [v1.6.2](https://github.com/Casperjuel/aula-mcp/releases/tag/v1.6.2): Uint8Array request bodies are copied onto an `ArrayBuffer`, and Home Assistant's config directory is mounted at `/config`.
- Keep the MitID session on the add-on volume `/data/aula-mcp`, so a login already stored there survives this update. A bundle at `/config/aula-mcp` is imported when `/data` has no tokens.
- Write tools (`aula.presence.set_template`, `aula.presence.report_sick`, `aula.messages.mark_read`) and `aula.raw_request` stay off.
- `1.6.2-lasne.1` is a semver prerelease on a higher version than the installed `1.1.0`, so Supervisor offers an update. AwesomeVersion compares it above `1.1.0` and above `1.6.2-lasne.0`.

## 1.1.0

- Store the MitID session on `/data/aula-mcp` so it survives an add-on restart, an update, and a Home Assistant reboot.
- Publish this fork as its own add-on (`aula_mcp_lasne`) and build the image from `lasne/aula-mcp`.
