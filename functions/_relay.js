// Relay adapter — talks to Alexander's own relay (中转站), which hosts the
// video models. Customers never leave happywangenerator.online; this backend
// submits and polls jobs server-side.
//
// Configuration (Pages env vars, set by Alexander / Muse in the dashboard):
//   RELAY_BASE_URL  e.g. https://relay.example.com   (no trailing slash)
//   RELAY_API_KEY   bearer key for the relay
//
// The request/response shape below follows the common OpenAI-compatible
// video-generation pattern. If the relay's actual paths or field names
// differ, adjust ONLY this file.

// Provider selection: if FDAI_API_KEY is set (Pages secret, token must be
// in fdai group happywan-普通 which supports 2-45s; 官 group is 4-45s),
// submit/poll direct to api.fdai.xyz and bypass the relay plugin layer.
// Otherwise use Alexander's relay. Model names on fdai have no -short.
export function relayProvider(env, force) {
  // MAGI-2: direct to fdai with a magi-group token when
  // FDAI_MAGI_API_KEY is set; otherwise the relay, once a magi
  // channel exists there. HappyWan routing is unchanged.
  if (force === "magi") {
    if (env.FDAI_MAGI_API_KEY) {
      return { name: "fdai-magi", base: env.FDAI_BASE_URL || "https://api.fdai.xyz", key: env.FDAI_MAGI_API_KEY };
    }
    return { name: "relay", base: env.RELAY_BASE_URL, key: env.RELAY_API_KEY };
  }
  if (force === "fdai-magi" && env.FDAI_MAGI_API_KEY) {
    return { name: "fdai-magi", base: env.FDAI_BASE_URL || "https://api.fdai.xyz", key: env.FDAI_MAGI_API_KEY };
  }
  if ((force === "fdai" || (!force && env.FDAI_API_KEY)) && env.FDAI_API_KEY) {
    return { name: "fdai", base: env.FDAI_BASE_URL || "https://api.fdai.xyz", key: env.FDAI_API_KEY };
  }
  return { name: "relay", base: env.RELAY_BASE_URL, key: env.RELAY_API_KEY };
}

export function relayConfigured(env) {
  const p = relayProvider(env);
  return Boolean(p.base && p.key);
}

function relayHeaders(env, force) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${relayProvider(env, force).key}`,
  };
}

export async function relaySubmit(env, { model, prompt, duration, ...extra }, force) {
  const p = relayProvider(env, force);
  if (p.name.startsWith("fdai")) model = model.replace(/-short$/, "");
  const res = await fetch(`${p.base}/v1/video/generations`, {
    method: "POST",
    headers: relayHeaders(env, force),
    body: JSON.stringify({ model, prompt, duration, ...extra }),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error(`relay submit failed: HTTP ${res.status} ${data ? JSON.stringify(data).slice(0, 1500) : ""}`);
  }
  const id = data.id || data.task_id || (data.data && (data.data.id || data.data.task_id));
  if (!id) throw new Error("relay submit: no job id in response");
  return String(id);
}

export async function relayPoll(env, relayId, provider) {
  const p = relayProvider(env, provider);
  const res = await fetch(
    `${p.base}/v1/video/generations/${encodeURIComponent(relayId)}`,
    { headers: relayHeaders(env, provider) }
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(`relay poll failed: HTTP ${res.status}`);
  const body = data.data && typeof data.data === "object" ? data.data : data;
  const raw = String(body.status || body.state || "").toLowerCase();
  let status = "running";
  if (["succeeded", "success", "completed", "complete", "done"].includes(raw)) status = "succeeded";
  else if (["failed", "failure", "error", "cancelled", "canceled"].includes(raw)) status = "failed";
  else if (["queued", "pending", "submitted", "waiting"].includes(raw)) status = "queued";
  let url =
    (body.metadata && body.metadata.video_url) || body.video_url || body.result_url || body.url || body.output_url ||
    (body.output && typeof body.output === "object" && !Array.isArray(body.output)
      ? body.output.video_url || body.output.url || body.output.result_url
      : null) ||
    (Array.isArray(body.output) ? body.output[0] : null) || null;
  if (!url) {
    // Deep fallback: first https URL ending in .mp4/.mov anywhere in payload.
    const m = JSON.stringify(data).replace(/\\//g, "/").match(/https?:\/\/[^" ]+(?:\.(?:mp4|mov)|mime_type=video)[^" ]*/i);
    if (m) url = m[0];
  }
  return { status, url };
}
