// GET /api/job?id=... — poll a generation job.
// Reconciles the job with upstream (see _jobs.js): on failure the
// charge is refunded exactly once, on success the result URL is
// stored on the job and a stable same-origin proxy URL is returned
// (raw upstream links are signed and expire).
import { currentUser, json } from "../_shared.js";
import { totalBalance } from "../_packs.js";
import { refreshJob, publicResultUrl, directSourceUrl } from "../_jobs.js";

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);

  const id = new URL(request.url).searchParams.get("id");
  if (!id) return json({ error: "id_required" }, 400);
  const raw = await env.KV.get(`job:${id}`);
  if (!raw) return json({ error: "job_not_found" }, 404);
  const job = JSON.parse(raw);
  if (job.sub !== user.sub) return json({ error: "job_not_found" }, 404);

  await refreshJob(env, job);

  const rawUser = await env.KV.get(`user:${user.sub}`);
  const balance = rawUser ? totalBalance(JSON.parse(rawUser)) : totalBalance(user);
  return json({
    job_id: job.id,
    status: job.status,
    result_url: publicResultUrl(job),
    source_url: directSourceUrl(job),
    cost: job.cost,
    free: Boolean(job.free),
    refunded: job.refunded,
    error: job.error || null,
    last_poll_error: job.last_poll_error || null,
    balance,
  });
}
