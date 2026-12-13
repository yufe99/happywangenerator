// GET /api/jobs — the signed-in user's recent generations (history).
import { currentUser, json } from "../_shared.js";
export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  const idx = JSON.parse((await env.KV.get(`jobs:${user.sub}`)) || "[]");
  const jobs = [];
  for (const id of idx.slice(0, 20)) {
    const raw = await env.KV.get(`job:${id}`);
    if (!raw) continue;
    const j = JSON.parse(raw);
    jobs.push({ id: j.id, mode: j.mode || 'generate', model: j.model, duration: j.duration, cost: j.cost,
      status: j.status, result_url: j.result_url && !/localhost|127\.0\.0\.1/.test(j.result_url) ? j.result_url : (j.status === 'succeeded' ? `/api/job-video?id=${j.id}` : j.result_url), created_at: j.created_at,
      prompt: String(j.prompt || "").slice(0, 120) });
  }
  return json({ jobs });
}
