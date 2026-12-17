// POST /api/_site/events — browser measurement intake for shipsite_events.
import { json } from "../../_shared.js";

const EVENT_NAME = /^[a-z][a-z0-9_]{1,39}$/;
const SERVER_ONLY = new Set([
  "purchase",
  "refund",
  "checkout_started",
  "checkout_completed",
  "checkout_error",
  "paid_task",
  "first_paid_use",
]);
const CAMPAIGN_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content"];
const SHORT_VALUE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const MAX_BODY_BYTES = 16 * 1024;

function id() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return "evt_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanPath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "/";
  const path = value.split(/[?#]/, 1)[0];
  return path.length <= 512 ? path : "/";
}

function cleanSid(value) {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value) ? value : "";
}

function cleanProps(input, probe) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const props = {};
  if (source.probe === 1 || source.probe === true) props.probe = 1;
  if (probe) props.probe = 1;

  for (const key of CAMPAIGN_KEYS) {
    const value = source[key];
    if (typeof value === "string" && SHORT_VALUE.test(value)) props[key] = value;
  }

  if (source.entrance === true) props.entrance = true;
  if (typeof source.referrer === "string" && SHORT_VALUE.test(source.referrer)) props.referrer = source.referrer;
  if (source.returning === true) props.returning = true;
  if (typeof source.retry === "boolean") props.retry = source.retry;
  if (typeof source.reason === "string" && SHORT_VALUE.test(source.reason)) props.reason = source.reason;
  if (typeof source.moment === "string" && SHORT_VALUE.test(source.moment)) props.moment = source.moment;
  if (typeof source.offer_id === "string" && SHORT_VALUE.test(source.offer_id)) props.offer_id = source.offer_id;
  if (typeof source.variant === "string" && SHORT_VALUE.test(source.variant)) props.variant = source.variant;
  if (typeof source.next === "string" && /^(play|download|adjust|retry|another|leave)$/.test(source.next)) props.next = source.next;
  if (typeof source.outcome === "string" && /^(ok|error|stopped)$/.test(source.outcome)) props.outcome = source.outcome;
  if (typeof source.lane === "string" && /^(device|cloud)$/.test(source.lane)) props.lane = source.lane;
  if (typeof source.fmt === "string" && /^[a-z0-9+]{1,32}$/.test(source.fmt)) props.fmt = source.fmt;
  if (typeof source.kbps === "number" && Number.isFinite(source.kbps) && source.kbps >= 0 && source.kbps <= 100000) props.kbps = source.kbps;
  if (typeof source.ms === "number" && Number.isFinite(source.ms) && source.ms >= 0 && source.ms <= 86400000) props.ms = source.ms;
  if (typeof source.dur_s === "number" && Number.isFinite(source.dur_s) && source.dur_s >= 0 && source.dur_s <= 86400) props.dur_s = source.dur_s;
  if (typeof source.use === "string" && SHORT_VALUE.test(source.use)) props.use = source.use;

  return props;
}

export async function onRequestPost({ request, env }) {
  const probe = request.headers.get("x-shipsite-probe") === "1" || request.headers.get("x-shipsite-qa-visit") !== null;
  let body;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: "payload_too_large" }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.name !== "string" || !EVENT_NAME.test(body.name)) {
    return json({ error: "invalid_event" }, 400);
  }
  if (SERVER_ONLY.has(body.name)) return json({ error: "server_only_event" }, 400);

  const db = env && env.DB;
  if (!db || typeof db.prepare !== "function") return json({ error: "storage_unavailable" }, 503);

  const props = cleanProps(body.props, probe);
  const row = {
    id: id(),
    name: body.name,
    path: cleanPath(body.path),
    props: JSON.stringify(props),
    occurred_at: new Date().toISOString(),
    sid: cleanSid(body.sid),
  };

  try {
    await db.prepare("INSERT INTO shipsite_events (id, name, path, props, occurred_at, sid) VALUES (?, ?, ?, ?, ?, ?)").bind(row.id, row.name, row.path, row.props, row.occurred_at, row.sid).run();
  } catch {
    return json({ error: "storage_unavailable" }, 503);
  }

  return json({ ok: true }, 202);
}

 export async function onRequest() {
  return json({ error: "method_not_allowed" }, 405);
}
