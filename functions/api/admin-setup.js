// GET /api/admin-setup — Waffo store setup, owner-only.
// Creates any missing credit-pack products for the current catalog
// (see _packs.js) in the HappyWan store, publishes them, and registers
// the order.completed webhook. Idempotent and mode-aware:
//
//   WAFFO_TEST_MODE unset/true  → test setup record  (waffo:setup:test)
//   WAFFO_TEST_MODE=false       → live setup record  (waffo:setup:live)
//
// Going live (after Waffo approval): set the production private key
// as WAFFO_PRIVATE_KEY, set WAFFO_TEST_MODE=false, then visit this
// endpoint signed in as the owner once — it creates the live pack
// products and the live (testMode:false) webhook, without touching
// the test setup. Test-mode checkout stays testable by flipping
// WAFFO_TEST_MODE back (with the test key).
//
// Subscription products are auto-created too, via
// /v1/actions/subscription-product/create-product (billingPeriod
// "monthly") + publish-product, per the Waffo pancake SDK. Until this
// endpoint has run for the current catalog IDs, checkout for them
// honestly returns 503 store_not_ready.
import { currentUser, json } from "../_shared.js";
import {
  waffoConfigured, waffoPost, unwrapActionData,
  waffoTestMode, waffoSetupKey, readWaffoSetup,
} from "../_waffo.js";
import { PACKS, SUBSCRIPTIONS, WAFFO_STORE_ID } from "../_packs.js";

const OWNER_EMAIL = "yufe99@gmail.com";
const WEBHOOK_URL = "https://happywangenerator.online/api/waffo-webhook";

export async function onRequestGet(ctx) {
  try {
    return await run(ctx);
  } catch (e) {
    return json({ ok: false, error: "exception", detail: String((e && e.message) || e).slice(0, 300) }, 500);
  }
}

async function run({ request, env }) {
  const token = new URL(request.url).searchParams.get("token");
  const tokenOk = Boolean(env.SETUP_TOKEN) && token === env.SETUP_TOKEN;
  if (!tokenOk) {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "not_signed_in" }, 401);
    if (user.email !== OWNER_EMAIL) return json({ error: "forbidden" }, 403);
  }
  if (!waffoConfigured(env)) return json({ error: "waffo_not_configured" }, 503);

  const testMode = waffoTestMode(env);
  const setupKey = waffoSetupKey(env);
  const existing = (await readWaffoSetup(env)) || {};
  const products = { ...(existing.products || {}) };

  // ?action=success-url — point every product's post-payment redirect
  // at the account page (buyer sees the credited balance).
  if (new URL(request.url).searchParams.get("action") === "success-url") {
    const results = {};
    for (const [packId, productId] of Object.entries(products)) {
      if (packId.includes("_publish_warning")) continue;
      const kind = SUBSCRIPTIONS[packId] ? "subscription-product" : "onetime-product";
      const r = await waffoPost(env, `/v1/actions/${kind}/update-product`, {
        id: productId,
        successUrl: "https://happywangenerator.online/account/",
      });
      results[packId] = { http_status: r.status, response: r.data };
    }
    return json({ ok: true, test_mode: testMode, results });
  }

  // Create any pack products missing from this mode's setup record.
  // (New catalog IDs after a price change simply appear here as
  // missing; old-price products are left in Waffo but never mapped.)
  const createdNow = [];
  for (const [packId, pack] of Object.entries(PACKS)) {
    if (products[packId]) continue;
    const created = await waffoPost(env, "/v1/actions/onetime-product/create-product", {
      storeId: WAFFO_STORE_ID,
      name: `HappyWan Credits — ${pack.name} (${pack.credits} credits)`,
      prices: { USD: { amount: pack.amount, taxCategory: "digital_goods" } },
      successUrl: "https://happywangenerator.online/account/",
    });
    const d = unwrapActionData(created.data);
    const product = (d && (d.product || d)) || {};
    if (created.status >= 300 || !product.id) {
      return json({ ok: false, step: `create_product_${packId}`, http_status: created.status, response: created.data }, 502);
    }
    // Products come back status "active" already; publish is a formality.
    const published = await waffoPost(env, "/v1/actions/onetime-product/publish-product", {
      id: product.id,
    });
    if (published.status >= 300) {
      products[packId + "_publish_warning"] = published.status;
    }
    products[packId] = product.id;
    createdNow.push(packId);
  }

  // Create any subscription products missing from the setup record.
  for (const [planId, plan] of Object.entries(SUBSCRIPTIONS)) {
    if (products[planId]) continue;
    const created = await waffoPost(env, "/v1/actions/subscription-product/create-product", {
      storeId: WAFFO_STORE_ID,
      name: `HappyWan ${plan.name} — ${plan.monthlyCredits} credits/month` +
        (plan.bonusCredits ? ` + ${plan.bonusCredits} first-month bonus` : ""),
      billingPeriod: "monthly",
      prices: { USD: { amount: plan.amount, taxCategory: "digital_goods" } },
      successUrl: "https://happywangenerator.online/account/",
    });
    const d = unwrapActionData(created.data);
    const product = (d && (d.product || d)) || {};
    if (created.status >= 300 || !product.id) {
      return json({ ok: false, step: `create_subscription_${planId}`, http_status: created.status, response: created.data }, 502);
    }
    const published = await waffoPost(env, "/v1/actions/subscription-product/publish-product", {
      id: product.id,
    });
    if (published.status >= 300) {
      products[planId + "_publish_warning"] = published.status;
    }
    products[planId] = product.id;
    createdNow.push(planId);
  }

  // Register the webhook for this mode once per URL (domain migration
  // changes WEBHOOK_URL, which must re-register against the new host).
  let webhookRegistered = Boolean(
    existing.webhook_registered && existing.test_mode === testMode &&
    existing.webhook_url === WEBHOOK_URL
  );
  if (!webhookRegistered) {
    const hook = await waffoPost(env, "/v1/actions/store/add-webhook", {
      storeId: WAFFO_STORE_ID,
      channel: "http",
      url: WEBHOOK_URL,
      events: ["order.completed"],
      testMode,
    });
    if (hook.status >= 300) {
      return json({ ok: false, step: "add_webhook", http_status: hook.status, response: hook.data }, 502);
    }
    webhookRegistered = true;
  }

  const setup = {
    products,
    webhook_url: WEBHOOK_URL,
    webhook_registered: webhookRegistered,
    test_mode: testMode,
    subscriptions_pending: Object.keys(SUBSCRIPTIONS).filter((id) => !products[id]),
    at: new Date().toISOString(),
  };
  await env.KV.put(setupKey, JSON.stringify(setup));
  return json({ ok: true, test_mode: testMode, created_now: createdNow, setup });
}
