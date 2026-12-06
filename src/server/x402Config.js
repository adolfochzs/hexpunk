/**
 * src/server/x402Config.js
 *
 * Canonical x402 v2 + Coinbase Bazaar Discovery configuration for THE DIGITAL PATHOLOGIST.
 *
 * Security & Treasury Design:
 *   - `PAY_TO_TREASURY` is the cold treasury wallet (`0x9F0bc974937F37D61DDf909d4124E9631a6986EA`).
 *     Its private key NEVER exists on any server or env file; USDC settles directly on-chain to it.
 *   - Uses Coinbase CDP Facilitator (`@coinbase/x402`) when `CDP_API_KEY_ID` + `CDP_API_KEY_SECRET`
 *     are configured (enabling automatic Coinbase x402 Bazaar indexing), and seamlessly falls back
 *     to the public `https://x402.org/facilitator` if CDP REST keys are omitted.
 */

import {
  x402HTTPResourceServer,
  x402ResourceServer,
  HTTPFacilitatorClient,
  FacilitatorResponseError,
  getFacilitatorResponseError,
} from "@x402/core/server";
import { registerExactEvmScheme } from "@x402/evm/exact/server";
import {
  bazaarResourceServerExtension,
  declareDiscoveryExtension,
} from "@x402/extensions/bazaar";
import { facilitator as cdpFacilitator } from "@coinbase/x402";

export const PAY_TO_TREASURY =
  process.env.TOXICOLOGY_TREASURY_ADDRESS ||
  "0x9F0bc974937F37D61DDf909d4124E9631a6986EA";

export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BIOPSY_PRICE_USD = "$0.02";

export const PROVIDER_CARD = {
  name: "The Digital Pathologist (HEXPUNK Sector Zero)",
  url: "https://hexpunk.xyz/pathologist",
  description:
    "Autonomous ERC-8004 (#1129393) Forensic Token Toxicology & Exit-Liquidity Oracle on Base Mainnet. Audits both native Base B20 precompiles and ERC-20/EIP-1967 proxies, simulates Aerodrome & Uniswap exit liquidity, and returns ALLOW / CAP_SIZE / BLOCK trade sizing decisions.",
  iconUrl: "https://hexpunk.xyz/token-icon.png",
  category: "Security",
  tags: [
    "security",
    "token-safety",
    "rug-check",
    "honeypot",
    "b20",
    "erc20",
    "aerodrome",
    "uniswap",
    "liquidity",
    "pre-swap",
    "erc-8004",
    "base",
    "x402",
  ],
};

export const BIOPSY_INPUT_EXAMPLE = {
  token: "0xb20000000000000000000024A9Cd928Ff6277db8",
  size_usd: 100,
};

export const BIOPSY_INPUT_SCHEMA = {
  type: "object",
  properties: {
    token: {
      type: "string",
      description: "Target Base Mainnet ERC-20 or B20 token contract address (0x...)",
    },
    size_usd: {
      type: "number",
      description: "Intended USD trade size to simulate exit slippage and position cap (default: 100)",
    },
  },
  required: ["token"],
};

export const BIOPSY_OUTPUT_EXAMPLE = {
  schemaVersion: "1.0.0",
  chain: "base-mainnet",
  chainId: 8453,
  verdict: {
    decision: "CAP_SIZE",
    toxicityScore: 22,
    safetyGrade: "A",
    requestedSizeUsd: 100,
    maxSafeTradeUsd: 2.04,
    executableExitProceedsUsd: 50.82,
    requestedSizePriceImpactBps: 4900,
    reason: "Token contract is tradeable, but requested $100 exceeds 2% slippage ceiling. Cap order to <= $2.04 USD.",
  },
  token: {
    address: "0xb20000000000000000000024A9Cd928Ff6277db8",
    name: "HEXPUNK",
    symbol: "HEXPUNK",
    decimals: 18,
    spotPriceUsd: 0.0000518,
  },
  governance: {
    standard: "B20_NATIVE_PRECOMPILE",
    isAdminLessForever: true,
    transfersPaused: false,
    permissionlessTransfers: true,
    isSupplyCapped: true,
    mintHeadroomRemaining: 0,
  },
  liquidity: {
    totalTvlUsd: 203.62,
    poolsFound: 1,
    bestRouteDex: "Aerodrome Classic",
    bestPoolPair: "TOKEN/USDC",
  },
  attestation: {
    coroner: "The Digital Pathologist",
    erc8004AgentId: 1129393,
    digest: "0x8f2c...",
  },
};

export const BIOPSY_DESCRIPTION =
  "Call BEFORE executing any token swap on Base Mainnet. All-in-one pre-trade token safety & exit-liquidity biopsy by ERC-8004 Agent #1129393: audits native Base B20 precompiles (adminCount, pause bitmask, transfer policies, supplyCap) AND ERC-20/EIP-1967 proxies (owner, blacklist, tax selectors), quotes live exit depth across Aerodrome, Slipstream & Uniswap V2/V3, and returns an actionable ALLOW / CAP_SIZE / BLOCK decision with exact maxSafeTradeUsd (<2% impact). Invalid addresses return HTTP 400 before payment (failed checks are free).";

export function buildBazaarManifest(payTo = PAY_TO_TREASURY) {
  return {
    x402Version: 2,
    provider: PROVIDER_CARD,
    agentIdentity: {
      erc8004TokenId: 1129393,
      registry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
      agentWallet: "0xcb8e5DAE6ccf90c31d723046f4034F3B20b9f2Ae",
      treasuryPayTo: payTo,
    },
    paymentCapabilities: {
      protocol: "x402-v2",
      network: "eip155:8453",
      settlementSchemes: ["exact"],
      asset: BASE_USDC_ASSET,
      failedChecksAreFree: true,
    },
    freeEndpoints: [
      {
        path: "/api/toxicology/triage",
        method: "GET",
        price: "$0.00",
        description:
          "Free instant pre-check: verifies contract existence on Base, detects B20 vs ERC-20 standard, and checks whether active Aerodrome/Uniswap pools exist before running a full paid biopsy.",
        queryParams: { token: "0xb20000000000000000000024A9Cd928Ff6277db8" },
      },
    ],
    routes: [
      {
        path: "/api/toxicology/biopsy",
        method: "GET",
        description: BIOPSY_DESCRIPTION,
        mimeType: "application/json",
        accepts: [
          {
            scheme: "exact",
            price: BIOPSY_PRICE_USD,
            amount: "20000",
            network: "eip155:8453",
            payTo,
            asset: BASE_USDC_ASSET,
          },
        ],
        extensions: declareDiscoveryExtension({
          input: BIOPSY_INPUT_EXAMPLE,
          inputSchema: BIOPSY_INPUT_SCHEMA,
          output: { example: BIOPSY_OUTPUT_EXAMPLE },
        }),
      },
    ],
  };
}

// ─── Singleton Serverless x402 HTTP Server ────────────────────────────────────
let _httpServerInstance = null;
let _initPromise = null;

function getOrCreateHttpServer() {
  if (_httpServerInstance) return _httpServerInstance;

  const hasCdpKeys = Boolean(
    (process.env.CDP_API_KEY_ID || process.env.CDP_API_KEY_NAME) &&
      (process.env.CDP_API_KEY_SECRET || process.env.CDP_API_KEY_PRIVATE_KEY)
  );

  // Normalize env names & escaped newlines (supports both Ed25519 and ECDSA PEM keys)
  if (!process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_NAME) {
    process.env.CDP_API_KEY_ID = process.env.CDP_API_KEY_NAME.trim();
  } else if (process.env.CDP_API_KEY_ID) {
    process.env.CDP_API_KEY_ID = process.env.CDP_API_KEY_ID.trim();
  }
  if (!process.env.CDP_API_KEY_SECRET && process.env.CDP_API_KEY_PRIVATE_KEY) {
    process.env.CDP_API_KEY_SECRET = process.env.CDP_API_KEY_PRIVATE_KEY.replace(/\\n/g, "\n").trim();
  } else if (process.env.CDP_API_KEY_SECRET) {
    process.env.CDP_API_KEY_SECRET = process.env.CDP_API_KEY_SECRET.replace(/\\n/g, "\n").trim();
  }

  const facilitatorConfig = hasCdpKeys
    ? cdpFacilitator
    : { url: "https://facilitator.payai.network" };

  const facilitatorClient = new HTTPFacilitatorClient(facilitatorConfig);
  const resourceServer = new x402ResourceServer(facilitatorClient);
  registerExactEvmScheme(resourceServer);
  resourceServer.registerExtension(bazaarResourceServerExtension);

  const routesConfig = {
    "GET /api/toxicology/biopsy": {
      accepts: [
        {
          scheme: "exact",
          price: BIOPSY_PRICE_USD,
          network: "eip155:8453",
          payTo: PAY_TO_TREASURY,
        },
      ],
      description: BIOPSY_DESCRIPTION,
      mimeType: "application/json",
      extensions: declareDiscoveryExtension({
        input: BIOPSY_INPUT_EXAMPLE,
        inputSchema: BIOPSY_INPUT_SCHEMA,
        output: { example: BIOPSY_OUTPUT_EXAMPLE },
      }),
    },
    "POST /api/toxicology/biopsy": {
      accepts: [
        {
          scheme: "exact",
          price: BIOPSY_PRICE_USD,
          network: "eip155:8453",
          payTo: PAY_TO_TREASURY,
        },
      ],
      description: BIOPSY_DESCRIPTION,
      mimeType: "application/json",
      extensions: declareDiscoveryExtension({
        input: BIOPSY_INPUT_EXAMPLE,
        inputSchema: BIOPSY_INPUT_SCHEMA,
        bodyType: "json",
        output: { example: BIOPSY_OUTPUT_EXAMPLE },
      }),
    },
  };

  _httpServerInstance = new x402HTTPResourceServer(resourceServer, routesConfig);
  return _httpServerInstance;
}

class VercelHTTPAdapter {
  constructor(req, canonicalPath) {
    this.req = req;
    this.canonicalPath = canonicalPath;
  }
  getHeader(name) {
    const key = name.toLowerCase();
    const val = this.req.headers?.[key] ?? this.req.headers?.[name];
    return Array.isArray(val) ? val[0] : val;
  }
  getMethod() {
    return (this.req.method || "GET").toUpperCase();
  }
  getPath() {
    return this.canonicalPath;
  }
  getUrl() {
    const proto = this.getHeader("x-forwarded-proto") || "https";
    const host = this.getHeader("host") || "hexpunk.xyz";
    return `${proto}://${host}${this.req.url || this.canonicalPath}`;
  }
  getAcceptHeader() {
    return this.getHeader("accept") || "application/json";
  }
  getUserAgent() {
    return this.getHeader("user-agent") || "";
  }
  getQueryParams() {
    return this.req.query || {};
  }
  getQueryParam(name) {
    return this.req.query?.[name];
  }
  getBody() {
    return this.req.body;
  }
}

/**
 * Gatekeeps a Vercel Serverless handler with x402 v2 verify + post-execution settlement.
 * Importantly, call this AFTER validating inputs so invalid calls return 400 for FREE!
 */
export async function withX402Gate(req, res, canonicalPath, executeBusinessLogic) {
  const httpServer = getOrCreateHttpServer();

  if (!_initPromise) {
    _initPromise = httpServer.initialize().catch((err) => {
      _initPromise = null;
      throw err;
    });
  }

  try {
    await _initPromise;
  } catch (error) {
    const facErr = getFacilitatorResponseError(error);
    return res.status(502).json({
      error: "Payment facilitator temporarily unavailable.",
      detail: facErr?.message || error?.message,
    });
  }

  const adapter = new VercelHTTPAdapter(req, canonicalPath);
  const context = {
    adapter,
    path: canonicalPath,
    method: adapter.getMethod(),
    paymentHeader:
      adapter.getHeader("payment-signature") || adapter.getHeader("x-payment"),
  };

  let result;
  try {
    result = await httpServer.processHTTPRequest(context);
  } catch (error) {
    if (error instanceof FacilitatorResponseError) {
      return res.status(502).json({ error: error.message });
    }
    throw error;
  }

  if (result.type === "payment-error") {
    const { response } = result;
    Object.entries(response.headers || {}).forEach(([k, v]) => {
      res.setHeader(k, v);
    });
    return res.status(response.status).json(response.body || {});
  }

  if (result.type === "payment-verified") {
    const {
      cancellationDispatcher,
      paymentPayload,
      paymentRequirements,
      declaredExtensions,
    } = result;

    let payload;
    try {
      payload = await executeBusinessLogic();
    } catch (err) {
      await cancellationDispatcher.cancel({ reason: "handler_threw", error: err });
      return res.status(500).json({ error: "Biopsy execution failed; payment was NOT settled." });
    }

    if (!payload || payload.valid === false) {
      await cancellationDispatcher.cancel({
        reason: "handler_failed",
        responseStatus: payload?.status || 400,
      });
      return res.status(payload?.status || 400).json({ error: payload?.error || "Invalid request" });
    }

    const bodyBuffer = Buffer.from(JSON.stringify(payload));
    try {
      const settleResult = await httpServer.processSettlement(
        paymentPayload,
        paymentRequirements,
        declaredExtensions,
        {
          request: context,
          responseBody: bodyBuffer,
          responseHeaders: { "content-type": "application/json" },
        }
      );

      if (!settleResult.success) {
        const { response } = settleResult;
        Object.entries(response.headers || {}).forEach(([k, v]) => {
          res.setHeader(k, v);
        });
        return res.status(response.status).json(response.body ?? {});
      }

      Object.entries(settleResult.headers || {}).forEach(([k, v]) => {
        res.setHeader(k, v);
      });

      return res.status(200).json({
        ...payload,
        settlement: {
          protocol: "x402-v2",
          paidUsd: "$0.02",
          currency: "USDC",
          network: "eip155:8453",
          treasuryRecipient: PAY_TO_TREASURY,
        },
      });
    } catch (error) {
      if (error instanceof FacilitatorResponseError) {
        return res.status(502).json({ error: error.message });
      }
      throw error;
    }
  }

  const fallbackPayload = await executeBusinessLogic();
  return res.status(200).json(fallbackPayload);
}
