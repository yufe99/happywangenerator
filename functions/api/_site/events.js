// POST /api/_site/events — accept the measurement kit's events.
// Storage is an explicit platform prerequisite: when D1 is not bound,
// the route answers 503 instead of silently dropping events.
import { json } from "../_shared.js";

const SERVER_ONLY = new Set(["purchase", "refund", "checkout_started", "checkout_completed"]);
const NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
const SID_RE = /^[a-z0-9]{16}$/;
const PROP_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const PROP_VALUE_MAX = 200;

function randomEventId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeProps(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!PROP_KEY_RE.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === "boolean") {
      out[key] = value;
    } else if (typeof value === "string" && value.length <= PROP_VALUE_MAX) {
      out[key] = value.slice(0, PROP_VALUE_MAX);
    }
  }
  return out;
}

function allowedSid(sid, env) {
  // Aggregate mode (the default) keeps no visit identifier. Session mode
  // may keep the kit's 16-character hex visit id; the kit only sends it
  // after the visitor consents.
  if (!env || env.SITE_MEASUREMENT_MODE !== "session") return "";
  if (typeof sid !== "string" || !SID_RE.test(sid)) return "";
  return sid;
}

export async function onRequestPost({ request, env }) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "invalid_body" }, 400);
  }

  const { name, path, props, sid } = body;
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    return json({ error: "invalid_name" }, 400);
  }
  if (SERVER_ONLY.has(name)) {
    return json({ error: "server_only_event" }, 400);
  }
  if (typeof path !== "string" || path.length === 0 || path.length > 512) {
    return json({ error: "invalid_path" }, 400);
  }

  const cleanProps = sanitizeProps(props);
  const cleanSid = allowedSid(sid, env);
  const id = "evt_" + randomEventId();
  const occurredAt = new Date().toISOString();

  if (!env || !env.DB) {
    return json({ error: "storage_unavailable" }, 503);
  }

  try {
    await env.DB
      .prepare(
        "INSERT INTO shipsite_events (id, name, path, props, occurred_at, sid) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .bind(id, name, path, JSON.stringify(cleanProps), occurredAt, cleanSid)
      .run();
  } catch {
    return json({ error: "storage_error" }, 503);
  }

  return json({ ok: true, id }, 200);
}
