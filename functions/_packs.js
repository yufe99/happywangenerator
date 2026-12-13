// Product catalog + credit-bucket logic for HappyWan Generator.
//
// Pricing (2026-12-13): generation costs 8/15/30 credits per second
// (480p/720p/1080p, see _models.js). 1 credit has a nominal value of
// $0.01; packs and subscriptions sell credits below that nominal value,
// larger bundles cheaper per credit.
//
// Two credit buckets on the user record:
//   user.credits                     — pack credits, never expire.
//   user.subscription.monthly_credits_remaining
//                                    — subscription credits for the current
//                                      monthly period; unused credits are
//                                      cleared when the period ends
//                                      (no rollover).
// Spending drains the expiring monthly bucket first, then pack credits.
// Refunds return credits to the exact buckets they came from.
//
// Product IDs are versioned (pack1000, sub_creator2, ...) so stale Waffo
// products created for the old price list can never be charged by
// accident: checkout only works once products for these IDs exist in
// the Waffo setup record for the current mode (test/live).

export const WAFFO_STORE_ID = "STO_6NYSZ90ef2aGZ0z1TCHGW7"; // "HappyWan AI Video Generator"

export const PACKS = {
  pack1000: { name: "Starter Pack", credits: 1000, amount: "11.90" },
  pack2500: { name: "Standard Pack", credits: 2500, amount: "27.90" },
  pack5000v2: { name: "Studio Pack", credits: 5000, amount: "49.90" },
};

export const SUBSCRIPTIONS = {
  sub_creator2: { name: "Creator", plan: "creator", monthlyCredits: 2000, bonusCredits: 200, amount: "19.90" },
  sub_pro2: { name: "Pro", plan: "pro", monthlyCredits: 6000, bonusCredits: 500, amount: "49.90" },
};

// --- subscription lifecycle -------------------------------------------------

// Lazily expire monthly credits whose period has ended. Returns true if
// the user record changed (caller should persist it).
export function reconcileSubscription(user, now = Date.now()) {
  const sub = user && user.subscription;
  if (!sub) return false;
  if (sub.status === "active" && sub.current_period_end && now >= Date.parse(sub.current_period_end)) {
    sub.status = "expired";
    sub.monthly_credits_remaining = 0; // monthly credits clear, no rollover
    return true;
  }
  return false;
}

export function monthlyBalance(user, now = Date.now()) {
  const sub = user && user.subscription;
  if (!sub || sub.status !== "active") return 0;
  if (sub.current_period_end && now >= Date.parse(sub.current_period_end)) return 0;
  return Math.max(0, sub.monthly_credits_remaining || 0);
}

export function totalBalance(user, now = Date.now()) {
  return Math.max(0, (user && user.credits) || 0) + monthlyBalance(user, now);
}

// Grant (or renew) a subscription period: monthly credits are reset to
// the plan allowance for the new period — leftovers from the previous
// period do not roll over. The FIRST subscription a user ever takes
// also adds the plan's bonusCredits to the never-expiring pack bucket
// (first-month bonus); user.first_subscription_bonus_claimed makes
// renewals and re-subscribes ineligible.
export function grantSubscription(user, productId, periodStart = new Date()) {
  const plan = SUBSCRIPTIONS[productId];
  if (!plan) throw new Error(`unknown subscription product: ${productId}`);
  if (!user.first_subscription_bonus_claimed && plan.bonusCredits) {
    user.credits = (user.credits || 0) + plan.bonusCredits;
    user.first_subscription_bonus_claimed = true;
    user.first_subscription_bonus = {
      plan: plan.plan, credits: plan.bonusCredits,
      at: new Date(periodStart).toISOString(),
    };
  }
  const start = new Date(periodStart);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  user.subscription = {
    plan: plan.plan,
    product_id: productId,
    status: "active",
    monthly_credits: plan.monthlyCredits,
    monthly_credits_remaining: plan.monthlyCredits,
    current_period_start: start.toISOString(),
    current_period_end: end.toISOString(),
    updated_at: new Date().toISOString(),
  };
  return user.subscription;
}

// --- spending ---------------------------------------------------------------

// Deduct `cost` credits, monthly bucket first. Caller must have checked
// totalBalance(user) >= cost. Returns the bucket split for refunds.
export function spendCredits(user, cost, now = Date.now()) {
  reconcileSubscription(user, now);
  const fromMonthly = Math.min(monthlyBalance(user, now), cost);
  const fromPack = cost - fromMonthly;
  if (fromMonthly > 0) user.subscription.monthly_credits_remaining -= fromMonthly;
  if (fromPack > 0) user.credits = (user.credits || 0) - fromPack;
  return { fromMonthly, fromPack };
}

// Return credits to the buckets they were spent from. Monthly credits
// are only restored while that subscription period is still active;
// if the period has already ended they stay cleared (as they would
// have been anyway).
export function refundCredits(user, split = {}, now = Date.now()) {
  const fromMonthly = split.fromMonthly || 0;
  const fromPack = split.fromPack || 0;
  reconcileSubscription(user, now);
  if (fromPack > 0) user.credits = (user.credits || 0) + fromPack;
  if (fromMonthly > 0 && user.subscription && user.subscription.status === "active") {
    user.subscription.monthly_credits_remaining =
      (user.subscription.monthly_credits_remaining || 0) + fromMonthly;
  }
}
