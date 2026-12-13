// Shared helpers for HappyWan Generator auth (Pages Functions).
// Users and credit balances live in the KV namespace bound as `KV`.
// Sessions are HMAC-signed cookies; no server-side session store.

const enc = new TextEncoder();

function b64url(bytes) {
  let s = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
  return crypto.subtle.sign("HMAC", key, enc.encode(data));
}

export async function signValue(payloadObj, secret) {
  const payload = b64url(enc.encode(JSON.stringify(payloadObj)));
  const sig = b64url(await hmac(secret, payload));
  return `${payload}.${sig}`;
}

export async function verifyValue(token, secret) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payload, sig] = token.split(".");
  const expected = b64url(await hmac(secret, payload));
  if (sig !== expected) return null;
  try {
    const obj = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (obj.exp && Date.now() > obj.exp) return null;
    return obj;
  } catch {
    return null;
  }
}

export function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export function cookieHeader(name, value, maxAgeSeconds) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export async function currentUser(request, env) {
  const token = getCookie(request, "hw_session");
  if (!token || !env.SESSION_SECRET) return null;
  const session = await verifyValue(token, env.SESSION_SECRET);
  if (!session || !session.sub) return null;
  const raw = await env.KV.get(`user:${session.sub}`);
  if (!raw) return null;
  return JSON.parse(raw);
}

export async function upsertUser(env, profile) {
  const key = `user:${profile.sub}`;
  const now = new Date().toISOString();
  const existingRaw = await env.KV.get(key);
  const existing = existingRaw ? JSON.parse(existingRaw) : null;
  // Spread the existing record first so fields this function does not
  // know about (subscription, reviewer flag, ...) survive every login.
  const user = {
    ...(existing || {}),
    sub: profile.sub,
    email: profile.email || (existing && existing.email) || "",
    name: profile.name || (existing && existing.name) || "",
    picture: profile.picture || (existing && existing.picture) || "",
    credits: existing ? existing.credits || 0 : 0,
    created_at: existing ? existing.created_at : now,
    last_login_at: now,
  };
  await env.KV.put(key, JSON.stringify(user));
  return user;
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function notConfiguredPage() {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Google login — being set up</title>
<style>body{background:#121212;color:#e8e8e8;font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.box{max-width:460px;padding:36px;background:#1d1d1d;border:1px solid #343434;border-radius:16px;text-align:center}
h1{font-size:22px;margin:0 0 10px}p{color:#adadad;line-height:1.6}a{color:#b2a5ff}</style></head>
<body><div class="box"><h1>Google login is being set up</h1>
<p>The account system is built and goes live the moment the Google sign-in client is connected — very soon. Your generations and credits will live here.</p>
<p><a href="/">← Back to HappyWan Generator</a></p></div></body></html>`;
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
