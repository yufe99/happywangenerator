// GET /api/job?id=... — poll a generation job.
// Polls the relay while the job is open; on failure the charge is
// refunded exactly once (back into the buckets it came from) and a
// free-daily slot used by the failed job is restored for that day;
// on success the result URL is stored on the job.
import { currentUser, json } from "../_shared.js";
import { refundCredits, totalBalance } from "../_packs.js";
import { relayConfigured, relayPoll } from "../_relay.js";
import { freeDailyKey } from "./generate.js";

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);

  const id = new URL(request.url).searchParams.get("id");
  if (!id) return json({ error: "id_required" }, 400);
  const raw = await env.KV.get(`job:${id}`);
  if (!raw) return json({ error: "job_not_found" }, 404);
  const job = JSON.parse(raw);
  if (job.sub !== user.sub) return json({ error: "job_not_found" }, 404);

  if (job.status === "submitting" && !job.relay_id && Date.now() - Date.parse(job.created_at || 0) > 3 * 60 * 1000 && !job.refunded) {
    // Async relay submit never landed (worker cut off): fail + refund once.
    const rawUser = await env.KV.get(`user:${user.sub}`);
    if (rawUser) {
      const u = JSON.parse(rawUser);
      refundCredits(u, {
        fromMonthly: job.cost_from_monthly || 0,
        fromPack: job.cost_from_pack != null ? job.cost_from_pack : job.cost || 0,
      });
      await env.KV.put(`user:${user.sub}`, JSON.stringify(u));
      job.refunded = true;
    }
    job.status = "failed";
    job.error = job.error || "submit_timeout";
    await env.KV.put(`job:${id}`, JSON.stringify(job), { expirationTtl: 30 * 24 * 3600 });
  }

  if (job.relay_id && job.status !== "failed" && !(job.status === "succeeded" && job.result_url && !/localhost|127\.0\.0\.1/.test(job.result_url)) && relayConfigured(env)) {
    try {
      const r = await relayPoll(env, job.relay_id, job.provider);
      job.status = r.status;
      if (r.status === "succeeded" && r.url && !/localhost|127\.0\.0\.1/.test(r.url)) job.result_url = r.url;
      if (r.status === "failed" && !job.refunded) {
        const rawUser = await env.KV.get(`user:${user.sub}`);
        if (rawUser) {
          const u = JSON.parse(rawUser);
          // Jobs created before the bucket split refund to pack credits.
          refundCredits(u, {
            fromMonthly: job.cost_from_monthly || 0,
            fromPack: job.cost_from_pack != null ? job.cost_from_pack : job.cost || 0,
          });
          await env.KV.put(`user:${user.sub}`, JSON.stringify(u));
          job.refunded = true;
        }
        if (job.free && job.free_date) {
          const key = freeDailyKey(user.sub, job.free_date);
          if ((await env.KV.get(key)) === job.id) await env.KV.delete(key);
        }
      }
      await env.KV.put(`job:${id}`, JSON.stringify(job), { expirationTtl: 30 * 24 * 3600 });
    } catch {
      // Relay hiccup: report the last known status, retry on next poll.
    }
  }

  const rawUser = await env.KV.get(`user:${user.sub}`);
  const balance = rawUser ? totalBalance(JSON.parse(rawUser)) : totalBalance(user);
  return json({
    job_id: job.id,
    status: job.status,
    result_url: job.result_url && !/localhost|127\.0\.0\.1/.test(job.result_url) ? job.result_url : (job.status === "succeeded" ? `/api/job-video?id=${job.id}` : job.result_url),
    cost: job.cost,
    free: Boolean(job.free),
    refunded: job.refunded,
    error: job.error || null,
    balance,
  });
}
