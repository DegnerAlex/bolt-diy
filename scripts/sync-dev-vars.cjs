/*
 * Sync environment variables into `.dev.vars` (the wrangler convention the
 * cloudflare vite plugin reads in `react-router dev`).
 *
 * In dev the SSR runs inside workerd, and the worker's `context.cloudflare.env`
 * receives ONLY wrangler bindings: `vars` from wrangler.jsonc (empty) and the
 * secrets of the root `.dev.vars`. The project `.env` / `.env.local` — where
 * provider keys live — are loaded by dotenv into the vite config process but
 * never reach the worker, so every model request would fail with
 * "No models found"/401 despite keys being configured.
 *
 * This script merges `.env.local`, `.env` and the process environment into
 * `.dev.vars` (process env wins). It runs before the dev server starts
 * (`pre-start.cjs`). `.dev.vars` is gitignored.
 */

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = path.join(root, '.dev.vars');

const SYSTEM_ENV_BLOCKLIST = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'HOSTNAME',
  'SHLVL',
  'TERM',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'NODE_VERSION',
  'YARN_VERSION',
  'NODE_OPTIONS',
  'COREPACK_ROOT',
  'VITE_LOG_LEVEL',
]);

function parseEnvFile(file) {
  const vars = {};

  if (!fs.existsSync(file)) {
    return vars;
  }

  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) {
      continue;
    }

    const eqIndex = trimmed.indexOf('=');
    const name = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();

    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (!name || name.startsWith('npm_') || name.startsWith('PNPM_')) {
      continue;
    }

    vars[name] = value;
  }

  return vars;
}

/** Quote so wrangler reads the value back unchanged. */
function quote(value) {
  if (!value.includes("'") && !/[\n\r]/.test(value)) {
    return `'${value}'`;
  }

  if (!value.includes('`') && !/[\n\r]/.test(value)) {
    return `\`${value}\``;
  }

  if (!value.includes('"') && !/[\\\n\r]/.test(value)) {
    return `"${value}"`;
  }

  return undefined;
}

const vars = {
  ...parseEnvFile(path.join(root, '.env')),
  ...parseEnvFile(path.join(root, '.env.local')),
};

for (const [name, value] of Object.entries(process.env)) {
  if (value === undefined || SYSTEM_ENV_BLOCKLIST.has(name) || name.startsWith('npm_') || name.startsWith('PNPM_')) {
    continue;
  }

  vars[name] = value;
}

const lines = [];

for (const [name, value] of Object.entries(vars)) {
  const quoted = quote(value);

  if (quoted === undefined) {
    console.warn(`[sync-dev-vars] Skipped ${name}: value cannot be losslessly serialized`);
    continue;
  }

  lines.push(`${name}=${quoted}`);
}

fs.writeFileSync(target, `${lines.join('\n')}\n`);
console.log(`[sync-dev-vars] Synced ${lines.length} variables into .dev.vars`);
