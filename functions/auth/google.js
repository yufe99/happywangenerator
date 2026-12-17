// GET /auth/google — start the Google OAuth flow.
import { cookieHeader, notConfiguredPage, signValue } from "../_shared.js";

export async function onRequestGet({ request, env }) {
  if (!env.GOOGLE_CLIENT_ID || !env.SESSION_SECRET) return notConfiguredPage();
  const url = new URL(request.url);
  const state = await signValue(
    { nonce: crypto.randomUUID(), ret: (url.searchParams.get('return')||'').startsWith('/')?url.searchParams.get('return'):'/account/', exp: Date.now() + 10 * 60 * 1000 },
    env.SESSION_SECRET
  );
  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  auth.searchParams.set("redirect_uri", `${url.origin}/auth/callback`);
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", "openid email profile");
  auth.searchParams.set("state", state);
  auth.searchParams.set("prompt", "select_account");
  return new Response(null, {
    status: 302,
    headers: {
      Location: auth.toString(),
      "Set-Cookie": cookieHeader("hw_state", state, 600),
      "Cache-Control": "no-store",
    },
  });
}
