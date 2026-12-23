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
//
// `force` is either a model provider ("magi") at submit time or the
// provider name stored on the job ("relay" | "fdai" | "fdai-magi") at
// poll time. A stored provider must stay sticky: polling a relay job
// against fdai (or vice versa) 404s and the result never comes back,
// so an explicit stored provider never falls back to another channel
// just because a key was added/removed after the job was created.
export function relayProvider(env, force) {
  const fdaiBase = env.FDAI_BASE_URL || "https://api.fdai.xyz";
  // MAGI-2: direct to fdai with a magi-group token. No relay fallback:
  // the relay has no magi channel, so without the token the job is
  // simply not configured (generate.js refuses before charging).
  if (force === "magi" || force === "fdai-magi") {
    return { name: "fdai-magi", base: fdaiBase, key: env.FDAI_MAGI_API_KEY };
  }
  if (force === "fdai") {
    return { name: "fdai", base: fdaiBase, key: env.FDAI_API_KEY };
  }
  if (force === "relay") {
    return { name: "relay", base: env.RELAY_BASE_URL, key: env.RELAY_API_KEY };
  }
  if (env.FDAI_API_KEY) {
    return { name: "fdai", base: fdaiBase, key: env.FDAI_API_KEY };
  }
  return { name: "relay", base: env.RELAY_BASE_URL, key: env.RELAY_API_KEY };
}

export function relayConfigured(env, force) {
  const p = relayProvider(env, force);
  return Boolean(p.base && p.key);
}

function relayHeaders(env, force) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${relayProvider(env, force).key}`,
  };
}

// Breadth-first walk of a JSON payload, yielding [key, value] pairs
// shallow-first. Upstream shapes seen across relay / fdai / DashScope:
//   {id, status, metadata:{video_url}}            (New API video plugin)
//   {data:{task_id, task_status, results:[{url}]}} (DashScope-ish)
//   {output:{task_id, task_status, video_url}}     (DashScope native)
//   {status:"completed", url} / {state:"SUCCESS", output_url}
function* walk(obj, depth = 0, parentKey = "") {
  if (!obj || typeof obj !== "object" || depth > 6) return;
  // Array elements inherit the array's key, so e.g. the URLs inside
  // reference_video_urls:[...] stay recognisable as inputs.
  const entries = Array.isArray(obj)
    ? obj.map((v) => [parentKey, v])
    : Object.entries(obj);
  for (const [k, v] of entries) yield [k, v];
  for (const [k, v] of entries) {
    if (v && typeof v === "object") yield* walk(v, depth + 1, k);
  }
}

const ID_KEYS = ["task_id", "taskId", "job_id", "id"];
const STATUS_KEYS = ["task_status", "taskStatus", "status", "state"];
const URL_KEYS = [
  "video_url", "result_url", "output_url", "download_url",
  "videoUrl", "file_url", "url",
];
// Keys whose URLs are inputs echoed back by upstream, never the result.
const INPUT_KEY = /reference|source|input|prompt|image|audio/i;

function pickId(data) {
  // Shallowest level wins: the public task id lives at the top (or in
  // the data/output wrapper); a deeper task_id may be the private
  // upstream id, which the poll endpoints reject as not found.
  const levels = [data, data && data.data, data && data.output,
    data && data.data && data.data.output, data && data.result];
  for (const level of levels) {
    if (!level || typeof level !== "object" || Array.isArray(level)) continue;
    for (const key of ID_KEYS) {
      const v = level[key];
      if ((typeof v === "string" || typeof v === "number") && String(v)) return String(v);
    }
  }
  for (const key of ID_KEYS) {
    for (const [k, v] of walk(data)) {
      if (k === key && (typeof v === "string" || typeof v === "number") && String(v)) {
        return String(v);
      }
    }
  }
  return null;
}

function pickStatus(data) {
  for (const key of STATUS_KEYS) {
    for (const [k, v] of walk(data)) {
      if (k === key && typeof v === "string" && v.trim()) return v.trim().toLowerCase();
    }
  }
  for (const [k, v] of walk(data)) {
    if (/status|state/i.test(k) && typeof v === "string" && v.trim()) {
      return v.trim().toLowerCase();
    }
  }
  for (const [k, v] of walk(data)) {
    if (/^(completed|finished|done|success)$/i.test(k) && v === true) return "succeeded";
  }
  return "";
}

function pickUrl(data) {
  // 1) A URL under a result-ish key (metadata.video_url, results[0].url…).
  for (const [k, v] of walk(data)) {
    if (
      (URL_KEYS.includes(k) ||
        /(video|result|output|download|play|file)[_-]?url/i.test(k) ||
        /url[_-]?(video|result)/i.test(k)) &&
      typeof v === "string" &&
      /^https?:\/\//.test(v) && !INPUT_KEY.test(k)
    ) return v;
  }
  // result/results as a bare URL string or list of them.
  for (const [k, v] of walk(data)) {
    if ((k === "result" || k === "results") && typeof v === "string" && /^https?:\/\//.test(v)) return v;
  }
  // 2) output as a bare string / array of strings.
  for (const [k, v] of walk(data)) {
    if (k === "output" && typeof v === "string" && /^https?:\/\//.test(v)) return v;
    if (k === "output" && Array.isArray(v)) {
      const s = v.find((x) => typeof x === "string" && /^https?:\/\//.test(x));
      if (s) return s;
    }
  }
  // 3) Any video-looking URL anywhere (signed OSS links etc.), but
  //    never one stored under an input/reference key.
  for (const [k, v] of walk(data)) {
    if (
      typeof v === "string" && !INPUT_KEY.test(k) &&
      /^https?:\/\/[^" ]+(?:\.(?:mp4|mov|webm)(?:\?|$)|mime_type=video)/i.test(v)
    ) return v;
  }
  return null;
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
  const id = pickId(data);
  if (!id) throw new Error(`relay submit: no job id in response ${JSON.stringify(data).slice(0, 500)}`);
  return id;
}

const SUCCEEDED = ["succeeded", "success", "completed", "complete", "done", "finished", "succeed"];
const FAILED = ["failed", "failure", "error", "cancelled", "canceled", "expired", "timeout", "timed_out", "fail"];
const QUEUED = ["queued", "queueing", "pending", "submitted", "waiting", "created", "not_start", "not_started"];
const RUNNING = ["running", "in_progress", "in-progress", "processing", "generating", "started", "inprogress"];

// Query endpoints differ by channel: the relay's video plugin answers
// /v1/video/generations/{id}, while fdai direct channels (MAGI-2) may
// only answer the OpenAI-style /v1/videos/{id} or the generic task
// endpoint. Polling only the first path left finished MAGI jobs
// "queued" forever when it 404'd. Try each until one returns a
// recognisable task; remember the winning path on the job
// (preferredPath) so later polls go straight there.
const POLL_PATHS = [
  (id) => `/v1/video/generations/${encodeURIComponent(id)}`,
  (id) => `/v1/videos/${encodeURIComponent(id)}`,
  (id) => `/v1/tasks/${encodeURIComponent(id)}`,
];

function parsePoll(data) {
  const raw = pickStatus(data);
  const url = pickUrl(data);
  let status = "running";
  if (SUCCEEDED.includes(raw)) status = "succeeded";
  else if (FAILED.includes(raw)) status = "failed";
  else if (QUEUED.includes(raw)) status = "queued";
  else if (RUNNING.includes(raw)) status = "running";
  else if (url) {
    // Unknown/absent status word but a result URL is present: providers
    // only expose the URL once the video exists, so treat as done
    // instead of polling forever on a status word we don't know.
    status = "succeeded";
  }
  return { status, url, rawStatus: raw || null, recognised: Boolean(raw || url) };
}

export async function relayPoll(env, relayId, provider, preferredPath) {
  const p = relayProvider(env, provider);
  const paths = POLL_PATHS.map((f) => f(relayId));
  if (preferredPath && paths.includes(preferredPath)) {
    paths.sort((a, b) => (a === preferredPath ? -1 : b === preferredPath ? 1 : 0));
  }
  let lastErr = null;
  let notFound = 0;
  for (const path of paths) {
    let res, data;
    try {
      res = await fetch(`${p.base}${path}`, {
        headers: relayHeaders(env, provider),
        signal: AbortSignal.timeout(30000),
      });
      data = await res.json().catch(() => null);
    } catch (e) {
      lastErr = e;
      continue;
    }
    if (res.ok && data) {
      const parsed = parsePoll(data);
      const errShape =
        data.error || (data.code && data.code !== "success" && !parsed.recognised);
      if (parsed.recognised && !errShape) return { ...parsed, path };
      if (/not found|no such|不存在/i.test(JSON.stringify(data))) notFound++;
      lastErr = new Error(
        `relay poll unrecognised: HTTP ${res.status} ${JSON.stringify(data).slice(0, 300)}`
      );
      continue;
    }
    if (res.status === 404 || res.status === 410) notFound++;
    const err = new Error(
      `relay poll failed: HTTP ${res.status}${data ? " " + JSON.stringify(data).slice(0, 300) : ""}`
    );
    err.httpStatus = res.status;
    lastErr = err;
    // Auth/config errors will fail on every path; don't multiply calls.
    if (res.status === 401 || res.status === 403) break;
  }
  // Only report 404 (which eventually fails+refunds the job) when
  // every query endpoint agrees the task does not exist.
  if (notFound === paths.length) {
    const err = new Error("relay poll failed: task not found on any endpoint");
    err.httpStatus = 404;
    throw err;
  }
  throw lastErr || new Error("relay poll failed");
}
