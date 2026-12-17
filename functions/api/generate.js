// POST /api/generate — start a generation.
// Flow: signed-in check → relay configured? → Prompt Sift scan →
// price the job → credit check → deduct → submit to the relay →
// record the job in KV. If the relay is not configured yet, nothing
// is charged and the free daily slot is not consumed.
//
// Pricing (2026-12-13): 8/15/30 credits per second (480p/720p/1080p).
// No free generations (2026-12-13): upstream gives no free quota, so
// every generation is charged in full. Edit mode (mode:"edit") costs
// 2x per second because upstream bills input + output seconds.
// Signed-out visitors cannot generate (401) — the free slot is tied
// to an account, which is also the anti-abuse boundary.
//
// Credits are spent from the expiring subscription bucket first, then
// from never-expiring pack credits (see _packs.js).
//
// Moderation (2026-12-11): the text prompt is scanned with Waffo Prompt
// Sift BEFORE any deduction; only "allow" proceeds, fail closed.
// NOTE — known gaps: this endpoint only accepts text prompts, reference
// image/video/audio uploads are not built yet. When they are added, every
// uploaded file must be scanned BEFORE relay submit. The finished video
// itself is not re-scanned here; the model provider's own safety filter
// is the backstop until a post-generation check exists.
import { currentUser, json } from "../_shared.js";
import { MODELS } from "../_models.js";
import { reconcileSubscription, spendCredits, refundCredits, totalBalance } from "../_packs.js";
import { relayConfigured, relaySubmit } from "../_relay.js";
import { scanPrompt, waffoConfigured } from "../_waffo.js";

export const FREE_DAILY = { model: "happywan-480p", maxDuration: 5 };

function today() {
  return new Date().toISOString().slice(0, 10); // UTC YYYY-MM-DD
}
export function freeDailyKey(sub, day = today()) {
  return `freegen:${sub}:${day}`;
}

export async function onRequestPost(ctx) {
  try {
    return await handleGenerate(ctx);
  } catch (e) {
    return json(
      { error: "internal_error", detail: String((e && e.message) || e).slice(0, 200) },
      500
    );
  }
}

async function handleGenerate({ request, env }) {
  const diag = async (stage, extra = {}) => {
    try { await env.KV.put("diag:last-generate", JSON.stringify({ stage, at: new Date().toISOString(), ...extra })); } catch {}
  };
  await diag("start");
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }
  const model = MODELS[body.model];
  if (!model) return json({ error: "unknown_model" }, 400);
  const prompt = String(body.prompt || "").trim();
  if (!prompt) return json({ error: "prompt_required" }, 400);
  const duration = Math.round(Number(body.duration));
  if (!duration || duration < model.minDuration || duration > model.maxDuration) {
    return json({ error: "bad_duration", min: model.minDuration, max: model.maxDuration }, 400);
  }
  // Mode: "generate" (default) or "edit" (partial regeneration of an
  // existing video; upstream bills input + output seconds, so edit
  // jobs cost 2x the per-second rate for the source duration).
  const mode = body.mode === "edit" ? "edit" : "generate";
  const ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
  const aspect = ASPECTS.includes(body.aspect) ? body.aspect : "16:9";
  let sourceUrl = null;
  if (mode === "edit") {
    sourceUrl = String(body.source_url || "").trim();
    let ok = false;
    try { ok = new URL(sourceUrl).protocol === "https:"; } catch {}
    if (!ok) return json({ error: "bad_source_url", message: "Paste an https link to the source video." }, 400);
  }

  if (!relayConfigured(env)) {
    return json({ error: "generation_not_configured" }, 503);
  }

  await diag("before_scan");
  // Waffo AIGC compliance: scan the prompt before generation.
  // Fails closed — anything but a clean "allow" stops here, uncharged.
  // The scan is MANDATORY: if Waffo is not configured, generation is
  // refused outright instead of silently skipping review.
  // Repeat offenders: 3 blocked/reviewed prompts in 24h pauses generation
  // for this account (24h) — card networks probe sites with sensitive
  // prompts, and a single slip can be reported upstream.
  const blockKey = `blockcount:${user.sub}`;
  const blocks = parseInt((await env.KV.get(blockKey)) || "0", 10);
  if (blocks >= 3) {
    return json(
      { error: "generation_paused", message: "Generation is paused for this account after repeated blocked prompts. Please try again tomorrow." },
      429
    );
  }
  if (!waffoConfigured(env)) {
    return json(
      { error: "moderation_unavailable", message: "Content review is temporarily unavailable. Please try again in a little while." },
      503
    );
  }
  async function noteBlocked() {
    await env.KV.put(blockKey, String(blocks + 1), { expirationTtl: 24 * 3600 });
  }
  let scanRequestId = null;
  {
    let scan = null;
    try {
      scan = await scanPrompt(env, prompt);
    } catch {
      scan = null;
    }
    if (!scan || scan.httpStatus >= 300 || !scan.action) {
      return json(
        { error: "prompt_review", message: "Your prompt needs a closer look before it can run. Please try again in a little while." },
        422
      );
    }
    if (scan.action === "block") {
      await noteBlocked();
      return json(
        { error: "prompt_blocked", message: "This prompt doesn't meet our usage guidelines. Please rephrase it and try again." },
        422
      );
    }
    if (scan.action !== "allow") {
      await noteBlocked();
      return json(
        { error: "prompt_review", message: "Your prompt needs a closer look before it can run. Please try again in a little while." },
        422
      );
    }
    scanRequestId = scan.requestId || null;
    await diag("scan_allow", { scanRequestId });
  }

  // Price the job. The free daily slot covers exactly one 480p
  // generation of up to 5 seconds; anything else is full price.
  // No free generations (2026-12-13): upstream gives no free quota,
  // so every generation is charged in full.
  const day = today();
  const free = false;
  const cost = model.pricePerSecond * duration * (mode === "edit" ? 2 : 1);

  reconcileSubscription(user);
  const balance = totalBalance(user);
  if (balance < cost) {
    return json({ error: "insufficient_credits", needed: cost, balance }, 402);
  }

  // Deduct first so a failed submission can be refunded explicitly.
  const split = spendCredits(user, cost);
  await env.KV.put(`user:${user.sub}`, JSON.stringify(user));

  await diag("before_relay", { free, cost });
  let relayId;
  try {
    relayId = await relaySubmit(env, mode === "edit"
      ? {
          model: duration < 4 ? model.relayModelShort : model.relayModel,
          prompt,
          duration: -1,
          reference_task_type: "edit",
          ratio: aspect,
          aspect_ratio: aspect,
          size: aspect,
          reference_video_urls: [sourceUrl],
          input_references: [{ type: "video", url: sourceUrl }],
          media: [{ type: "reference_video", url: sourceUrl }],
        }
      : {
          model: duration < 4 ? model.relayModelShort : model.relayModel,
          prompt,
          duration,
          aspect_ratio: aspect,
          ratio: aspect,
          size: aspect,
        });
  } catch (e) {
    refundCredits(user, split); // refund; free slot not consumed
    await env.KV.put(`user:${user.sub}`, JSON.stringify(user));
    await diag("relay_failed", { detail: String((e && e.message) || e).slice(0, 300) });
    return json({ error: "relay_submit_failed", detail: String((e && e.message) || e).slice(0, 200) }, 502);
  }

  const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  const job = {
    id: jobId,
    sub: user.sub,
    model: body.model,
    prompt,
    duration,
    cost,
    cost_from_monthly: split.fromMonthly,
    cost_from_pack: split.fromPack,
    free,
    free_date: free ? day : null,
    mode,
    aspect: mode === "edit" ? "adaptive" : aspect,
    source_url: sourceUrl,
    relay_id: relayId,
    scan_request_id: scanRequestId,
    status: "queued",
    result_url: null,
    refunded: false,
    created_at: new Date().toISOString(),
  };
  await env.KV.put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 30 * 24 * 3600 });
  // Per-user history index so finished videos stay findable in Studio.
  try {
    const idxKey = `jobs:${user.sub}`;
    const idx = JSON.parse((await env.KV.get(idxKey)) || "[]");
    idx.unshift(jobId);
    await env.KV.put(idxKey, JSON.stringify(idx.slice(0, 50)));
  } catch {}

  return json({
    job_id: jobId,
    mode,
    cost,
    free,
    balance: totalBalance(user),
    status: job.status,
  });
}
