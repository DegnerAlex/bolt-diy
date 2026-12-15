/*
 * Access-gate build-time constants (`app/lib/.server/auth.ts`).
 *
 * Injected by the `ssr-auth-define` transform in `vite.config.ts` into the
 * server bundle only — the client environment is skipped, so the values never
 * reach browser code. Builds that do not run the transform (e.g. the Electron
 * build) leave the identifiers undefined at runtime; the consuming code guards
 * with `typeof` for exactly that reason.
 */
declare const __BOLT_ACCESS_PASSWORD: string | undefined;
declare const __BOLT_DISABLE_AUTH: string | undefined;
