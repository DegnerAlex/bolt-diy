/*
 * Docker production entry: inject the container environment into the built
 * Worker config, then start the preview server.
 *
 * The production container serves the app with `vite preview`, which runs the
 * built worker inside workerd. That worker receives **no** container
 * environment: the only bindings it sees are the `vars` of the generated
 * `build/server/wrangler.json`. The generated `.dev.vars` — where the build
 * stores secrets taken from the project `.env` — is NOT applied at preview
 * time, despite the plugin's "Using secrets defined in ..." log line.
 *
 * Without injection the worker has no provider keys at all: every model
 * request fails with a generic "provider request failed" (or a 401 from the
 * default provider), regardless of the model selected in the UI.
 *
 * So this script copies the container environment — which docker-compose's
 * `env_file` / `docker run -e` populate from `.env` / `.env.local` — into the
 * wrangler `vars`, then starts the server:
 *
 *   docker run -e OPENAI_API_KEY=... -e ACCESS_PASSWORD=... ...
 *
 * Auth variables (`ACCESS_PASSWORD`, `DISABLE_AUTH`) are runtime-only: there
 * is no build-time baked value to fall back on.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const buildDir = path.resolve(__dirname, '..', 'build', 'server');
const wranglerConfigPath = path.join(buildDir, 'wrangler.json');

/** Container noise that must not become Worker bindings. */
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
]);

function collectContainerEnv() {
  const vars = {};

  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }

    if (
      SYSTEM_ENV_BLOCKLIST.has(name) ||
      name.startsWith('npm_') ||
      name.startsWith('PNPM_') ||
      name.startsWith('WRANGLER_')
    ) {
      continue;
    }

    vars[name] = value;
  }

  return vars;
}

function injectIntoWranglerConfig(runtimeVars) {
  try {
    const config = JSON.parse(fs.readFileSync(wranglerConfigPath, 'utf8'));

    // Container env wins over anything written into the config at build time.
    config.vars = { ...(config.vars ?? {}), ...runtimeVars };

    fs.writeFileSync(wranglerConfigPath, JSON.stringify(config, null, 2));
    console.log(
      `[docker-start] Injected ${Object.keys(runtimeVars).length} env vars into ${path.relative(process.cwd(), wranglerConfigPath)}`,
    );
  } catch (error) {
    /*
     * Fall through: without vars the worker has no provider keys and model
     * requests fail with "No models found"/401, but an unwritable config must
     * not take the container down.
     */
    console.error(`[docker-start] Could not inject env into ${wranglerConfigPath}: ${error.message}`);
  }
}

/*
 * Resolve the vite CLI through the project's node_modules (the package's
 * `exports` map does not expose `vite/bin/vite.js` to require.resolve).
 */
const viteBin = path.resolve(__dirname, '..', 'node_modules', 'vite', 'bin', 'vite.js');

if (!fs.existsSync(viteBin)) {
  console.error(`[docker-start] vite CLI not found at ${viteBin}; run the dependency install first.`);
  process.exit(1);
}

injectIntoWranglerConfig(collectContainerEnv());

const port = process.env.PORT || '5173';

const child = spawn(process.execPath, [viteBin, 'preview', '--host', '0.0.0.0', '--port', port, '--strictPort'], {
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal !== undefined) {
    process.kill(process.pid, signal);
    return;
  }

  process.exit(code ?? 1);
});
