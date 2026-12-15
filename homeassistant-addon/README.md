# aula-mcp (lasne) — Home Assistant add-on

Runs the `aula-mcp` server (the MCP interface for the Danish school platform
Aula) inside your Home Assistant supervisor, exposing the standard endpoints
at `http://homeassistant.local:7878/`. HA's official
[`mcp` (client) integration](https://www.home-assistant.io/integrations/mcp/)
points at `/sse`, and Assist + your chosen LLM (Anthropic, OpenAI, Ollama,
etc.) gets every `aula.*` tool — including for voice queries like
*"hvad er lektien i dag?"*.

This is the lasne fork of [Casperjuel/aula-mcp](https://github.com/Casperjuel/aula-mcp). See [FORK.md](../FORK.md). In short:

- Separate add-on (`aula_mcp_lasne`), image cloned from this repository.
- MitID session on `/data/aula-mcp`. Upstream stores tokens on the HA config share. A bundle at `/config/aula-mcp` is imported when `/data` has none.
- Home Assistant's config directory is mounted at `/config`.
- Write tools and `aula.raw_request` stay off. fam replies with `POST /accounts/<id>/messages/reply` (see [FORK.md](../FORK.md)), not those tools.

## Install

[![Open your Home Assistant instance and add the aula-mcp add-on repository.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https://github.com/lasne/aula-mcp)

1. **Click the badge above** (or manually: Settings → Add-ons → Add-on Store
   → ⋮ (top-right) → Repositories → paste `https://github.com/lasne/aula-mcp`).
2. **Install `aula-mcp (lasne)`** from the repository section of the same
   name. If the upstream `aula-mcp` add-on is still installed, stop it
   first — both publish host port 7878.
3. **Start it** and log in from the sidebar (next section). This is a
   separate add-on, so Supervisor does not copy options from upstream.
   New options in this release: `mcp_token` (set it — see below) and
   `include_sensitive` (leave off). Set `aula_mcp_key` again only if you
   had changed it from empty.

## First-time: log in via the add-on's web UI

1. Start the add-on.
2. Open the **aula-mcp (lasne)** entry in your HA sidebar (added automatically
   via the add-on's Ingress panel). You should see *"Ikke logget ind"*.
3. Type your **MitID username** and click **Start login**.
4. Two QR codes appear. Open your **MitID app**, scan either of them (they
   alternate as an anti-phishing check), and approve the login on your phone.
5. If MitID returns multiple identities (rare — typically only parents with
   several login routes), pick the one your school knows you by.
6. On success the page flips to *"Logget ind"* and the tokens are persisted
   encrypted under `/data/aula-mcp/` (`tokens.json` plus the `.key`
   encryption key). `/data` is the add-on's private volume, so the session
   survives a restart, an update, a rebuild, and a Home Assistant reboot.
   Uninstalling the add-on deletes that volume. Add-on backups include it,
   key file and all — treat those backups as secrets.

The whole flow happens inside HA's Ingress proxy — your browser never leaves
the HA UI, and the MitID-app talks to nemlog-in.dk directly. The add-on only
sees the resulting OAuth tokens.

### Fallback: workstation export

If you'd rather not type your MitID username into HA's UI (or you're hardening
a setup with no browser access), the original workstation flow still works:

```sh
git clone https://github.com/lasne/aula-mcp.git && cd aula-mcp
pnpm install
pnpm aula login                            # MitID QR-code flow on workstation
pnpm aula tokens export ./aula-bundle      # writes tokens.json + .key
ssh homeassistant 'mkdir -p /config/aula-mcp'
scp aula-bundle/tokens.json aula-bundle/.key homeassistant:/config/aula-mcp/
```

Restart the add-on. On startup it copies that bundle into `/data/aula-mcp/`
when the private store has no `tokens.json`. The copy is not repeated after
you log out (logout deletes `tokens.json` on purpose). To import a newer
bundle, replace the two files in `/config/aula-mcp` and restart.

A session that only ever lived in the old container path `/config/aula-mcp`
was on the container's writable layer. Supervisor removes that container on
stop, so those files are already gone and this update cannot recover them.
Log in once through the sidebar; that login is the one that sticks.

## Configure

In the add-on's Configuration tab:

| Option | Default | Notes |
| --- | --- | --- |
| `aula_mcp_key` | `""` | Encryption key for the token store. Leave empty unless you set one when exporting tokens. |
| `mcp_token` | `""` | **Recommended.** A long random password for port 7878. When set, add `?token=<value>` to the URL in HA's MCP integration. Empty = anyone on your network can read your children's Aula data. |
| `log` | `false` | Verbose logs (auth flow, HTTP calls). Useful when something's stuck. |
| `include_sensitive` | `false` | Messages Aula marks as sensitive ("Følsom") are withheld from the AI by default: it is told a sensitive message exists, never its subject or content. Turn on only if you accept that content reaching your conversation agent. |
| `allow_remote` | `true` | Bind to `0.0.0.0` so HA + other LAN devices can reach the server. Disable only if you front the addon with Ingress / reverse proxy. |

Start the add-on. Check the log — should see `aula-mcp listening on http://0.0.0.0:7878/mcp`.

## More than one parent

Each parent has their own MitID login under `/data/aula-mcp/accounts/<id>/`. A `tokens.json` already in `/data/aula-mcp/` is moved to `accounts/default` on startup and is not copied back after logout.

The account API is on port 7878 and requires `Authorization: Bearer <mcp_token>` (not `?token=`). `GET /accounts`, `POST /accounts/<id>/login/start`, `GET …/login/events` (SSE), `POST …/login/identity`, `GET …/status` (`ok` / `login_needed` / `expired` and `identity_name`), `POST …/logout`, `DELETE /accounts/<id>`. MCP calls send `X-Aula-Account`. The header is optional while only one account exists and required after the second. The sidebar UI logs into `default` only. Different accounts do not share cookies. Children (UNI-login) are not supported.

## Connect HA's MCP client

1. Settings → Devices & Services → Add Integration → **Model Context Protocol**.
2. **SSE Server URL:** `http://homeassistant.local:7878/sse?token=<mcp_token>`
   (drop `?token=…` if you left `mcp_token` empty; use `http://<container-host>:7878/…`
   if HA isn't on `homeassistant.local`). Generate a token with e.g.
   `openssl rand -hex 24`.
3. Save. HA discovers the tool surface and exposes it to whatever
   conversation agent you've configured (Settings → Voice assistants).

## What it exposes in Home Assistant

The add-on is an MCP **server**, not an HA integration. It creates **no
entities, sensors, events, services or dashboard cards**. HA sees it in two
places only:

- **Sidebar panel** (Ingress, `mdi:school`): the login page — status, MitID
  QR login, identity picker, log out. Reachable only through HA's Ingress proxy.
- **MCP tools** for your conversation agent, via HA's `mcp` integration
  (port 7878, `/sse` or `/mcp`). All read-only by default:

| Tool | What it reads |
| --- | --- |
| `aula.discover` | Children, institutions, which widgets are available — call first |
| `aula.profiles.list` | Guardian + children profiles |
| `aula.presence.today`, `aula.presence.templates` | Check-in status, pickup/attendance plans |
| `aula.calendar.events` | Calendar events in a date range |
| `aula.notifications.list` | Aula notifications |
| `aula.groups.list`, `aula.contacts.list` | Groups and contact lists (contacts respect Aula's consent settings) |
| `aula.posts.list`, `aula.posts.get_attachment` | Posts and their attachments |
| `aula.messages.list_threads`, `aula.messages.get_thread`, `aula.messages.get_attachment` | Messages (reading does not mark them read in Aula) |
| `aula.ugeplan.easyiq`, `aula.ugeplan.meebook`, `aula.ugeplan.easyiq_skoleportal` | Week plans from the school's widget provider |
| `aula.lektier.easyiq`, `aula.opgaver.minuddannelse`, `aula.ugebrev.minuddannelse` | Homework, assignments, week letters |
| `aula.huskelisten.systematic` | Homework reminders from Systematic |

Write tools (`aula.presence.set_template`, `aula.presence.report_sick`,
`aula.messages.mark_read`, `aula.messages.reply`) need `AULA_MCP_WRITE=1` and
are **not available in the add-on** — it has no option to turn them on.
fam sends a reply through `POST /accounts/<accountId>/messages/reply` on port
7878. That route is not an MCP tool. The contract is in [FORK.md](../FORK.md).

## Verify

Open Settings → Voice assistants → your Assist pipeline → ask:

> *Hvad står der på ugeplanen for [barn] næste uge?*

The LLM should call `aula.discover` once, then a ugeplan-tool. If you see
"tool not found" or auth errors, check the add-on log.

## Update

The image clones `https://github.com/lasne/aula-mcp` at branch `main` during
the build (see `homeassistant-addon/build.yaml`). It does not clone
`Casperjuel/aula-mcp`. When this add-on's version changes, Home Assistant
offers the update and rebuilds that image. The entrypoint (`run.sh`) is
taken from the add-on directory Supervisor checked out, so the persistent
token path is the one in that checkout.

## Limitations

- **Set `mcp_token`.** Without it, anyone with LAN access to `:7878` can read
  your children's Aula data. With it, the token sits in the integration's URL,
  so treat that URL as a password. There is no per-user login on the MCP port.
- **MitID re-login is the sidebar again.** The add-on refreshes the Aula
  session in the background. When Aula rejects the refresh token, open the
  sidebar panel and log in again; the new `tokens.json` and `.key` stay on
  `/data`. The workstation export above is only a fallback.
- **One arch image per build.** Pre-built multi-arch images aren't published;
  Supervisor builds the image locally on install. First start can take a
  minute or two on a Raspberry Pi.
