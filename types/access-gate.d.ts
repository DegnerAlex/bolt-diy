/*
 * Access-gate environment variables (`app/lib/.server/auth.ts`).
 *
 * Both `ACCESS_PASSWORD` and `DISABLE_AUTH` are runtime-only: they reach the
 * worker through runtime env bindings (Cloudflare), the `dockerstart` script
 * injection in Docker (`scripts/docker-start.cjs`), or `process.env` in dev.
 * Nothing is baked into the bundle at build time.
 */
