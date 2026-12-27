// GET /api/job-video?id=... — stream a finished video to its owner.
//
// The browser only ever sees this same-origin URL. Raw upstream
// result links cannot be handed out: the relay returns URLs on its
// own localhost origin, and fdai/DashScope links are signed and
// expire (the "dead link" in My Videos). This endpoint fetches the
// bytes server-side, and when the stored URL has expired it re-polls
// upstream for a fresh one before giving up.
//
// fdai's /v1/videos/{id}/content endpoint is the stored result_url
// for MAGI-2 jobs. It is slow to first byte (it proxies/transcodes
// on demand) and its Range support is unreliable: a <video> player's
// "Range: bytes=0-" can come back 400/416/500 or hang, which showed
// up as a 502 here while the job itself was Done. So: header-only
// timeout (cleared once headers land, never killing the body
// stream), Range failure retries the same URL without Range and
// serves the full 200 (plays fine, seeking just re-fetches), and
// candidate URLs are de-duplicated so a slow content endpoint is
// never fetched three times in sequence.
import { currentUser, json } from "../_shared.js";
import { relayConfigured, relayPoll, relayProvider } from "../_relay.js";
import { refreshJob, isOpen, findOwnedJob } from "../_jobs.js";

const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/;
const HEADER_TIMEOUT_MS = 60000;

function diagUrl(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return "invalid-url";
  }
}

// Deep-search a JSON payload for a video URL (relative allowed).
function findJsonUrl(value, base, depth = 0) {
  if (depth > 6 || value == null) return null;
  if (typeof value === "string") {
    const s = value.replace(/\\\//g, "/");
    if (/^https?:\/\/[^"\\\s]+\.(?:mp4|mov|webm)(?:\?[^"\\\s]*)?$/i.test(s)) return s;
    if (/^\/(?:v1\/|api\/)[^"\\\s]*content[^"\\\s]*$/i.test(s)) {
      try { return new URL(s, base).toString(); } catch { return null; }
    }
    return null;
  }
  if (typeof value === "object") {
    const entries = Array.isArray(value)
      ? value.map((v) => ["", v])
      : Object.entries(value);
    // Result-ish keys first.
    for (const [k, v] of entries) {
      if (/(video|result|output|download|play|file)[_-]?url|^url$/i.test(k) &&
          typeof v === "string" && /^https?:\/\//.test(v)) {
        return v.replace(/\\\//g, "/");
      }
    }
    for (const [, v] of entries) {
      const hit = findJsonUrl(v, base, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

// Fetch a candidate URL, following redirects manually so localhost
// relay redirects can be rebased onto the provider's public origin.
// The bearer key is only sent to the provider origin, never to a
// third-party result host. Returns {res} on a streamable response,
// or {failed, httpStatus, error} — never throws.
async function tryFetch(url, prov, range, attempts, label) {
  let target = url;
  for (let hop = 0; hop < 5; hop++) {
    const rebased = LOCALHOST.test(target);
    if (rebased) target = target.replace(LOCALHOST, prov.base || "");
    let host = "";
    try { host = new URL(target).host; } catch {
      attempts.push({ label, url: diagUrl(target), error: "invalid_url" });
      return { failed: true, httpStatus: 0 };
    }
    let provHost = "";
    try { provHost = new URL(prov.base).host; } catch {}
    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36",
      Accept: "video/*,*/*;q=0.8",
    };
    // DashScope/OSS signed links sometimes check Referer; the fdai
    // API host must not get a foreign one (WAF/auth confusion).
    if (host !== provHost) headers.Referer = "https://www.jianying.com/";
    if (prov.key && host === provHost) headers.Authorization = `Bearer ${prov.key}`;
    if (range) headers.Range = range;

    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HEADER_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(target, { headers, redirect: "manual", signal: ctrl.signal });
    } catch (e) {
      clearTimeout(timer);
      attempts.push({
        label, url: diagUrl(target), range: Boolean(range),
        error: ctrl.signal.aborted ? "header_timeout" : String((e && e.name) || e),
        ms: Date.now() - started,
      });
      return { failed: true, httpStatus: 0 };
    }
    // Headers are in: disarm the timeout so a long body stream
    // (slow fdai content proxy) is never aborted mid-playback.
    clearTimeout(timer);
    const ms = Date.now() - started;

    const loc = res.headers.get("Location");
    if (loc && res.status >= 300 && res.status < 400) {
      attempts.push({ label, url: diagUrl(target), status: res.status, ms });
      try { await res.body?.cancel(); } catch {}
      target = new URL(loc, target).toString();
      continue;
    }
    const type = (res.headers.get("Content-Type") || "").toLowerCase();
    // Some provider content endpoints answer 200 JSON carrying the
    // real (signed) video URL instead of bytes — follow it.
    if (res.ok && /json/.test(type)) {
      const text = await res.text().catch(() => "");
      let next = null;
      try { next = findJsonUrl(JSON.parse(text), target); } catch {}
      if (!next) {
        const m = text.match(/https?:\/\/[^"\\\s]+\.(?:mp4|mov|webm)(?:\?[^"\\\s]*)?/i);
        if (m) next = m[0].replace(/\\\//g, "/");
      }
      attempts.push({ label, url: diagUrl(target), status: res.status, type, ms, json_url: Boolean(next) });
      if (next && next !== target) {
        target = next;
        continue;
      }
      return { failed: true, httpStatus: res.status };
    }
    // An expired signed URL answers 403/404, or 200 with an HTML/XML
    // error body — neither is a video. But octet-stream / text/plain
    // with a 2xx from a content endpoint usually IS the mp4 bytes;
    // rejecting those was a false 502. We normalise the type to
    // video/mp4 on the way out when upstream didn't say video/*.
    if (!res.ok || !res.body || /html|xml/.test(type)) {
      let snippet = "";
      try {
        snippet = (await res.text()).slice(0, 300)
          .replace(/https?:\/\/[^"\s]+/g, "<url>");
      } catch {}
      attempts.push({ label, url: diagUrl(target), status: res.status, type, range: Boolean(range), ms, body: snippet });
      return { failed: true, httpStatus: res.status };
    }
    attempts.push({ label, url: diagUrl(target), status: res.status, type, range: Boolean(range), ms });
    return { res };
  }
  attempts.push({ label, url: diagUrl(target), error: "too_many_redirects" });
  return { failed: true, httpStatus: 0 };
}

async function handle({ request, env }, headOnly) {
  const params = new URL(request.url).searchParams;
  const diag = params.get("diag") === "1";
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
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
  const range = headOnly ? null : request.headers.get("Range");
  const attempts = [];
  const tried = new Set();
  let lastStatus = 0;

  // Try one candidate URL. With a Range header, a failure retries
  // the same URL without Range before giving up on it — fdai's
  // content proxy mishandles Range, and a full 200 still plays.
  const attempt = async (url, label) => {
    if (!url) return null;
    const key = `${label}|${url}`;
    if (tried.has(key)) return null;
    tried.add(key);
    // Provider content endpoints mishandle Range and are slow to
    // first byte: never send Range there, one long attempt instead
    // of range+norange double timeouts. Signed CDN links keep Range.
    let useRange = range;
    try {
      if (prov.base && new URL(url).host === new URL(prov.base).host) useRange = null;
    } catch {}
    const r = await tryFetch(url, prov, useRange, attempts, label);
    if (r && r.res) return r.res;
    if (r && r.httpStatus) lastStatus = r.httpStatus;
    if (useRange) {
      const r2 = await tryFetch(url, prov, null, attempts, `${label}-norange`);
      if (r2 && r2.res) return r2.res;
      if (r2 && r2.httpStatus) lastStatus = r2.httpStatus;
    }
    return null;
  };

  // 0) Stored URL is a provider /content proxy endpoint: those are
  //    broken/slow for some channels (fdai MAGI-2 403s on its own
  //    filer port) while a re-poll returns the direct mp4. Refresh
  //    first instead of burning attempts on the proxy.
  let upstream = null;
  const storedIsContent = (() => {
    try {
      return prov.base && job.result_url &&
        new URL(job.result_url).host === new URL(prov.base).host &&
        /\/content\/?$/.test(new URL(job.result_url).pathname);
    } catch { return false; }
  })();
  if (storedIsContent && job.relay_id && relayConfigured(env, job.provider)) {
    try {
      const r = await relayPoll(env, job.relay_id, job.provider, job.poll_path);
      if (r.path) job.poll_path = r.path;
      if (r.url && r.url !== job.result_url) {
        job.result_url = r.url;
        job.result_url_at = new Date().toISOString();
        await env.KV.put(`job:${job.id}`, JSON.stringify(job), {
          expirationTtl: 30 * 24 * 3600,
        });
        attempts.push({ label: "repoll-first", url: diagUrl(r.url), note: "direct_url" });
      }
    } catch (e) {
      attempts.push({ label: "repoll-first", error: String((e && e.message) || e).slice(0, 200) });
    }
  }

  // 1) Stored result URL (direct signed link or provider content URL).
  upstream = await attempt(job.result_url, "stored");

  // 2) Provider content endpoints (OpenAI-style and plugin-style),
  //    skipping any URL already tried as the stored one.
  if (!upstream && job.relay_id && prov.base && prov.key) {
    for (const path of [
      `/v1/videos/${encodeURIComponent(job.relay_id)}/content`,
      `/v1/video/generations/${encodeURIComponent(job.relay_id)}/content`,
    ]) {
      const candidate = `${prov.base}${path}`;
      if (candidate === job.result_url) continue;
      upstream = await attempt(candidate, "content");
      if (upstream) break;
    }
  }

  // 3) Still nothing: re-poll upstream for a fresh URL (expired
  //    signed link) and try that. Poll last — it is the slowest
  //    path and usually returns the same content URL for fdai.
  if (!upstream && job.relay_id && relayConfigured(env, job.provider)) {
    try {
      const r = await relayPoll(env, job.relay_id, job.provider, job.poll_path);
      if (r.path) job.poll_path = r.path;
      if (r.url && r.url !== job.result_url) {
        job.result_url = r.url;
        job.result_url_at = new Date().toISOString();
        await env.KV.put(`job:${job.id}`, JSON.stringify(job), {
          expirationTtl: 30 * 24 * 3600,
        });
        upstream = await attempt(r.url, "repoll");
      } else if (r.url) {
        attempts.push({ label: "repoll", url: diagUrl(r.url), note: "same_as_stored" });
      }
    } catch (e) {
      if (e.httpStatus) lastStatus = e.httpStatus;
      attempts.push({ label: "repoll", error: String((e && e.message) || e).slice(0, 200) });
    }
  }

  console.log("job-video attempts", JSON.stringify(attempts));
  if (!upstream) {
    // 424, not 502: Cloudflare replaces origin 502/503/504 with its
    // own error page, swallowing this diagnostic JSON entirely.
    return json(
      { error: "video_unavailable", http_status: lastStatus || null, attempts },
      424
    );
  }
  if (diag) {
    const info = {
      ok: true, upstream_status: upstream.status,
      upstream_type: upstream.headers.get("Content-Type"),
      upstream_length: upstream.headers.get("Content-Length"),
      attempts,
    };
    try { await upstream.body?.cancel(); } catch {}
    return json(info, 200);
  }

  const download = params.get("download") === "1";
  const upstreamType = upstream.headers.get("Content-Type") || "";
  const headers = {
    "Content-Type": /^video\//i.test(upstreamType) ? upstreamType : "video/mp4",
    // Inline by default so <video> can play it; attachment only for
    // the explicit Download button.
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="happywan-${job.id}.mp4"`,
    "Cache-Control": "private, no-store",
    "Accept-Ranges": upstream.headers.get("Accept-Ranges") || "bytes",
  };
  for (const h of ["Content-Length", "Content-Range", "ETag", "Last-Modified"]) {
    const v = upstream.headers.get(h);
    if (v) headers[h] = v;
  }
  if (headOnly) {
    try { await upstream.body?.cancel(); } catch {}
    return new Response(null, { status: upstream.status, headers });
  }
  // Stream the body through untouched — no buffering, so playback
  // starts at upstream first byte and seeks stay cheap.
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function safe(ctx, headOnly) {
  try {
    return await handle(ctx, headOnly);
  } catch (e) {
    console.log("job-video crash", String((e && e.stack) || e).slice(0, 500));
    return json(
      { error: "video_proxy_crash", detail: String((e && e.message) || e).slice(0, 300) },
      424
    );
  }
}
export async function onRequestGet(ctx) { return safe(ctx, false); }
export async function onRequestHead(ctx) { return safe(ctx, true); }
