import { runToxicologyTriage } from "../../src/server/toxicologyEngine.js";

const TRIAGE_LIMIT = 30;
const TRIAGE_WINDOW_MS = 10 * 60 * 1000;
const ipHits = new Map();

function getClientIp(req) {
  const trusted = req.headers?.["x-real-ip"] || req.headers?.["x-vercel-forwarded-for"];
  if (typeof trusted === "string" && trusted.trim()) {
    const parts = trusted.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  const xff = req.headers?.["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(ip) {
  const now = Date.now();
  if (ipHits.size > 1000) {
    for (const [k, v] of ipHits.entries()) {
      if (now >= v.resetAt) ipHits.delete(k);
    }
  }
  let entry = ipHits.get(ip);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 0, resetAt: now + TRIAGE_WINDOW_MS };
    ipHits.set(ip, entry);
  }
  if (entry.count >= TRIAGE_LIMIT) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  entry.count += 1;
  return { allowed: true, retryAfter: 0 };
}

/**
 * GET /api/toxicology/triage?token=0x...
 * Free ($0.00) discovery funnel endpoint for autonomous AI agents on Base.
 */
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS,HEAD");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=60");

  if (req.method === "OPTIONS" || req.method === "HEAD") {
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed. Use GET." });
  }

  const rl = checkRateLimit(getClientIp(req));
  if (!rl.allowed) {
    res.setHeader("Retry-After", String(rl.retryAfter));
    return res.status(429).json({
      error: "Free triage rate limit reached. Use the dedicated x402 endpoint /api/toxicology/biopsy ($0.02 USDC).",
      upgrade: "https://www.hexpunk.xyz/api/toxicology/biopsy",
    });
  }

  const token = req.query?.token || req.query?.address || "0xb20000000000000000000024A9Cd928Ff6277db8";

  try {
    const result = await runToxicologyTriage(String(token));
    if (!result.valid) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    return res.status(200).json(result);
  } catch (err) {
    console.error("[toxicology/triage]", err);
    return res.status(500).json({ error: "Failed to run token triage on Base Mainnet." });
  }
}
