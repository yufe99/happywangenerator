// Email capture for model/API launch updates. Stored in the same KV
// namespace as accounts (bound as `KV`): subscriber:<email>.
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
  if (body.website) return json({ ok: true }); // honeypot: silently accept bots
  const email = String(body.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254)
    return json({ error: "Enter a valid email address." }, 400);
  if (!env.KV) return json({ error: "Sign-up is temporarily unavailable." }, 503);

  // Light rate limit per IP (hashed, never stored raw).
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  const ipHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
  const rlKey = `subscribe-rl:${ipHash}`;
  const count = parseInt((await env.KV.get(rlKey)) || "0", 10);
  if (count >= 5) return json({ error: "Too many sign-ups from this connection. Try again later." }, 429);
  await env.KV.put(rlKey, String(count + 1), { expirationTtl: 3600 });

  const source = ["home", "pricing"].includes(body.source) ? body.source : "home";
  const key = `subscriber:${email}`;
  const existing = await env.KV.get(key);
  if (!existing) {
    await env.KV.put(key, JSON.stringify({ email, source, at: new Date().toISOString() }));
  }
  return json({ ok: true, already: !!existing });
}
