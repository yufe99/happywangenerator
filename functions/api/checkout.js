// POST /api/checkout {pack} or {plan} — create a Waffo checkout
// session for a credit pack or a subscription plan. The order is
// recorded in KV first; the Waffo webhook (order.completed, carrying
// our order id as orderMerchantExternalId) grants the credits /
// subscription period when payment completes.
//
// Checkout only opens when a Waffo product exists for the requested
// catalog ID in the setup record for the CURRENT mode (test/live).
// Until then this returns 503 store_not_ready and the pricing page
// says the store is being set up — no fake checkout. Old-price
// products from before 2026-12-13 use different IDs and are never
// charged.
import { currentUser, json } from "../_shared.js";
import { waffoConfigured, waffoPost, unwrapActionData, readWaffoSetup, waffoTestMode } from "../_waffo.js";
import { PACKS, SUBSCRIPTIONS } from "../_packs.js";

export async function onRequestPost({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  if (!waffoConfigured(env)) return json({ error: "waffo_not_configured" }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }
  const catalogId = body.pack || body.plan;
  const pack = PACKS[catalogId];
  const plan = SUBSCRIPTIONS[catalogId];
  if (!pack && !plan) return json({ error: "unknown_pack" }, 400);
  const item = pack || plan;

  const setup = await readWaffoSetup(env);
  const productId = setup && setup.products ? setup.products[catalogId] : null;
  if (!productId) return json({ error: "store_not_ready" }, 503);

  const orderId = `ord_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  const order = {
    id: orderId,
    sub: user.sub,
    email: user.email,
    kind: pack ? "pack" : "subscription",
    pack: pack ? catalogId : null,
    plan: plan ? catalogId : null,
    credits: pack ? pack.credits : plan.monthlyCredits,
    amount: item.amount,
    test_mode: waffoTestMode(env),
    status: "pending",
    created_at: new Date().toISOString(),
  };
  await env.KV.put(`order:${orderId}`, JSON.stringify(order), { expirationTtl: 30 * 24 * 3600 });

  const session = await waffoPost(env, "/v1/actions/checkout/create-session", {
    productId,
    currency: "USD",
    buyerEmail: user.email,
    orderMerchantExternalId: orderId,
  });
  const d = unwrapActionData(session.data);
  const checkoutUrl = d && (d.checkoutUrl || (d.session && d.session.checkoutUrl));
  if (session.status >= 300 || !checkoutUrl) {
    return json({ error: "checkout_failed", http_status: session.status, response: session.data }, 502);
  }
  order.waffo_session_id = d.sessionId || null;
  await env.KV.put(`order:${orderId}`, JSON.stringify(order), { expirationTtl: 30 * 24 * 3600 });
  return json({ checkout_url: checkoutUrl, order_id: orderId });
}
