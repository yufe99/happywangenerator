// GET /api/me — current signed-in user, credit balances (pack +
// subscription monthly), subscription state, and whether today's
// free 480p generation is still available.
import { currentUser, json } from "../_shared.js";
import { monthlyBalance, reconcileSubscription, totalBalance } from "../_packs.js";
import { freeDailyKey } from "./generate.js";

export async function onRequestGet({ request, env }) {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  if (reconcileSubscription(user)) {
    await env.KV.put(`user:${user.sub}`, JSON.stringify(user));
  }
  const sub = user.subscription || null;
  const freeUsed = await env.KV.get(freeDailyKey(user.sub));
  return json({
    user: { email: user.email, name: user.name, picture: user.picture },
    credits: totalBalance(user),
    pack_credits: user.credits || 0,
    monthly_credits: monthlyBalance(user),
    subscription: sub
      ? {
          plan: sub.plan,
          status: sub.status,
          monthly_credits: sub.monthly_credits,
          monthly_credits_remaining: monthlyBalance(user),
          current_period_start: sub.current_period_start,
          current_period_end: sub.current_period_end,
        }
      : null,
    free_daily_available: false,
    created_at: user.created_at,
  });
}
