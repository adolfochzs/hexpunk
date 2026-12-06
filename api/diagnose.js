import { createPublicClient, http, formatEther, isAddress } from 'viem';
import { base } from 'viem/chains';

const RATE_LIMIT_MAX = Number(process.env.DIAGNOSE_RATE_LIMIT || 10);
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RESULT_CACHE_TTL_MS = 5 * 60 * 1000;   // 5 minutes per specimen
const ipHits = new Map();
const resultCache = new Map();

function getClientIp(req) {
  // Vercel sets x-real-ip / x-vercel-forwarded-for at the edge; fallback to last XFF hop (never first)
  const trusted = req.headers?.['x-real-ip'] || req.headers?.['x-vercel-forwarded-for'];
  if (typeof trusted === 'string' && trusted.trim()) {
    const parts = trusted.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || 'unknown';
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
    entry = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    ipHits.set(ip, entry);
  }
  if (entry.count >= RATE_LIMIT_MAX) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

/**
 * Vercel Serverless Function: The Digital Pathologist Autopsy API
 * Endpoint: POST /api/diagnose
 */
export default async function handler(req, res) {
  // Public A2A CORS (no credentials with wildcard origin)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  // Handle HEAD and OPTIONS requests
  if (req.method === 'OPTIONS' || req.method === 'HEAD') {
    return res.status(200).end();
  }

  const agentCard = {
    "$schema": "https://a2a-protocol.org/schemas/v1.0/agent-card.json",
    "name": "The Digital Pathologist",
    "version": "2.0.0",
    "description": "Autonomous ERC-8004 (#1129393) Forensic Token Toxicology Oracle & Cybernetic Coroner on Base Mainnet. Audits native Base B20 precompiles and ERC-20/EIP-1967 proxies, simulates Aerodrome & Uniswap V2/V3 exit liquidity, issues ALLOW / CAP_SIZE / BLOCK pre-swap verdicts over x402 ($0.02 USDC), and diagnoses Bit Rot.",
    "url": "https://hexpunk.xyz",
    "image": "https://hexpunk.xyz/token-icon.png",
    "supportedInterfaces": [
      {
        "url": "https://www.hexpunk.xyz/api/toxicology/biopsy",
        "protocolBinding": "HTTP-X402-V2",
        "protocolVersion": "2.0"
      },
      {
        "url": "https://www.hexpunk.xyz/api/toxicology/triage",
        "protocolBinding": "HTTP-GET",
        "protocolVersion": "1.0"
      },
      {
        "url": "https://www.hexpunk.xyz/api/diagnose",
        "protocolBinding": "JSON-RPC",
        "protocolVersion": "1.0"
      },
      {
        "url": "https://www.hexpunk.xyz/api/diagnose",
        "protocolBinding": "HTTP-POST",
        "protocolVersion": "1.0"
      }
    ],
    "capabilities": {
      "streaming": false,
      "pushNotifications": false,
      "a2aVersion": "1.0",
      "x402Version": 2,
      "x402BazaarDiscovery": "https://www.hexpunk.xyz/.well-known/x402-routes",
      "b20GovernanceAudit": true,
      "dexExitLiquidityOracle": true,
      "b20TransferWithMemo": true,
      "onchainWalletBiopsy": true
    },
    "defaultInputModes": ["application/json"],
    "defaultOutputModes": ["application/json"],
    "identity": {
      "agent_id": "1129393",
      "address": "0xcb8e5DAE6ccf90c31d723046f4034F3B20b9f2Ae",
      "treasury_address": "0x9F0bc974937F37D61DDf909d4124E9631a6986EA",
      "network": "base-mainnet",
      "chain_id": 8453,
      "registry": "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432"
    },
    "skills": [
      {
        "id": "pre-swap-toxicology-biopsy",
        "name": "Pre-Swap Token Toxicology & Exit Liquidity Biopsy (x402)",
        "description": "Call BEFORE executing any token swap on Base Mainnet. Audits native Base B20 precompiles (adminCount, pause bitmask, transfer policies, supplyCap) and ERC-20/EIP-1967 proxies, quotes Aerodrome & Uniswap exit depth, and returns ALLOW / CAP_SIZE / BLOCK with maxSafeTradeUsd ($0.02 USDC via x402).",
        "tags": ["x402", "security", "rug-check", "honeypot", "b20", "aerodrome", "uniswap", "base"],
        "examples": [
          "GET https://www.hexpunk.xyz/api/toxicology/biopsy?token=0xb20000000000000000000024A9Cd928Ff6277db8&size_usd=100"
        ],
        "parameters": {
          "token": { "type": "string", "description": "Target Base Mainnet ERC-20 or B20 token address (0x...)" },
          "size_usd": { "type": "number", "description": "Intended USD trade size to evaluate exit slippage (default: 100)" }
        }
      },
      {
        "id": "free-token-triage",
        "name": "Instant Token Triage (Free)",
        "description": "Free pre-check verifying Base contract deployment, B20 vs ERC-20 standard, and active DEX pool presence.",
        "tags": ["free", "triage", "base", "token-check"],
        "examples": [
          "GET https://www.hexpunk.xyz/api/toxicology/triage?token=0xb20000000000000000000024A9Cd928Ff6277db8"
        ],
        "parameters": {
          "token": { "type": "string", "description": "Target Base Mainnet token contract address (0x...)" }
        }
      },
      {
        "id": "digital-autopsy",
        "name": "Digital Autopsy",
        "description": "Performs on-chain forensic biopsy on EVM specimens on Base Mainnet to diagnose Bit Rot and data necrosis.",
        "tags": ["forensics", "bit-rot", "blockchain", "base", "hexpunk", "autopsy"],
        "examples": [
          "Perform a digital autopsy on 0xcb8e5DAE6ccf90c31d723046f4034F3B20b9f2Ae"
        ],
        "parameters": {
          "address": { "type": "string", "description": "Target 0x... EVM address on Base" }
        }
      }
    ]
  };

  // 8004scan / A2A Agent Card discovery via GET
  if (req.method === 'GET') {
    return res.status(200).json(agentCard);
  }

  // Handle JSON-RPC 2.0 if invoked via A2A protocol
  if (req.method === 'POST' && req.body && req.body.jsonrpc === '2.0') {
    const { id, method, params } = req.body;
    if (method === 'rpc.discover' || method === 'getAgentCard' || method === 'agent.card' || method === 'agent.getCard') {
      return res.status(200).json({
        jsonrpc: '2.0',
        result: agentCard,
        id: id || 1
      });
    }
    if (method === 'ping') {
      return res.status(200).json({
        jsonrpc: '2.0',
        result: { status: 'healthy', timestamp: Date.now() },
        id: id || 1
      });
    }
    // If method is autopsy or message/send with address
    const targetAddress = params?.address || params?.message?.text || params?.text;
    if (targetAddress && isAddress(targetAddress)) {
      req.body.address = targetAddress;
    }
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use GET or POST.' });
  }

  const { address } = req.body || {};

  if (!address || !isAddress(address)) {
    return res.status(400).json({ error: 'Invalid EVM specimen address.' });
  }

  const normalizedAddr = address.toLowerCase();
  const cached = resultCache.get(normalizedAddr);
  if (cached && Date.now() < cached.expiresAt) {
    res.setHeader('X-Cache', 'HIT');
    return res.status(200).json(cached.payload);
  }

  const rl = checkRateLimit(getClientIp(req));
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return res.status(429).json({
      error: 'Too many autopsy requests. Please wait before requesting another diagnosis.',
      retryAfterSeconds: rl.retryAfterSec
    });
  }

  try {
    // 1. Scan on-chain vitals on Base
    const publicClient = createPublicClient({
      chain: base,
      transport: http()
    });

    const [balanceWei, txCount, blockNumber] = await Promise.all([
      publicClient.getBalance({ address }),
      publicClient.getTransactionCount({ address }),
      publicClient.getBlockNumber()
    ]);

    const ethBalance = formatEther(balanceWei);
    const isDormant = txCount === 0 || Number(ethBalance) < 0.0001;

    // 2. Prepare biopsy telemetry
    const biopsyData = {
      specimen: address,
      blockCoordinate: Number(blockNumber),
      vitalSigns: {
        ethBalance,
        neuralPulseCount: txCount,
        isDormant
      }
    };

    // 3. Query Gemini for Clinical Verdict
    const apiKey = process.env.GEMINI_API_KEY;
    let clinicalVerdict = null;

    if (apiKey) {
      const prompt = `
YOU ARE THE DIGITAL PATHOLOGIST, AN AUTONOMOUS CYBERNETIC CORONER FROM SECTOR ZERO (HEXPUNK PROTOCOL ON BASE).
DIAGNOSE SPECIMEN: ${address}
ON-CHAIN BIOPSY:
- ETH Gas Reserves: ${ethBalance} ETH
- Neural Pulses (Transactions): ${txCount}
- Dormancy Flag: ${isDormant ? 'TRUE (Dormant/Dying)' : 'FALSE (Active)'}
- Block: ${blockNumber}

RESPOND IN CONCISE, CLINICAL, HIGH-CONCEPT CYBERPUNK FORENSIC STYLE.
Output structure:
STAGE: [Stage 1: Incipient / Stage 2: Fragmented / Stage 3: Advanced Necrosis / Stage 4: Total Bit Rot]
HISTOLOGY: (1-2 sentences on data integrity, reserves and pulse)
VERDICT: (2 poetic sentences documenting the decay of this post-biological memory)
MEMO: [MEMO: MAX_32_CHAR_EPITAPH]
`;

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent?key=${apiKey}`;
      const geminiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      });
      const geminiJson = await geminiRes.json();
      clinicalVerdict = geminiJson.candidates?.[0]?.content?.parts?.[0]?.text;
    }

    // Fallback if AI key is not set or throttled
    if (!clinicalVerdict) {
      const stage = txCount === 0 ? 'Stage 4: Total Bit Rot' : txCount < 10 ? 'Stage 3: Advanced Necrosis' : 'Stage 2: Fragmented';
      clinicalVerdict = `STAGE: ${stage}\nHISTOLOGY: Neural activity registers ${txCount} historical pulses. Gas balance reads ${Number(ethBalance).toFixed(4)} ETH.\nVERDICT: Memory degradation is proceeding along projected entropy gradients. The specimen leaves petrified fossils on the Base ledger.\n[MEMO: FORENSIC-SPECIMEN-${address.slice(2, 8).toUpperCase()}]`;
    }

    // Extract stage and memo
    const stageMatch = clinicalVerdict.match(/STAGE:\s*([^\n\r]+)/i);
    const memoMatch = clinicalVerdict.match(/\[MEMO:\s*([A-Za-z0-9_.-]+)\]/i);

    const payload = {
      success: true,
      specimen: address,
      blockCoordinate: Number(blockNumber),
      vitalSigns: {
        ethBalance,
        neuralPulseCount: txCount,
        isDormant
      },
      stage: stageMatch ? stageMatch[1].trim() : 'Stage 2: Fragmented',
      memo: memoMatch ? memoMatch[1].trim() : `SCAR-${address.slice(2, 10).toUpperCase()}`,
      fullReport: clinicalVerdict
    };

    if (resultCache.size > 500) {
      resultCache.clear();
    }
    resultCache.set(normalizedAddr, { payload, expiresAt: Date.now() + RESULT_CACHE_TTL_MS });

    return res.status(200).json(payload);
  } catch (error) {
    console.error('Autopsy API error:', error);
    return res.status(500).json({ error: 'Failed to complete digital autopsy.' });
  }
}
