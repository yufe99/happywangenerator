// GET /api/job-video?id=... — stream a finished video to its owner.
//
// The browser only ever sees this same-origin URL. Raw upstream
// result links cannot be handed out: the relay returns URLs on its
// own localhost origin, and fdai/DashScope links are signed and
// expire (the "dead link" in My Videos). This endpoint fetches the
// bytes server-side, and when the stored URL has expired it re-polls
// upstream for a fresh one before giving up.
import { currentUser, json } from "../_shared.js";
import { relayConfigured, relayPoll, relayProvider } from "../_relay.js";
import { refreshJob, isOpen, findOwnedJob } from "../_jobs.js";

const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/;

// Fetch a candidate URL, following redirects manually so localhost
// relay redirects can be rebased onto the provider's public origin.
// The bearer key is only sent to the provider origin, never to a
// third-party result host.
async function tryFetch(url, prov, range) {
  let target = url;
  for (let hop = 0; hop < 4; hop++) {
    const rebased = LOCALHOST.test(target);
    if (rebased) target = target.replace(LOCALHOST, prov.base || "");
    let host = "";
    try { host = new URL(target).host; } catch { return null; }
    let provHost = "";
    try { provHost = new URL(prov.base).host; } catch {}
    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36",
      Referer: "https://www.jianying.com/",
    };
    if (prov.key && host === provHost) headers.Authorization = `Bearer ${prov.key}`;
    if (range) headers.Range = range;
    let res;
    try {
      res = await fetch(target, { headers, redirect: "manual" });
    } catch {
      return null;
    }
    const loc = res.headers.get("Location");
    if (loc && res.status >= 300 && res.status < 400) {
      target = new URL(loc, target).toString();
      continue;
    }
    const type = res.headers.get("Content-Type") || "";
    // Some provider content endpoints answer 200 JSON carrying the
    // real (signed) video URL instead of bytes — follow it.
    if (res.ok && /json/i.test(type)) {
      const text = await res.text().catch(() => "");
      const m =
        text.match(/"(?:video_url|result_url|output_url|download_url|url)"\s*:\s*"(https?:[^"]+)"/) ||
        text.match(/https?:\/\/[^"\\\s]+\.(?:mp4|mov|webm)(?:\?[^"\\\s]*)?/i);
      if (m) {
        target = (m[1] || m[0]).replace(/\\\//g, "/");
        continue;
      }
      return { failed: true, httpStatus: res.status };
    }
    // An expired signed URL answers 403/404, or 200 with an HTML
    // error body — neither is a video.
    if (!res.ok || !res.body || /html|xml|text\//i.test(type)) {
      try { await res.body?.cancel(); } catch {}
      return { failed: true, httpStatus: res.status };
    }
    return { res };
  }
  return { failed: true, httpStatus: 0 };
}

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  const params = new URL(request.url).searchParams;
  const id = params.get("id");
  if (!id) return json({ error: "id_required" }, 400);
  const job = await findOwnedJob(env, user, id);
  if (!job) return json({ error: "job_not_found" }, 404);

  // The player may be the first read after the job finished upstream.
  if (isOpen(job)) await refreshJob(env, job);
  if (job.status !== "succeeded") {
    return json({ error: "not_ready", status: job.status }, 409);
  }

  const prov = relayProvider(env, job.provider);
  const range = request.headers.get("Range");
  let lastStatus = 0;

  const attempt = async (url) => {
    if (!url) return null;
    const r = await tryFetch(url, prov, range);
    if (r && r.res) return r.res;
    if (r && r.httpStatus) lastStatus = r.httpStatus;
    return null;
  };

  // 1) Stored result URL (direct signed link or localhost relay URL).
  let upstream = await attempt(job.result_url);

  // 2) Stored URL expired/dead: re-poll upstream for a fresh URL.
  if (!upstream && job.relay_id && relayConfigured(env, job.provider)) {
    try {
      const r = await relayPoll(env, job.relay_id, job.provider, job.poll_path);
      if (r.path) job.poll_path = r.path;
      if (r.url) {
        if (r.url !== job.result_url) {
          job.result_url = r.url;
          job.result_url_at = new Date().toISOString();
          await env.KV.put(`job:${job.id}`, JSON.stringify(job), {
            expirationTtl: 30 * 24 * 3600,
          });
        }
        upstream = await attempt(r.url);
      }
    } catch (e) {
      if (e.httpStatus) lastStatus = e.httpStatus;
    }
  }

  // 3) Provider content endpoints (OpenAI-style and plugin-style).
  if (!upstream && job.relay_id && prov.base && prov.key) {
    for (const path of [
      `/v1/videos/${encodeURIComponent(job.relay_id)}/content`,
      `/v1/video/generations/${encodeURIComponent(job.relay_id)}/content`,
    ]) {
      upstream = await attempt(`${prov.base}${path}`);
      if (upstream) break;
    }
  }

  if (!upstream) {
    return json(
      { error: "video_unavailable", http_status: lastStatus || null },
      502
    );
  }

  const download = params.get("download") === "1";
  const headers = {
    "Content-Type": upstream.headers.get("Content-Type") || "video/mp4",
    // Inline by default so <video> can play it; attachment only for
    // the explicit Download button.
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="happywan-${job.id}.mp4"`,
    "Cache-Control": "private, no-store",
    "Accept-Ranges": upstream.headers.get("Accept-Ranges") || "bytes",
  };
  for (const h of ["Content-Length", "Content-Range"]) {
    const v = upstream.headers.get(h);
    if (v) headers[h] = v;
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
