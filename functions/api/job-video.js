// GET /api/job-video?id=... — stream a finished video to its owner.
// The relay returns result URLs on its own localhost origin, which
// customers cannot open; this endpoint fetches the content from the
// relay with the server-side key and streams it back.
import { currentUser, json } from "../_shared.js";
import { relayConfigured, relayProvider } from "../_relay.js";

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return json({ error: "id_required" }, 400);
  const raw = await env.KV.get(`job:${id}`);
  if (!raw) return json({ error: "job_not_found" }, 404);
  const job = JSON.parse(raw);
  if (job.sub !== user.sub) return json({ error: "job_not_found" }, 404);
  const prov = relayProvider(env, job.provider);
  if (!relayConfigured(env) || !job.relay_id) return json({ error: "not_ready" }, 503);
  let upstream;
  try {
    const direct = job.result_url && /^https?:\/\//.test(job.result_url) && !/localhost|127\.0\.0\.1/.test(job.result_url)
      ? job.result_url : null;
    upstream = direct
      ? await fetch(direct, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36", Referer: "https://www.jianying.com/" } })
      : await fetch(
          `${prov.base}/v1/videos/${encodeURIComponent(job.relay_id)}/content`,
          { headers: { Authorization: `Bearer ${prov.key}` }, redirect: "manual" }
        );
    const loc = upstream.headers.get("Location");
    if (loc && upstream.status >= 300 && upstream.status < 400) {
      const target = loc.replace(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/, prov.base);
      upstream = await fetch(target, { headers: { Authorization: `Bearer ${prov.key}` } });
    }
  } catch (e) {
    return json({ error: "video_fetch_failed", detail: String((e && e.message) || e).slice(0, 200) }, 200);
  }
  if (!upstream.ok || !upstream.body) {
    return json({ error: "video_unavailable", http_status: upstream.status }, 200);
  }
  return new Response(upstream.body, {
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "video/mp4",
      "Content-Disposition": `attachment; filename="happywan-${job.id}.mp4"`,
      "Cache-Control": "private, no-store",
    },
  });
}
