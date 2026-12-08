import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyForkToAddonReadme,
  applyForkToBuildYaml,
  applyForkToConfig,
  applyForkToDockerfile,
  applyForkToHomeAssistantDoc,
  applyForkToReadme,
  applyForkToRepository,
  applyForkToRunSh,
} from './apply-fork.ts';

const ROOT = join(import.meta.dir, '..');

const UPSTREAM_CONFIG = `name: aula-mcp
version: "1.0.7"
slug: aula_mcp
description: >-
  MCP server for the Danish school platform Aula.
url: "https://github.com/Casperjuel/aula-mcp"
panel_title: aula-mcp
options:
  aula_mcp_key: ""
  mcp_token: ""
  include_sensitive: false
schema:
  aula_mcp_key: "password?"
  mcp_token: "password?"
  include_sensitive: bool
`;

const UPSTREAM_RUN = `#!/bin/sh
set -eu

OPTIONS_FILE=/data/options.json

if [ -f "$OPTIONS_FILE" ]; then
  AULA_MCP_TOKEN="$(jq -r '.mcp_token // empty' "$OPTIONS_FILE")"
  INCLUDE_SENSITIVE="$(jq -r '.include_sensitive // false' "$OPTIONS_FILE")"
else
  AULA_MCP_TOKEN="\${AULA_MCP_TOKEN:-}"
  INCLUDE_SENSITIVE="\${INCLUDE_SENSITIVE:-false}"
fi

# \`/config/aula-mcp/\` is mapped from Supervisor's /config volume. The user
# copies their \`tokens.json\` + \`.key\` here after running \`aula tokens export\`
# on a workstation — see homeassistant-addon/README.md.
export AULA_MCP_DIR="/config/aula-mcp"
mkdir -p "$AULA_MCP_DIR"

if [ "$INCLUDE_SENSITIVE" = "true" ]; then
  export AULA_MCP_SENSITIVE=1
fi

if [ -n "$AULA_MCP_TOKEN" ]; then
  export AULA_MCP_TOKEN
fi

export AULA_MCP_WRITE=1

cd /app
exec bun packages/mcp-server/src/server.ts
`;

describe('apply-fork overlay', () => {
  test('keeps upstream options and rewrites add-on identity', () => {
    const next = applyForkToConfig(UPSTREAM_CONFIG);
    expect(next).toContain('name: aula-mcp (lasne)');
    expect(next).toContain('slug: aula_mcp_lasne');
    expect(next).toContain('url: "https://github.com/lasne/aula-mcp"');
    expect(next).toContain('panel_title: aula-mcp (lasne)');
    expect(next).toContain('version: "1.0.7"');
    expect(next).toContain('mcp_token: "password?"');
    expect(next).toContain('include_sensitive: bool');
    expect(applyForkToConfig(next)).toBe(next);
  });

  test('points the token store at /data without dropping upstream env', () => {
    const next = applyForkToRunSh(UPSTREAM_RUN);
    expect(next).toContain('TOKEN_DIR=/data/aula-mcp');
    expect(next).toContain('fork-persist.sh');
    expect(next).toContain('export AULA_MCP_TOKEN');
    expect(next).toContain('AULA_MCP_SENSITIVE');
    expect(next).not.toContain('AULA_MCP_DIR="/config/aula-mcp"');
    expect(next).not.toMatch(/^\s*export AULA_MCP_WRITE=/m);
    expect(next).toContain('does not export AULA_MCP_WRITE');
    expect(applyForkToRunSh(next)).toBe(next);
  });

  test('clones this fork and copies the persist hook into the image', () => {
    const dockerfile = `FROM node:24-bookworm-slim\n\nARG AULA_MCP_REF=main\n\nRUN git clone --depth 1 --branch "\${AULA_MCP_REF}" \\\n  https://github.com/Casperjuel/aula-mcp.git .\n\nCOPY run.sh /run.sh\nRUN chmod +x /run.sh\n`;
    const next = applyForkToDockerfile(dockerfile);
    expect(next).toContain('ARG AULA_MCP_REPO=https://github.com/lasne/aula-mcp.git');
    expect(next).toContain(`"${'$'}{AULA_MCP_REPO}"`);
    expect(next).not.toContain('Casperjuel');
    expect(next).toContain('COPY run.sh fork-persist.sh /');
    expect(applyForkToDockerfile(next)).toBe(next);

    const build = applyForkToBuildYaml('args:\n  AULA_MCP_REF: main\n');
    expect(build).toContain('AULA_MCP_REPO: "https://github.com/lasne/aula-mcp.git"');
    expect(applyForkToBuildYaml(build)).toBe(build);
  });

  test('rewrites repository identity and is idempotent', () => {
    const next = applyForkToRepository(
      'name: aula-mcp add-ons\nurl: "https://github.com/Casperjuel/aula-mcp"\nmaintainer: "Casper Juel <cj@signifly.com>"\n',
    );
    expect(next).toContain('name: aula-mcp (lasne)');
    expect(next).toContain('url: "https://github.com/lasne/aula-mcp"');
    expect(next).toContain('lasne');
    expect(applyForkToRepository(next)).toBe(next);
  });

  test('inserts the fork banner once', () => {
    const readme = '<p>\nbanner\n</p>\n\n# aula-mcp\n';
    const next = applyForkToReadme(readme);
    expect(next).toContain('<!-- lasne-fork:begin -->');
    expect(next).toContain('FORK.md');
    expect(applyForkToReadme(next)).toBe(next);
  });

  test('retargets the Home Assistant guide without touching issue links', () => {
    const doc = `# aula-mcp i Home Assistant

[![badge](https://my.home-assistant.io/badges/x.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https://github.com/Casperjuel/aula-mcp)

3. Indsæt \`https://github.com/Casperjuel/aula-mcp\` → **Add**.

4. Bladr ned til **aula-mcp add-ons** sektionen i Add-on Store.

aula-mcp gemmer OAuth-tokens lokalt i \`/config/aula-mcp/\` (krypteret med
AES-256-GCM). Tokens hentes via MitID-flow'et én gang; refresh sker derefter
automatisk så længe Aula accepterer det.

[åbn et issue](https://github.com/Casperjuel/aula-mcp/issues)
`;
    const next = applyForkToHomeAssistantDoc(doc);
    expect(next).toContain('repository_url=https://github.com/lasne/aula-mcp');
    expect(next).toContain('`https://github.com/lasne/aula-mcp`');
    expect(next).toContain('**aula-mcp (lasne)**');
    expect(next).toContain('/data/aula-mcp/');
    expect(next).not.toContain('lokalt i `/config/aula-mcp/`');
    expect(next).toContain('https://github.com/Casperjuel/aula-mcp/issues');
    expect(next.match(/lasne-fork-ha:begin/g)).toHaveLength(1);
    expect(applyForkToHomeAssistantDoc(next)).toBe(next);
  });

  test('the tree in git already matches a second apply', () => {
    const files: Array<[string, (text: string) => string]> = [
      ['homeassistant-addon/config.yaml', applyForkToConfig],
      ['homeassistant-addon/run.sh', applyForkToRunSh],
      ['homeassistant-addon/Dockerfile', applyForkToDockerfile],
      ['homeassistant-addon/build.yaml', applyForkToBuildYaml],
      ['repository.yaml', applyForkToRepository],
      ['README.md', applyForkToReadme],
      ['docs/home-assistant.md', applyForkToHomeAssistantDoc],
      ['homeassistant-addon/README.md', applyForkToAddonReadme],
    ];
    for (const [rel, apply] of files) {
      const text = readFileSync(join(ROOT, rel), 'utf8');
      expect(apply(text)).toBe(text);
    }
  });

  test('fork-persist.sh is what run.sh sources for --migrate-only', () => {
    const run = readFileSync(join(import.meta.dir, 'run.sh'), 'utf8');
    const persist = readFileSync(join(import.meta.dir, 'fork-persist.sh'), 'utf8');
    expect(run).toContain('. "$(dirname "$0")/fork-persist.sh"');
    expect(persist).toContain('migrate_aula_tokens()');
    expect(persist).toContain('--migrate-only');
    expect(run).not.toContain('migrate_aula_tokens()');
  });
});
