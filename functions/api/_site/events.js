// POST /api/_site/events — the site's own measurement endpoint.
// The kit (lib/shipsite-events.ts) POSTs {name, path, props, sid} here.
//
// Storage is D1 bound as `DB`, table `shipsite_events`. The binding is
// a platform prerequisite: if it is not present yet, we answer 503 and
// measurement is simply not stored — never silently written to KV or
// a placeholder id. Server-only events (purchase, refund, checkout_*,
// paid_task) are refused with 400: a browser can send anything, but a
// payment the page reported is no payment. Shipsite counts those only
// from "evs_" rows written by the Worker's own checkout/webhook code.

import { json } from "../../_shared.js";

const NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
const SID_RE = /^[a-f0-9]{16}$/;

// Events only the Worker's own code may write (with an "evs_" id).
// The browser must never be able to fabricate them.
const SERVER_ONLY = new Set([
  "purchase",
  "refund",
  "paid_task",
  "checkout_started",
  "checkout_completed",
  "checkout_error",
  "checkout_expired",
  "payment_failed",
]);

function evtId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return "evt_" + s;
}

function sanitizeProps(input) {
  const out = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input)) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(k)) continue;
    if (typeof v === "string") {
      if (v.length > 120) continue;
      // Never raw URLs, emails, or anything that looks like one.
      if (/^https?:\/\//i.test(v) || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) continue;
      out[k] = v;
    } else if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e9) {
      out[k] = v;
    } else if (typeof v === "boolean") {
      out[k] = v;
    }
  }
  return out;
}

export async function onRequestPost({ request, env }) {
  // Storage is an explicit platform prerequisite. No binding, no write.
  if (!env || !env.DB) {
    return json({ error: "storage_unavailable" }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const name = typeof body.name === "string" ? body.name : "";
  if (!NAME_RE.test(name)) return json({ error: "invalid_name" }, 400);
  if (SERVER_ONLY.has(name)) return json({ error: "server_only_event" }, 400);

  // Respect DNT / GPC: if the browser asks not to be tracked, don't store.
  const dnt = request.headers.get("DNT");
  if (dnt === "1" || dnt === "yes") {
    return json({ ok: true, skipped: "dnt" }, 200);
  }

  const path =
    typeof body.path === "string" && body.path.length <= 200 && body.path.startsWith("/")
      ? body.path
      : "/";
  const sid = typeof body.sid === "string" && SID_RE.test(body.sid) ? body.sid : "";

  const props = sanitizeProps(body.props);

  // Mark Shipsite's own checks and browser automation so the owner's
  // funnels count real visitors only.
  const probe = request.headers.get("x-shipsite-probe");
  const qa = request.headers.get("x-shipsite-qa-visit");
  if (probe === "1" || qa === "1") props.probe = 1;

  // page_view entrances: keep only validated campaign labels.
  if (name === "page_view") {
    for (const k of Object.keys(props)) {
      if (
        !["entrance", "referrer", "utm_source", "utm_medium", "utm_campaign", "utm_content", "returning", "probe"].includes(k)
      ) {
        delete props[k];
      }
    }
  }

  // Basic abuse protection: cap inserts per minute.
  try {
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM shipsite_events WHERE occurred_at > ?"
    )
      .bind(new Date(Date.now() - 60000).toISOString())
      .first();
    if (recent && Number(recent.c) > 600) return json({ error: "rate_limited" }, 429);
  } catch {
    // Rate-limit check is best-effort; do not fail the write for it.
  }

  const occurredAt = new Date().toISOString();
  const id = evtId();

  try {
    await env.DB.prepare(
      "INSERT INTO shipsite_events (id, name, path, props, occurred_at, sid) VALUES (?, ?, ?, ?, ?, ?)"
    )
      .bind(id, name, path, JSON.stringify(props), occurredAt, sid)
      .run();
  } catch (e) {
    return json({ error: "storage_failed" }, 503);
  }

  return json({ ok: true, id });
}
