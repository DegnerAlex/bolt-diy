/*
 * Docker production entry: inject runtime env into the built Worker config,
 * then start the preview server.
 *
 * The production container serves the app with `vite preview`, which runs the
 * built worker inside workerd. That worker receives **no** container
 * environment: the only bindings it sees are the `vars` of the generated
 * `build/server/wrangler.json` and the secrets of the generated
 * `build/server/.dev.vars` (both build artifacts, never committed). To make
 * the access gate configurable at container runtime, this script writes the
 * relevant variables into both files before the server starts:
 *
 *   docker run -e ACCESS_PASSWORD=... -e DISABLE_AUTH=false ...
 *
 * `.dev.vars` secrets take precedence over `vars`, so both files must carry
 * the runtime values — otherwise a password baked into the image at build
 * time would override `-e ACCESS_PASSWORD=...`.
 *
 * Precedence in app/lib/.server/auth.ts: runtime bindings (this file) win
 * over the value baked at build time (vite.config.ts `ssr-auth-define`).
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const buildDir = path.resolve(__dirname, '..', 'build', 'server');
const wranglerConfigPath = path.join(buildDir, 'wrangler.json');
const devVarsPath = path.join(buildDir, '.dev.vars');

const runtimeVars = {};

if (process.env.ACCESS_PASSWORD !== undefined) {
  runtimeVars.ACCESS_PASSWORD = process.env.ACCESS_PASSWORD;
}

if (process.env.DISABLE_AUTH !== undefined) {
  runtimeVars.DISABLE_AUTH = process.env.DISABLE_AUTH;
}

if (Object.keys(runtimeVars).length > 0) {
  injectIntoWranglerConfig();
  injectIntoDevVars();
}

function injectIntoWranglerConfig() {
  try {
    const config = JSON.parse(fs.readFileSync(wranglerConfigPath, 'utf8'));

    config.vars = { ...(config.vars ?? {}), ...runtimeVars };
    fs.writeFileSync(wranglerConfigPath, JSON.stringify(config, null, 2));
    console.log(
      `[docker-start] Injected runtime env into ${path.relative(process.cwd(), wranglerConfigPath)}:`,
      Object.keys(runtimeVars).join(', '),
    );
  } catch (error) {
    /*
     * Fall through: the gate still reads the build-time baked value, and an
     * unwritable config must not take the container down.
     */
    console.error(`[docker-start] Could not inject runtime env (${error.message}); continuing with build-time config.`);
  }
}

function injectIntoDevVars() {
  try {
    let lines = [];

    if (fs.existsSync(devVarsPath)) {
      lines = fs.readFileSync(devVarsPath, 'utf8').split('\n').filter(Boolean);
    }

    const names = Object.keys(runtimeVars);

    lines = lines.filter((line) => !names.some((name) => line.startsWith(`${name}=`)));
    Object.entries(runtimeVars).forEach(([name, value]) => {
      lines.push(`${name}=${value}`);
    });

    fs.writeFileSync(devVarsPath, `${lines.join('\n')}\n`);
    console.log(
      `[docker-start] Injected runtime env into ${path.relative(process.cwd(), devVarsPath)}:`,
      names.join(', '),
    );
  } catch (error) {
    console.error(`[docker-start] Could not update ${path.basename(devVarsPath)} (${error.message}); continuing.`);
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
