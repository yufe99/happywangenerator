// Shared job reconciliation for HappyWan generations.
//
// A job's stored status only moves when somebody polls upstream.
// The studio/homepage poll /api/job while the tab stays open, but a
// user who closes the tab (or waits past the frontend's 30-minute
// poll window) used to find the job frozen at queued/running in
// My Videos forever, because /api/jobs returned the stored record
// without ever asking upstream. Every read path (single job, list,
// video stream) now reconciles open jobs through refreshJob first.
import { refundCredits } from "./_packs.js";
import { relayConfigured, relayPoll } from "./_relay.js";

const JOB_TTL = 30 * 24 * 3600;
const SUBMIT_TIMEOUT_MS = 3 * 60 * 1000;
// A video job still not terminal after this long is never coming
// back (upstream tasks expire well before this); fail + refund
// instead of leaving it "running" in My Videos forever.
const STALE_MS = 6 * 60 * 60 * 1000;
// Upstream says the task does not exist: give it a grace window for
// submit/poll propagation, then fail + refund.
const NOT_FOUND_GRACE_MS = 30 * 60 * 1000;

export function isOpen(job) {
  if (!job || job.status === "failed") return false;
  if (job.status === "succeeded" && job.result_url) return false;
  return true;
}

async function refundOnce(env, job) {
  if (job.refunded) return;
  const rawUser = await env.KV.get(`user:${job.sub}`);
  if (!rawUser) return;
  const u = JSON.parse(rawUser);
  // Jobs created before the bucket split refund to pack credits.
  refundCredits(u, {
    fromMonthly: job.cost_from_monthly || 0,
    fromPack: job.cost_from_pack != null ? job.cost_from_pack : job.cost || 0,
  });
  await env.KV.put(`user:${job.sub}`, JSON.stringify(u));
  job.refunded = true;
  if (job.free && job.free_date) {
    const key = `freegen:${job.sub}:${job.free_date}`;
    if ((await env.KV.get(key)) === job.id) await env.KV.delete(key);
  }
}

async function failJob(env, job, error) {
  job.status = "failed";
  job.error = job.error || error;
  await refundOnce(env, job);
}

// Poll upstream for an open job and persist any change. Returns the
// (possibly updated) job. Never throws: a relay hiccup leaves the
// last known status for the next read to retry.
export async function refreshJob(env, job) {
  if (!isOpen(job)) return job;
  const age = Date.now() - Date.parse(job.created_at || 0);
  const before = JSON.stringify([job.status, job.result_url, job.refunded, job.error]);

  try {
    if (!job.relay_id) {
      // Async relay submit never landed (worker cut off).
      if (job.status === "submitting" && age > SUBMIT_TIMEOUT_MS) {
        await failJob(env, job, "submit_timeout");
      }
    } else if (relayConfigured(env, job.provider)) {
      try {
        const r = await relayPoll(env, job.relay_id, job.provider, job.poll_path);
        if (r.path) job.poll_path = r.path;
        job.status = r.status;
        // Store the URL exactly as upstream gave it — including a
        // localhost relay URL. /api/job-video rebases/proxies it;
        // discarding it here (the old behaviour) lost the result.
        if (r.url) {
          job.result_url = r.url;
          job.result_url_at = new Date().toISOString();
        }
        if (r.status === "failed") await failJob(env, job, "upstream_failed");
        else if (isOpen(job) && age > STALE_MS) await failJob(env, job, "upstream_timeout");
      } catch (e) {
        job.last_poll_error = String((e && e.message) || e).slice(0, 300);
        if ((e.httpStatus === 404 || e.httpStatus === 410) && age > NOT_FOUND_GRACE_MS) {
          await failJob(env, job, "upstream_task_not_found");
        } else if (age > STALE_MS) {
          await failJob(env, job, "upstream_unreachable");
        }
      }
    }
  } catch {
    // KV/refund hiccup: report last known status, retry on next read.
  }

  const after = JSON.stringify([job.status, job.result_url, job.refunded, job.error]);
  if (after !== before) {
    job.updated_at = new Date().toISOString();
    try {
      await env.KV.put(`job:${job.id}`, JSON.stringify(job), { expirationTtl: JOB_TTL });
    } catch {}
  }
  return job;
}

// Resolve a job for its owner. The list endpoint finds jobs through
// the per-user index (jobs:{sub}); the single-job and video-proxy
// endpoints used to look up only job:{id} and demand an exact
// job.sub === user.sub match, so any id/scope drift between the two
// paths (a relay task id instead of our job id, a "job:"-prefixed
// id, a sub stored as a number) showed "Done" in My Videos while
// the player got job_not_found. Look up the same way the list does:
// direct key first, then the owner's index, matching either our job
// id or the upstream relay id. Presence in the owner's index is the
// ownership proof; a direct hit owned by somebody else (and absent
// from this user's index) still 404s.
export async function findOwnedJob(env, user, rawId) {
  const id = String(rawId || "").trim().replace(/^job:/, "");
  if (!id || !user || user.sub == null) return null;
  const sub = String(user.sub);
  const get = async (key) => {
    try {
      // Shortest cache the KV API allows: a stale negative read in
      // this PoP must not hide a job the list just reconciled.
      const raw = await env.KV.get(key, { cacheTtl: 30 });
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const direct = await get(`job:${id}`);
  if (direct && String(direct.sub) === sub) return direct;
  const idx = (await get(`jobs:${sub}`)) || [];
  if (Array.isArray(idx)) {
    for (const idxId of [...new Set(idx)].slice(0, 50)) {
      const job = idxId === id && direct ? direct : await get(`job:${idxId}`);
      if (!job) continue;
      if (String(job.id) === id || (job.relay_id && String(job.relay_id) === id)) {
        if (String(job.sub) !== sub) job.sub = sub; // index wins; repair drift
        return job;
      }
    }
  }
  return null;
}

const LOCALHOST = /localhost|127\.0\.0\.1/;

// What the browser should play/download: always our own proxy, never
// the raw upstream URL. Upstream result links are signed and expire
// (and some reject hotlinking), which is the "dead link" users hit
// in My Videos a day later. The proxy re-polls upstream for a fresh
// URL when the stored one has expired.
export function publicResultUrl(job) {
  return job.status === "succeeded"
    ? `/api/job-video?id=${encodeURIComponent(job.id)}`
    : null;
}

// Direct upstream URL, only for handing to the edit pipeline (which
// fetches server-side and cannot use the login-gated proxy). May be
// expired for old jobs; the edit submit then fails and refunds.
export function directSourceUrl(job) {
  return job.result_url && /^https?:\/\//.test(job.result_url) && !LOCALHOST.test(job.result_url)
    ? job.result_url
    : null;
}
