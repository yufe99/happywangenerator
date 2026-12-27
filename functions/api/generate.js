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
import { relayConfigured, relayProvider, relaySubmit } from "../_relay.js";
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

async function handleGenerate(ctx) {
  const { request, env } = ctx;
  const diag = async (stage, extra = {}) => {
    try { await env.KV.put("diag:last-generate", JSON.stringify({ stage, at: new Date().toISOString(), ...extra })); } catch {}
  };
  const user = await currentUser(request, env);
  if (!user) return json({ error: "not_signed_in" }, 401);
  await diag("start", { sub: user.sub });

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
  if (mode === "edit" && model.provider === "magi") {
    return json({ error: "edit_not_supported", message: "MAGI-2 editing is not available yet; use HappyWan for edits." }, 400);
  }
  const ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
  const aspect = ASPECTS.includes(body.aspect) ? body.aspect : "16:9";
  let sourceUrl = null;
  if (mode === "edit") {
    sourceUrl = String(body.source_url || "").trim();
    let ok = false;
    try { ok = new URL(sourceUrl).protocol === "https:"; } catch {}
    if (!ok) return json({ error: "bad_source_url", message: "Paste an https link to the source video." }, 400);
  }

  // Per-model channel check, before any charge: MAGI-2 needs its own
  // fdai token (the relay has no magi channel), so without it refuse
  // here instead of charging, failing upstream, and refunding.
  if (!relayConfigured(env, model.provider)) {
    return json(
      {
        error: "generation_not_configured",
        message: "This model's generation channel is being connected — please try again shortly.",
      },
      503
    );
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
  // Async submit: record the job first and return immediately, then
  // submit to the relay in waitUntil. The synchronous chain
  // (Prompt Sift + relay submit) could run long enough for the
  // connection to be cut with a non-JSON error page, which the
  // frontend could only show as "Network error" with no job recorded.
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
    relay_id: null,
    provider: relayProvider(env, model.provider).name,
    scan_request_id: scanRequestId,
    status: "submitting",
    result_url: null,
    refunded: false,
    created_at: new Date().toISOString(),
  };
  await env.KV.put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 30 * 24 * 3600 });
  try {
    const idxKey = `jobs:${user.sub}`;
    const idx = JSON.parse((await env.KV.get(idxKey)) || "[]");
    idx.unshift(jobId);
    await env.KV.put(idxKey, JSON.stringify(idx.slice(0, 50)));
  } catch {}

  // Aspect must ride in metadata.parameters.ratio (New API video
  // plugin convention; native DashScope uses parameters.ratio) —
  // top-level ratio/aspect_ratio alone get stripped by the relay
  // plugin and upstream reports missing_ratio on the ordinary group.
  // Never send size:"16:9": size is a resolution enum in the
  // plugin usageSchema and triggers plugin_usage_invalid.
  const payload = mode === "edit"
    ? {
        model: duration < 4 ? model.relayModelShort : model.relayModel,
        prompt,
        duration: -1,
        reference_task_type: "edit",
        ratio: "adaptive",
        aspect_ratio: "adaptive",
        parameters: { ratio: "adaptive", duration: -1, reference_task_type: "edit" },
        metadata: { parameters: { ratio: "adaptive" } },
        reference_video_urls: [sourceUrl],
        input_references: [{ type: "video", url: sourceUrl }],
        media: [{ type: "reference_video", url: sourceUrl }],
      }
    : {
        model: duration < 4 ? model.relayModelShort : model.relayModel,
        prompt,
        duration,
        ratio: aspect,
        aspect_ratio: aspect,
        parameters: { ratio: aspect, duration },
        metadata: { parameters: { ratio: aspect } },
      };
  const submit = (async () => {
    try {
      const relayId = await relaySubmit(env, payload, model.provider);
      job.relay_id = relayId;
      job.status = "queued";
      await env.KV.put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 30 * 24 * 3600 });
      await diag("relay_ok", { jobId, relayId });
    } catch (e) {
      const detail = String((e && e.message) || e).slice(0, 2000);
      job.status = "failed";
      job.error = detail;
      try {
        const rawUser = await env.KV.get(`user:${user.sub}`);
        if (rawUser) {
          const u = JSON.parse(rawUser);
          refundCredits(u, split);
          await env.KV.put(`user:${user.sub}`, JSON.stringify(u));
          job.refunded = true;
        }
      } catch {}
      await env.KV.put(`job:${jobId}`, JSON.stringify(job), { expirationTtl: 30 * 24 * 3600 });
      await diag("relay_failed", { jobId, detail });
    }
  })();
  if (ctx.waitUntil) ctx.waitUntil(submit); else await submit;

  return json({
    job_id: jobId,
    mode,
    cost,
    free,
    balance: totalBalance(user),
    status: job.status,
  });
}
