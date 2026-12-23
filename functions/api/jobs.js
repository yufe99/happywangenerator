// GET /api/jobs — the signed-in user's recent generations (history).
//
// Open jobs are reconciled with upstream before answering: this list
// is what My Videos renders, and it must not show a job frozen at
// queued/running just because the tab that submitted it was closed
// before the frontend poll saw it finish.
import { currentUser, json } from "../_shared.js";
import { refreshJob, isOpen, publicResultUrl, directSourceUrl } from "../_jobs.js";

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  const limit = Math.min(
    50,
    Math.max(1, parseInt(new URL(request.url).searchParams.get("limit") || "50", 10) || 50)
  );
  const idx = JSON.parse((await env.KV.get(`jobs:${user.sub}`)) || "[]");
  const ids = [...new Set(idx)].slice(0, limit);
  const jobs = [];
  for (const id of ids) {
    const raw = await env.KV.get(`job:${id}`);
    if (!raw) continue;
    jobs.push(JSON.parse(raw));
  }
  // Reconcile open jobs in parallel (bounded: a user rarely has more
  // than a couple in flight; cap upstream polls per list read).
  const open = jobs.filter(isOpen).slice(0, 20);
  if (open.length) await Promise.allSettled(open.map((j) => refreshJob(env, j)));

  return json({
    jobs: jobs.map((j) => ({
      id: j.id,
      mode: j.mode || "generate",
      model: j.model,
      duration: j.duration,
      cost: j.cost,
      status: j.status,
      result_url: publicResultUrl(j),
      source_url: directSourceUrl(j),
      refunded: Boolean(j.refunded),
      error: j.error || null,
      last_poll_error: j.last_poll_error || null,
      created_at: j.created_at,
      prompt: String(j.prompt || "").slice(0, 120),
    })),
  });
}
