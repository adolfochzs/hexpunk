import { buildBazaarManifest } from "../src/server/x402Config.js";

/**
 * GET /api/x402-routes (and rewritten from /.well-known/x402-routes & /.well-known/x402)
 * Public machine-readable manifest for Coinbase x402 Bazaar & autonomous agent discovery.
 */
export default function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS,HEAD");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=600");

  if (req.method === "OPTIONS" || req.method === "HEAD") {
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed. Use GET." });
  }

  return res.status(200).json(buildBazaarManifest());
}
