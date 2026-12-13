// POST /api/waffo-webhook — Waffo order.completed webhook.
// Verifies the RSA signature, then credits the buyer's balance exactly
// once (idempotent on the order record).
import { verifyWebhookSignature } from "../_waffo.js";
import { grantSubscription } from "../_packs.js";

function findExternalId(evt) {
  if (!evt || typeof evt !== "object") return null;
  const d = evt.data && typeof evt.data === "object" ? evt.data : evt;
  return (
    d.orderMerchantExternalId ||
    (d.order && (d.order.merchantExternalId || d.order.orderMerchantExternalId)) ||
    d.merchantExternalId ||
    evt.orderMerchantExternalId ||
    null
  );
}

export async function onRequestPost({ request, env }) {
  const raw = await request.text();
  const ok = await verifyWebhookSignature(raw, request.headers.get("X-Waffo-Signature"));
  if (!ok) return new Response("invalid signature", { status: 401 });

  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  // Waffo's payload carries the type in `eventType` (and in the
  // X-Waffo-Event header) — NOT in `type`/`event`. (Bug fixed 2026-12-09:
  // checking the wrong field silently ignored a real paid order.)
  const type =
    evt.eventType || request.headers.get("X-Waffo-Event") || evt.type || evt.event || "";
  const orderId = findExternalId(evt);
  const log = {
    at: new Date().toISOString(),
    type,
    external_id: orderId,
    waffo_order_id: (evt.data && evt.data.orderId) || null,
    payment_status: (evt.data && evt.data.paymentStatus) || null,
    amount: (evt.data && evt.data.chargedAmount) || null,
    mode: evt.mode || null,
    result: "",
  };
  const done = async (result, extra) => {
    log.result = result;
    try {
      await env.KV.put("webhook:last", JSON.stringify(log), { expirationTtl: 30 * 24 * 3600 });
    } catch {}
    return Response.json({ received: true, ...(extra || {}) });
  };
  if (type !== "order.completed") {
    return done("ignored_type", { ignored: type });
  }

  if (!orderId) return done("no_external_id", { warning: "no_external_id" });
  const rawOrder = await env.KV.get(`order:${orderId}`);
  if (!rawOrder) return done("order_not_found", { warning: "order_not_found" });
  const order = JSON.parse(rawOrder);
  if (order.status === "credited") return done("already_credited", { already: true });

  const rawUser = await env.KV.get(`user:${order.sub}`);
  if (!rawUser) return done("user_not_found", { warning: "user_not_found" });
  const u = JSON.parse(rawUser);
  if (order.kind === "subscription" && order.plan) {
    // Each completed subscription order grants one monthly period;
    // monthly credits reset to the plan allowance (no rollover).
    grantSubscription(u, order.plan);
  } else {
    u.credits = (u.credits || 0) + order.credits;
  }
  await env.KV.put(`user:${order.sub}`, JSON.stringify(u));

  order.status = "credited";
  order.credited_at = new Date().toISOString();
  await env.KV.put(`order:${orderId}`, JSON.stringify(order), { expirationTtl: 90 * 24 * 3600 });
  return done("credited", { credited: order.credits });
}
