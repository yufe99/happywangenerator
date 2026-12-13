import { currentUser, json } from "../_shared.js";
export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  const raw = await env.KV.get("diag:last-generate");
  return json(raw ? JSON.parse(raw) : { stage: "none" });
}
