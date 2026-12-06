import {
  verifyContractExists,
  runToxicologyBiopsy,
} from "../../src/server/toxicologyEngine.js";
import { withX402Gate } from "../../src/server/x402Config.js";

/**
 * GET / POST /api/toxicology/biopsy
 * Paid ($0.02 USDC on Base Mainnet via x402 v2) Pre-Swap Toxicology & Exit-Liquidity Biopsy.
 *
 * Security & Fairness Guarantees:
 *   - Validates contract address & Base bytecode BEFORE requesting x402 payment
 *     ("failed checks are free" — invalid inputs return HTTP 400 without charging).
 *   - 100% deterministic RPC inspection (zero LLM prompt injection surface).
 *   - Settles $0.02 USDC directly to cold treasury `0x9F0bc974937F37D61DDf909d4124E9631a6986EA`.
 */
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS,HEAD");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, Authorization"
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE"
  );

  if (req.method === "OPTIONS" || req.method === "HEAD") {
    return res.status(200).end();
  }

  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use GET or POST." });
  }

  const body = req.method === "POST" && req.body && typeof req.body === "object" ? req.body : {};
  const rawToken = req.query?.token ?? req.query?.address ?? body.token ?? body.address;
  const rawSizeUsd = req.query?.size_usd ?? req.query?.sizeUsd ?? body.size_usd ?? body.sizeUsd ?? 100;

  // If caller provided a token parameter, validate BEFORE x402 payment wall so invalid tokens are NEVER charged.
  // (If no token parameter was passed at all on an unpaid discovery probe, allow x402 402 schema discovery!)
  const hasPaymentHeader = Boolean(
    req.headers?.["payment-signature"] || req.headers?.["x-payment"]
  );

  if (rawToken !== undefined || hasPaymentHeader) {
    const check = await verifyContractExists(String(rawToken || ""));
    if (!check.valid) {
      return res.status(check.status || 400).json({
        error: check.error,
        charged: false,
      });
    }
  }

  return withX402Gate(req, res, "/api/toxicology/biopsy", async () => {
    const targetToken =
      rawToken || "0xb20000000000000000000024A9Cd928Ff6277db8";
    return runToxicologyBiopsy(String(targetToken), Number(rawSizeUsd) || 100);
  });
}
