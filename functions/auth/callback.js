// GET /auth/callback — finish the Google OAuth flow, upsert the user, set the session cookie.
import { cookieHeader, getCookie, notConfiguredPage, signValue, upsertUser, verifyValue } from "../_shared.js";

function fail(message) {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Sign-in problem</title>
<style>body{background:#121212;color:#e8e8e8;font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.box{max-width:460px;padding:36px;background:#1d1d1d;border:1px solid #343434;border-radius:16px;text-align:center}
h1{font-size:22px;margin:0 0 10px}p{color:#adadad;line-height:1.6}a{color:#b2a5ff}</style></head>
<body><div class="box"><h1>Sign-in didn't complete</h1><p>${message}</p>
<p><a href="/auth/google">Try again</a> · <a href="/">Back home</a></p></div></body></html>`;
  return new Response(html, { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export async function onRequestGet({ request, env }) {
  const clientSecret = env.GOOGLE_CLIENT_SECRET || env[" GOOGLE_CLIENT_SECRET"];
  if (!env.GOOGLE_CLIENT_ID || !clientSecret || !env.SESSION_SECRET) {
    return notConfiguredPage();
  }
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return fail("Google didn't return an authorization code.");
  const stateCookie = getCookie(request, "hw_state");
  if (!stateCookie || stateCookie !== state) return fail("The sign-in session expired or didn't match. Please try again.");
  const stateObj = await verifyValue(state, env.SESSION_SECRET);
  if (!stateObj) return fail("The sign-in session expired. Please try again.");

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: clientSecret,
      redirect_uri: `${url.origin}/auth/callback`,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) return fail("Google rejected the sign-in code. Please try again.");
  const tokens = await tokenRes.json();

  const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  if (!infoRes.ok) return fail("Couldn't read your Google profile. Please try again.");
  const profile = await infoRes.json();
  if (!profile.sub) return fail("Google didn't return a user id. Please try again.");

  const user = await upsertUser(env, profile);
  // Waffo store review: the reviewer mailbox gets max privileges
  // (a topped-up credit balance) so Waffo's team can test generation.
  if (user.email === "waffotester@gmail.com" && (user.credits || 0) < 100000) {
    user.credits = 100000;
    user.reviewer = true;
    await env.KV.put(`user:${user.sub}`, JSON.stringify(user));
  }
  const session = await signValue(
    { sub: user.sub, email: user.email, exp: Date.now() + 30 * 24 * 3600 * 1000 },
    env.SESSION_SECRET
  );
  return new Response(null, {
    status: 302,
    headers: {
      Location: (stateObj.ret&&stateObj.ret.startsWith("/")&&!stateObj.ret.startsWith("//"))?stateObj.ret:"/account/",
      "Set-Cookie": cookieHeader("hw_session", session, 30 * 24 * 3600),
      "Cache-Control": "no-store",
    },
  });
}
