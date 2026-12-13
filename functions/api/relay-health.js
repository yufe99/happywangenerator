// GET /api/relay-health — signed-in diagnostic: can Pages reach the
// relay, and does the relay token list the HappyWan models?
// No generation is submitted and nothing is charged.
import { currentUser, json } from "../_shared.js";

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  const out = {
    relay_base_set: Boolean(env.RELAY_BASE_URL),
    relay_key_set: Boolean(env.RELAY_API_KEY),
    relay_key_len: env.RELAY_API_KEY ? env.RELAY_API_KEY.length : 0,
  };
  if (!env.RELAY_BASE_URL || !env.RELAY_API_KEY) return json(out);
  try {
    const r = await fetch(`${env.RELAY_BASE_URL}/api/status`);
    out.status_http = r.status;
  } catch (e) {
    out.status_error = String(e && e.message || e).slice(0, 200);
  }
  try {
    const r = await fetch(`${env.RELAY_BASE_URL}/v1/models`, {
      headers: { Authorization: `Bearer ${env.RELAY_API_KEY}` },
    });
    out.models_http = r.status;
    const d = await r.json().catch(() => null);
    const list = (d && (d.data || d.models)) || [];
    out.models = Array.isArray(list)
      ? list.map((m) => (typeof m === "string" ? m : m.id)).filter(Boolean).slice(0, 20)
      : [];
    if (!r.ok && d) out.models_error = JSON.stringify(d).slice(0, 300);
  } catch (e) {
    out.models_error = String(e && e.message || e).slice(0, 200);
  }
  return json(out);
}
