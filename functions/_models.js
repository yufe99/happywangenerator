// Model registry for HappyWan Generator.
// Generation prices (2026-12-13): 8/15/30 credits per second for
// 480p/720p/1080p. 1 credit has a nominal value of $0.01, so the
// headline rates are $0.08/$0.15/$0.30 per second; credit packs and
// subscriptions (see _packs.js) sell credits below nominal value.
// `relayModel` is the model ID on Alexander's own relay (中转站);
// adjust there when the relay's IDs differ.
// No free generations: every generation is charged in full.

export const MODELS = {
  "happywan-480p": {
    label: "HappyWan 480p",
    relayModel: "happywan-480p", relayModelShort: "happywan-480p-short",
    pricePerSecond: 8, // credits
    minDuration: 2,
    maxDuration: 45,
  },
  "happywan-720p": {
    label: "HappyWan 720p",
    relayModel: "happywan-720p", relayModelShort: "happywan-720p-short",
    pricePerSecond: 15,
    minDuration: 2,
    maxDuration: 45,
  },
  "happywan-1080p": {
    label: "HappyWan 1080p",
    relayModel: "happywan-1080p", relayModelShort: "happywan-1080p-short",
    pricePerSecond: 30,
    minDuration: 2,
    maxDuration: 45,
  },
  // MAGI-2 (Sand.ai) via fdai magi2-s-1080p. Pricing benchmarked
  // 2026-12-23 against MAGI-2 shell sites (magi2app, magi-2ai.io,
  // magi2video, magi2gen, magi2ai.io, magi-2ai.art): packs average
  // ~$0.39/s, subscriptions ~$0.20-0.25/s at 1080p. 30 credits/s
  // puts us at ~$0.30-0.36/s on packs, ~$0.25-0.30/s on plans.
  // Duration 4-12s = fdai magi-普通2 group; widen to 30 only when
  // the token group (官可) is confirmed to allow it.
  "magi-2-1080p": {
    label: "MAGI-2 1080p",
    relayModel: "magi2-s-1080p", relayModelShort: "magi2-s-1080p",
    pricePerSecond: 30,
    minDuration: 4,
    maxDuration: 12,
    provider: "magi",
  },
};

export function publicModels() {
  return Object.entries(MODELS).map(([id, m]) => ({
    id,
    label: m.label,
    pricePerSecond: m.pricePerSecond,
    minDuration: m.minDuration,
    maxDuration: m.maxDuration,
  }));
}
