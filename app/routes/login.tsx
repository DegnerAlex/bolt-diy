import { useEffect, useRef, useState } from 'react';
import { data, Form, redirect, useActionData, useNavigation, useSearchParams } from 'react-router';

import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from 'react-router';
import { Button } from '~/components/ui/Button';
import { Input } from '~/components/ui/Input';
import {
  type AuthConfig,
  createSessionCookie,
  getAuthConfig,
  isRequestAuthenticated,
  safeRedirectTarget,
} from '~/lib/.server/auth';
import { verifySessionToken, createSessionToken } from '~/lib/auth-token';
import { checkRateLimit } from '~/lib/security';

export const meta: MetaFunction = () => [{ title: 'Sign in — bolt.diy' }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  const env = context.cloudflare?.env;
  const config = getAuthConfig(env);

  // No password configured — the gate is off and there is nothing to sign in to.
  if (!config.enabled) {
    return redirect('/');
  }

  if (await isRequestAuthenticated(request, env)) {
    return redirect(safeRedirectTarget(new URL(request.url).searchParams.get('redirectTo')));
  }

  return data({ ok: true });
}

export async function action({ request, context }: ActionFunctionArgs) {
  const env = context.cloudflare?.env;
  const config: AuthConfig = getAuthConfig(env);

  if (!config.enabled || !config.password) {
    return redirect('/');
  }

  /*
   * Throttle guessing: 10 attempts per 5 minutes per IP (same rate-limit store
   * the API routes use). When no trusted client IP is configured, skip the
   * limiter rather than locking the whole instance out.
   */
  const rateLimit = checkRateLimit(request, '/login', context);

  if (!rateLimit.unavailable && !rateLimit.allowed) {
    return data({ error: 'Too many attempts. Please try again later.' }, { status: 429 });
  }

  const form = await request.formData();
  const password = String(form.get('password') ?? '');
  const redirectTo = safeRedirectTarget(form.get('redirectTo'));

  /*
   * Compare through the same HMAC path sessions are verified with, so the
   * password check is constant-time.
   */
  const candidateToken = await createSessionToken(password);

  if (!(await verifySessionToken(candidateToken, config.password))) {
    return data({ error: 'Incorrect password' }, { status: 401 });
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectTo,
      'Set-Cookie': createSessionCookie(candidateToken, request),
    },
  });
}

export default function LoginPage() {
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const [searchParams] = useSearchParams();
  const redirectTo = searchParams.get('redirectTo') ?? '/';
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | undefined>(actionData?.error);

  useEffect(() => {
    setError(actionData?.error);
  }, [actionData]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submitting = navigation.state !== 'idle';

  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-bolt-elements-background-depth-1 px-4">
      <div className="w-full max-w-sm rounded-xl border border-bolt-elements-borderColor p-8 shadow-lg bg-bolt-elements-background-depth-2">
        <div className="mb-6 text-center">
          <h1 className="text-xl font-semibold text-bolt-elements-textPrimary">bolt.diy</h1>
          <p className="mt-1 text-sm text-bolt-elements-textSecondary">
            This instance is private. Enter the access password to continue.
          </p>
        </div>

        <Form method="post" replace>
          <input type="hidden" name="redirectTo" value={redirectTo} />

          <Input
            ref={inputRef}
            type="password"
            name="password"
            autoComplete="current-password"
            required
            placeholder="Access password"
            className="w-full"
            onChange={() => setError(undefined)}
          />

          {error && <p className="mt-2 text-sm text-bolt-elements-icon-error">{error}</p>}

          <Button type="submit" className="mt-4 w-full" disabled={submitting}>
            {submitting ? 'Checking…' : 'Sign in'}
          </Button>
        </Form>
      </div>
    </div>
  );
}
