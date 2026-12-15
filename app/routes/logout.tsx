import { redirect } from 'react-router';

import type { ActionFunctionArgs } from 'react-router';
import { createLogoutCookie } from '~/lib/.server/auth';

/**
 * End the session.
 *
 * POST-only: a GET to /logout is treated as a navigation mistake and simply
 * returns to the home page without touching the session cookie.
 */
export async function action({ request }: ActionFunctionArgs) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: '/login',
      'Set-Cookie': createLogoutCookie(request),
    },
  });
}

export async function loader() {
  return redirect('/');
}
