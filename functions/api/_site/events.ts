// POST /api/_site/events — Shipsite measurement kit event ingest.
//
// The kit (lib/shipsite-events.ts) POSTs one event as
// {name, path, props, sid} (sid empty in aggregate mode) on preview
// and production. The Worker validates the payload, generates the row
// id ("evt_" + 16 lowercase hex) and its own occurred_at, and stores
// the row in the D1 database the Worker binds (shipsite_events, see
// migrations/0001_create_shipsite_events.sql).
//
// Only onRequestPost is exported: another method is not a valid event
// submission (the Pages router answers 405). The four Worker-owned
// funnel names are refused with a 400 and stored nothing — a payment
// the page reported is no payment.
import { json } from "../../_shared.js";
import { recordSiteEvent, validateSiteEvent } from "../../_site-events.js";

export async function onRequestPost({ request, env }) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const parsed = validateSiteEvent(body);
  if (parsed.error) return json({ error: parsed.error }, 400);

  const result = await recordSiteEvent(env, parsed.value);
  if (!result.ok) {
    return json({ error: result.error, detail: result.detail }, result.status);
  }
  return json({ ok: true, id: result.id }, 200);
}
