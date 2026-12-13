// Waffo Pancake API client (server-side only).
// Signing scheme (from the official @waffo/pancake-ts SDK):
//   canonical = "POST\n{path}\n{timestamp_seconds}\n{base64(sha256(body))}"
//   signature = base64( RSA-SHA256 sign(canonical) )
//   headers: X-Merchant-Id / X-Timestamp / X-Signature
// Base URL: https://api.waffo.ai
// Env: WAFFO_MERCHANT_ID, WAFFO_PRIVATE_KEY (PKCS#8, PEM-armored or raw base64).

const enc = new TextEncoder();

function b64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function b64ToBytes(str) {
  const bin = atob(str);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function keyBase64(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/-----BEGIN [^-]+-----/g, "").replace(/-----END [^-]+-----/g, "");
  return s.replace(/\s+/g, "");
}

// Test/live switch. The store runs on a TEST private key until
// Alexander replaces WAFFO_PRIVATE_KEY with the production key AND
// sets the plain env var WAFFO_TEST_MODE=false. Default is test mode
// (fail safe): a production key alone never silently goes live, and
// test-mode product IDs are never reused for live checkout (setup
// records are stored per mode, see waffoSetupKey).
export function waffoTestMode(env) {
  return String(env.WAFFO_TEST_MODE || "true").trim().toLowerCase() !== "false";
}

export function waffoSetupKey(env) {
  return waffoTestMode(env) ? "waffo:setup:test" : "waffo:setup:live";
}

// Read the Waffo setup record (product mapping + webhook) for the
// current mode. In test mode, fall back to the legacy single record
// written before the mode split.
export async function readWaffoSetup(env) {
  const raw = await env.KV.get(waffoSetupKey(env));
  if (raw) return JSON.parse(raw);
  if (waffoTestMode(env)) {
    const legacy = await env.KV.get("waffo:setup");
    if (legacy) return JSON.parse(legacy);
  }
  return null;
}

export function waffoConfigured(env) {
  const k = String(env.WAFFO_PRIVATE_KEY || "").trim();
  return Boolean(env.WAFFO_MERCHANT_ID && k && k !== "REPLACE_IN_DASHBOARD");
}

async function importKey(raw) {
  const der = b64ToBytes(keyBase64(raw));
  return crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

// Waffo platform public keys for webhook signature verification
// (built into the official SDK; test key first — this merchant runs a
// test key — then production).
const WEBHOOK_PUBLIC_KEYS = [
  `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxnmRY6yMMA3lVqmAU6ZG
b1sjL/+r/z6E+ZjkXaDAKiqOhk9rpazni0bNsGXwmftTPk9jy2wn+j6JHODD/WH/
SCnSfvKkLIjy4Hk7BuCgB174C0ydan7J+KgXLkOwgCAxxB68t2tezldwo74ZpXgn
F49opzMvQ9prEwIAWOE+kV9iK6gx/AckSMtHIHpUesoPDkldpmFHlB2qpf1vsFTZ
5kD6DmGl+2GIVK01aChy2lk8pLv0yUMu18v44sLkO5M44TkGPJD9qG09wrvVG2wp
OTVCn1n5pP8P+HRLcgzbUB3OlZVfdFurn6EZwtyL4ZD9kdkQ4EZE/9inKcp3c1h4
xwIDAQAB
-----END PUBLIC KEY-----`,
  `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz+xApdTIb4ua+DgZKQ54
iBsD82ybyhGCLRETONW4Jgbb3A8DUM1LqBk6r/CmTOCHqLalTQHNigvP3R5zkDNX
iRJz6gA4MJ/+8K0+mnEE2RISQzN+Qu65TNd6svb+INm/kMaftY4uIXr6y6kchtTJ
dwnQhcKdAL2v7h7IFnkVelQsKxDdb2PqX8xX/qwd01iXvMcpCCaXovUwZsxH2QN5
ZKBTseJivbhUeyJCco4fdUyxOMHe2ybCVhyvim2uxAl1nkvL5L8RCWMCAV55LLo0
9OhmLahz/DYNu13YLVP6dvIT09ZFBYU6Owj1NxdinTynlJCFS9VYwBgmftosSE1U
dwIDAQAB
-----END PUBLIC KEY-----`,
];

function spkiDer(pem) {
  return b64ToBytes(pem.replace(/-----BEGIN [^-]+-----/g, "").replace(/-----END [^-]+-----/g, "").replace(/\s+/g, ""));
}

// Verify an X-Waffo-Signature header ("t=<ms>,v1=<base64 sig>") over
// `${t}.${rawPayload}` with RSA-SHA256. Returns true if any key matches.
export async function verifyWebhookSignature(rawPayload, header) {
  if (!header) return false;
  let t = "", v1 = "";
  for (const pair of header.split(",")) {
    const i = pair.indexOf("=");
    if (i === -1) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") v1 = v;
  }
  if (!t || !v1) return false;
  const ts = Number(t);
  if (!Number.isNaN(ts) && Math.abs(Date.now() - ts) > 5 * 60 * 1000) return false;
  const input = enc.encode(`${t}.${rawPayload}`);
  let sig;
  try {
    sig = b64ToBytes(v1);
  } catch {
    return false;
  }
  for (const pem of WEBHOOK_PUBLIC_KEYS) {
    try {
      const key = await crypto.subtle.importKey(
        "spki", spkiDer(pem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
      );
      if (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, input)) return true;
    } catch {
      // try next key
    }
  }
  return false;
}

export function unwrapActionData(envelope) {
  if (!envelope || typeof envelope !== "object") return null;
  return envelope.data && typeof envelope.data === "object" ? envelope.data : envelope;
}

// Prompt Sift — Waffo's content-safety scan. Required by Waffo's AIGC
// compliance for generative-AI stores: every generation prompt must be
// scanned BEFORE generation; proceed only when action === "allow".
// The scan's requestId is stored on the job record for traceability.
// Returns { httpStatus, action, reasonCode, requestId }.
export async function scanPrompt(env, prompt) {
  const res = await waffoPost(env, "/v1/actions/verification/scan-prompt", {
    prompt,
    locale: "en",
    semantic: "enforce",
  });
  const d = unwrapActionData(res.data) || {};
  return {
    httpStatus: res.status,
    action: d.action,
    reasonCode: d.reasonCode,
    requestId: d.requestId,
  };
}

export async function waffoPost(env, path, bodyObj) {
  const bodyStr = JSON.stringify(bodyObj);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const bodyHash = b64(await crypto.subtle.digest("SHA-256", enc.encode(bodyStr)));
  const canonical = `POST\n${path}\n${timestamp}\n${bodyHash}`;
  const key = await importKey(env.WAFFO_PRIVATE_KEY);
  const signature = b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(canonical)));
  const res = await fetch(`https://api.waffo.ai${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Merchant-Id": env.WAFFO_MERCHANT_ID,
      "X-Timestamp": timestamp,
      "X-Signature": signature,
    },
    body: bodyStr,
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}
