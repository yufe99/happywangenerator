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
