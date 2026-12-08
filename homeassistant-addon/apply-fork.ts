/**
 * Reapply this fork's patches onto files we share with upstream.
 *
 * The weekly sync takes upstream's copy of the overlay files when they
 * conflict, then runs this script. Fork-only files (this one, fork-persist.sh,
 * the add-on tests) are kept as-is. Behavior that must survive a sync lives
 * here, not in a hand-merge of the same lines every week.
 *
 * Idempotent: running it on a tree it has already patched changes nothing.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const REPO = 'https://github.com/lasne/aula-mcp';
const REPO_GIT = `${REPO}.git`;

const FORK_README_BLOCK = `<!-- lasne-fork:begin -->

> **Fork (lasne).** Dette repository er [Lasses fork](${REPO}) af [Casperjuel/aula-mcp](https://github.com/Casperjuel/aula-mcp). Home Assistant installerer add-on'en \`aula-mcp (lasne)\` herfra. Hvad der adskiller sig — token-store på \`/data\`, read-only tools, og hvordan sync genanvender upstream — står i [FORK.md](./FORK.md).

<!-- lasne-fork:end -->
`;

const FORK_HA_CALLOUT = `<!-- lasne-fork-ha:begin -->

> **Fork: aula-mcp (lasne).** Add-on'en hedder \`aula-mcp (lasne)\` (slug \`aula_mcp_lasne\`) og bygges fra dette repo. Den levende MitID-session ligger på \`/data/aula-mcp\`, ikke som den levende kopi i \`/config/aula-mcp\`. En bundle dér importeres kun når \`/data\` ingen \`tokens.json\` har. Skriv-værktøjer er slået fra. Sæt \`mcp_token\` og tilføj \`?token=\` på MCP-URL'en. Følsomme beskeder er skjult, medmindre \`include_sensitive\` er slået til. Stop upstream-add-on'en hvis den kører — begge vil have port 7878. Se [FORK.md](../FORK.md).

<!-- lasne-fork-ha:end -->
`;

const UPSTREAM_TOKEN_PARAGRAPH = `aula-mcp gemmer OAuth-tokens lokalt i \`/config/aula-mcp/\` (krypteret med
AES-256-GCM). Tokens hentes via MitID-flow'et én gang; refresh sker derefter
automatisk så længe Aula accepterer det.`;

const FORK_TOKEN_PARAGRAPH = `aula-mcp (lasne) gemmer OAuth-tokens krypteret (AES-256-GCM) på add-on-voluminet \`/data/aula-mcp/\` (\`tokens.json\` + \`.key\`). Voluminet overlever genstart, opdatering og HA-reboot. En bundle i \`/config/aula-mcp\` importeres kun når \`/data\` ingen \`tokens.json\` har. Tokens hentes via MitID én gang; refresh sker derefter automatisk så længe Aula accepterer det.`;

/** Upstream's token-dir assignment, including the comment that introduces it. */
const UPSTREAM_TOKEN_DIR = `# \`/config/aula-mcp/\` is mapped from Supervisor's /config volume. The user
# copies their \`tokens.json\` + \`.key\` here after running \`aula tokens export\`
# on a workstation — see homeassistant-addon/README.md.
export AULA_MCP_DIR="/config/aula-mcp"
mkdir -p "$AULA_MCP_DIR"
`;

const UPSTREAM_TOKEN_DIR_SHORT = `export AULA_MCP_DIR="/config/aula-mcp"
mkdir -p "$AULA_MCP_DIR"
`;

const FORK_TOKEN_DIR = `# lasne-fork-token-dir:begin
# Live MitID session on the add-on volume. /config and /homeassistant are
# import sources only. See fork-persist.sh.
TOKEN_DIR=/data/aula-mcp
migrate_aula_tokens "$TOKEN_DIR" /config/aula-mcp /homeassistant/aula-mcp
export AULA_MCP_DIR="$TOKEN_DIR"
echo "aula-mcp: token store at \${AULA_MCP_DIR}"
# lasne-fork-token-dir:end
`;

const FORK_SOURCE = `# lasne-fork: migration lives in fork-persist.sh (exits on --migrate-only).
# shellcheck disable=SC1091
. "$(dirname "$0")/fork-persist.sh"
`;

const READ_ONLY_COMMENT = `# Read-only Aula access. This add-on does not export AULA_MCP_WRITE or AULA_MCP_RAW.
`;

function replaceLine(text: string, key: string, value: string): string {
  const pattern = new RegExp(`^${key}:.*$`, 'm');
  if (!pattern.test(text)) {
    throw new Error(`missing ${key}`);
  }
  return text.replace(pattern, `${key}: ${value}`);
}

export function applyForkToConfig(yaml: string): string {
  let next = yaml;
  next = replaceLine(next, 'name', 'aula-mcp (lasne)');
  next = replaceLine(next, 'slug', 'aula_mcp_lasne');
  next = replaceLine(next, 'url', `"${REPO}"`);
  next = replaceLine(next, 'panel_title', 'aula-mcp (lasne)');
  return next;
}

export function applyForkToRunSh(script: string): string {
  let next = script;
  if (!next.includes('fork-persist.sh')) {
    const anchor = 'set -eu\n';
    if (!next.includes(anchor)) throw new Error('run.sh has no set -eu');
    next = next.replace(anchor, `${anchor}\n${FORK_SOURCE}`);
  }
  if (!next.includes('# lasne-fork-token-dir:begin')) {
    if (next.includes(UPSTREAM_TOKEN_DIR)) {
      next = next.replace(UPSTREAM_TOKEN_DIR, FORK_TOKEN_DIR);
    } else if (next.includes(UPSTREAM_TOKEN_DIR_SHORT)) {
      next = next.replace(UPSTREAM_TOKEN_DIR_SHORT, FORK_TOKEN_DIR);
    } else {
      throw new Error(
        "run.sh has neither the fork token-dir block nor upstream's AULA_MCP_DIR assignment",
      );
    }
  }
  next = next.replace(/^\s*export AULA_MCP_WRITE=.*\n/gm, '');
  next = next.replace(/^\s*export AULA_MCP_RAW=.*\n/gm, '');
  if (!next.includes(READ_ONLY_COMMENT.trim())) {
    if (!next.includes('\ncd /app\n')) throw new Error('run.sh has no cd /app');
    next = next.replace('\ncd /app\n', `\n${READ_ONLY_COMMENT}\ncd /app\n`);
  }
  return next;
}

export function applyForkToDockerfile(text: string): string {
  let next = text;
  if (next.includes('ARG AULA_MCP_REPO=')) {
    next = next.replace(/ARG AULA_MCP_REPO=.*/, `ARG AULA_MCP_REPO=${REPO_GIT}`);
  } else if (next.includes('ARG AULA_MCP_REF=main\n')) {
    next = next.replace(
      'ARG AULA_MCP_REF=main\n',
      `ARG AULA_MCP_REPO=${REPO_GIT}\nARG AULA_MCP_REF=main\n`,
    );
  } else {
    throw new Error('Dockerfile has no AULA_MCP_REF arg to attach AULA_MCP_REPO to');
  }
  next = next.replaceAll('https://github.com/Casperjuel/aula-mcp.git', `"${'$'}{AULA_MCP_REPO}"`);
  if (next.includes('COPY run.sh /run.sh\nRUN chmod +x /run.sh\n')) {
    next = next.replace(
      'COPY run.sh /run.sh\nRUN chmod +x /run.sh\n',
      'COPY run.sh fork-persist.sh /\nRUN chmod +x /run.sh /fork-persist.sh\n',
    );
  } else if (!next.includes('fork-persist.sh')) {
    throw new Error('Dockerfile copies neither fork-persist.sh nor the upstream run.sh line');
  }
  return next;
}

export function applyForkToBuildYaml(text: string): string {
  const line = `  AULA_MCP_REPO: "${REPO_GIT}"`;
  if (text.includes('AULA_MCP_REPO:')) {
    return text.replace(/AULA_MCP_REPO:\s*".*"/, `AULA_MCP_REPO: "${REPO_GIT}"`);
  }
  if (!text.includes('args:\n')) throw new Error('build.yaml has no args:');
  return text.replace('args:\n', `args:\n${line}\n`);
}

export function applyForkToRepository(text: string): string {
  let next = text;
  next = replaceLine(next, 'name', 'aula-mcp (lasne)');
  next = replaceLine(next, 'url', `"${REPO}"`);
  next = replaceLine(next, 'maintainer', '"Lasse Fangel-Nejmann (https://github.com/lasne)"');
  return next;
}

export function applyForkToReadme(text: string): string {
  if (text.includes('<!-- lasne-fork:begin -->')) return text;
  const end = text.indexOf('</p>');
  if (end === -1) return `${FORK_README_BLOCK}\n${text}`;
  const at = end + '</p>'.length;
  return `${text.slice(0, at)}\n\n${FORK_README_BLOCK}${text.slice(at)}`;
}

function rewriteInstallUrls(text: string): string {
  return text
    .replaceAll('repository_url=https://github.com/Casperjuel/aula-mcp', `repository_url=${REPO}`)
    .replaceAll('`https://github.com/Casperjuel/aula-mcp`', `\`${REPO}\``)
    .replaceAll('https://github.com/Casperjuel/aula-mcp.git', REPO_GIT)
    .replaceAll('**aula-mcp add-ons**', '**aula-mcp (lasne)**');
}

export function applyForkToHomeAssistantDoc(text: string): string {
  let next = rewriteInstallUrls(text);
  if (next.includes(UPSTREAM_TOKEN_PARAGRAPH)) {
    next = next.replace(UPSTREAM_TOKEN_PARAGRAPH, FORK_TOKEN_PARAGRAPH);
  }
  if (next.includes('<!-- lasne-fork-ha:begin -->')) return next;
  const lines = next.split('\n');
  const heading = lines.findIndex((line) => line.startsWith('# '));
  const at = heading === -1 ? 0 : heading + 1;
  const block = FORK_HA_CALLOUT.replace(/\n$/, '').split('\n');
  lines.splice(at, 0, ...block);
  return lines.join('\n');
}

export function applyForkToAddonReadme(text: string): string {
  return rewriteInstallUrls(text);
}

const FILES: Array<{ path: string; apply: (text: string) => string }> = [
  { path: 'homeassistant-addon/config.yaml', apply: applyForkToConfig },
  { path: 'homeassistant-addon/run.sh', apply: applyForkToRunSh },
  { path: 'homeassistant-addon/Dockerfile', apply: applyForkToDockerfile },
  { path: 'homeassistant-addon/build.yaml', apply: applyForkToBuildYaml },
  { path: 'repository.yaml', apply: applyForkToRepository },
  { path: 'README.md', apply: applyForkToReadme },
  { path: 'docs/home-assistant.md', apply: applyForkToHomeAssistantDoc },
  { path: 'homeassistant-addon/README.md', apply: applyForkToAddonReadme },
];

export function applyForkTree(root: string): string[] {
  const changed: string[] = [];
  for (const file of FILES) {
    const full = `${root}/${file.path}`;
    const before = readFileSync(full, 'utf8');
    const after = file.apply(before);
    if (after !== before) {
      writeFileSync(full, after);
      changed.push(file.path);
    }
  }
  return changed;
}

if (import.meta.main) {
  const root = new URL('..', import.meta.url).pathname;
  const changed = applyForkTree(root);
  if (changed.length === 0) {
    console.log('fork overlay already applied');
  } else {
    console.log(changed.join('\n'));
  }
}
