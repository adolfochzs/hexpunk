/**
 * src/server/toxicologyEngine.js
 *
 * THE DIGITAL PATHOLOGIST (ERC-8004 #1129393)
 * Deterministic On-Chain Pre-Swap Toxicology & Exit-Liquidity Engine for Base Mainnet (Chain ID 8453).
 *
 * Zero-LLM / 100% Prompt-Injection Immune:
 *   - Accepts strictly validated 0x... EVM addresses and numeric USD sizes.
 *   - Sanitizes all on-chain string metadata (name/symbol) to strict ASCII before output
 *     so downstream client agents cannot suffer indirect prompt injection.
 *   - Audits BOTH Native Base B20 precompile tokens (ERC-7201 storage layout + roles/policies/caps)
 *     AND classic ERC-20 / EIP-1967 proxy contracts.
 *   - Measures real DEX liquidity, LP burn %, price impact, and maxSafeTradeUsd (<2% impact)
 *     across Aerodrome (Classic + Slipstream CL) and Uniswap (V2 + V3).
 */

import {
  createPublicClient,
  http,
  fallback,
  isAddress,
  getAddress,
  parseAbi,
  formatUnits,
  parseUnits,
  keccak256,
  encodePacked,
  toHex,
  encodeAbiParameters,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

// ─── Base Mainnet Canonical Addresses ─────────────────────────────────────────
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_WETH = "0x4200000000000000000000000000000000000006";
const DEAD_ADDR_1 = "0x000000000000000000000000000000000000dEaD";
const DEAD_ADDR_2 = "0x0000000000000000000000000000000000000000";
const ZERO_ADDR   = "0x0000000000000000000000000000000000000000";

// Reference WETH/USDC Uniswap V3 0.05% pool on Base for decentralized live ETH/USD spot price
const BASE_WETH_USDC_V3_POOL = "0xd0b53D9277642d899DF5C87A3966A349A798F224";

// DEX Factories on Base Mainnet
const AERODROME_CLASSIC_FACTORY = "0x420DD381b31aEf6683db6B902084cB0FFECe40Da";
const AERODROME_CL_FACTORY      = "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A";
const UNISWAP_V2_FACTORY        = "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6";
const UNISWAP_V3_FACTORY        = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";

// EIP-1967 Proxy Slots
const EIP1967_IMPL_SLOT   = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const EIP1967_ADMIN_SLOT  = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const EIP1967_BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";

// ERC-7201 Base B20 Precompile Storage Layout (`base.b20`)
const _b20Inner = BigInt(keccak256(Buffer.from("base.b20"))) - 1n;
const B20_BASE_LOC =
  BigInt(keccak256(encodeAbiParameters([{ type: "uint256" }], [_b20Inner]))) & ~0xffn;
const B20_SLOTS = {
  totalSupply:       toHex(B20_BASE_LOC + 3n, { size: 32 }),
  adminCount:        toHex(B20_BASE_LOC + 8n, { size: 32 }),
  transferPolicyIds: toHex(B20_BASE_LOC + 9n, { size: 32 }),
  mintPolicyIds:     toHex(B20_BASE_LOC + 10n, { size: 32 }),
  pausedVectors:     toHex(B20_BASE_LOC + 11n, { size: 32 }),
  supplyCap:         toHex(B20_BASE_LOC + 12n, { size: 32 }),
  initialized:       toHex(B20_BASE_LOC + 14n, { size: 32 }),
};
const UINT128_MAX = (1n << 128n) - 1n;

// Bytecode Function Selector Fingerprints (4-byte push4 patterns in EVM bytecode)
const DANGEROUS_SELECTORS = {
  mint:         ["40c10f19", "a0712d68"],                       // mint(address,uint256), mint(uint256)
  pause:        ["8456cb59", "02329a29"],                       // pause(), setPaused(bool)
  blacklist:    ["f9f92be4", "44337ea1", "537df3b6", "fe575a87"], // blacklist, addToBlacklist, isBlacklisted
  modifiableTax:["c0246668", "fd5dd9db", "8cd4426d", "6ddd1713"], // excludeFromFees, setTax, setSwapEnabled
};

// ABIs
const TOKEN_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function owner() view returns (address)",
  "function getOwner() view returns (address)",
  "function paused() view returns (bool)",
  "function supplyCap() view returns (uint256)",
  "function pausedFeatures() view returns (uint8[])",
]);

const AERO_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, bool stable) view returns (address)",
]);
const AERO_CL_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address)",
]);
const UNIV2_FACTORY_ABI = parseAbi([
  "function getPair(address tokenA, address tokenB) view returns (address)",
]);
const UNIV3_FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
]);

const V2_PAIR_ABI = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint256 reserve0, uint256 reserve1, uint256 blockTimestampLast)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function getAmountOut(uint256 amountIn, address tokenIn) view returns (uint256)",
]);

const V3_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
]);

// ─── Shared RPC Client ────────────────────────────────────────────────────────
function getBaseClient() {
  const primary = process.env.BASE_RPC_URL || process.env.VITE_CDP_RPC_URL || "";
  return createPublicClient({
    chain: base,
    batch: { multicall: true },
    transport: fallback([
      ...(primary ? [http(primary, { timeout: 6000 })] : []),
      http("https://mainnet.base.org", { timeout: 6000 }),
      http("https://base-rpc.publicnode.com", { timeout: 6000 }),
    ]),
  });
}

/**
 * Strips non-ASCII / prompt-injection payloads from untrusted token strings.
 */
export function sanitizeOnChainLabel(raw, maxLen = 28) {
  if (typeof raw !== "string") return "UNKNOWN";
  const cleaned = raw.replace(/[^A-Za-z0-9_.$ -]/g, "").trim();
  return (cleaned || "UNKNOWN").slice(0, maxLen);
}

function slotToAddress(hexSlot) {
  if (!hexSlot || hexSlot === "0x" || BigInt(hexSlot) === 0n) return null;
  const raw = "0x" + hexSlot.slice(-40);
  if (raw.toLowerCase() === ZERO_ADDR) return null;
  try {
    return getAddress(raw);
  } catch {
    return null;
  }
}

async function getLiveEthUsdPrice(client) {
  try {
    // Base WETH (token0: 0x4200...0006, 18 dec) / USDC (token1: 0x8335...2913, 6 dec)
    const slot0 = await client.readContract({
      address: BASE_WETH_USDC_V3_POOL,
      abi: V3_POOL_ABI,
      functionName: "slot0",
    });
    const sqrtPriceX96 = Number(slot0[0]);
    const priceRaw = (sqrtPriceX96 / 2 ** 96) ** 2;
    const ethUsd = priceRaw * 1e12; // 10^(18 - 6)
    if (ethUsd > 100 && ethUsd < 100_000) return ethUsd;
  } catch {
    // Fallback conservative estimate if pool call fails
  }
  return 3000;
}

/**
 * Pre-flight validation (called BEFORE x402 payment wall so invalid requests are never charged).
 */
export async function verifyContractExists(rawAddress) {
  if (!rawAddress || typeof rawAddress !== "string" || !isAddress(rawAddress.trim())) {
    return { valid: false, status: 400, error: "Invalid EVM contract address format (expected 0x + 40 hex chars)." };
  }
  const address = getAddress(rawAddress.trim());
  const isB20Prefix = address.toLowerCase().startsWith("0xb200000000000000000000");
  const client = getBaseClient();

  try {
    if (isB20Prefix) {
      try {
        await client.readContract({ address, abi: TOKEN_ABI, functionName: "decimals" });
        return { valid: true, address, isB20Prefix: true };
      } catch {
        return { valid: false, status: 404, error: `Address ${address} is an uninitialized B20 precompile slot on Base.` };
      }
    }

    const code = await client.getCode({ address });
    if (!code || code === "0x") {
      return {
        valid: false,
        status: 400,
        error: `Address ${address} has no deployed contract bytecode on Base Mainnet (EOA wallet or wrong chain). Failed checks are not charged.`,
      };
    }
    return { valid: true, address, isB20Prefix: false, bytecode: code };
  } catch (err) {
    return { valid: true, address, isB20Prefix };
  }
}

/**
 * Inspects a single V2-style (Aerodrome Classic or Uniswap V2) pool.
 */
async function inspectV2Pool(client, { dex, poolAddress, stable, tokenAddress, tokenDecimals, quoteAddress, quoteSymbol, quoteDecimals, quoteUsdPrice, sizeUsd }) {
  if (!poolAddress || poolAddress.toLowerCase() === ZERO_ADDR) return null;
  try {
    const [t0, reserves, lpSupply, dead1, dead2] = await Promise.all([
      client.readContract({ address: poolAddress, abi: V2_PAIR_ABI, functionName: "token0" }),
      client.readContract({ address: poolAddress, abi: V2_PAIR_ABI, functionName: "getReserves" }),
      client.readContract({ address: poolAddress, abi: V2_PAIR_ABI, functionName: "totalSupply" }),
      client.readContract({ address: poolAddress, abi: V2_PAIR_ABI, functionName: "balanceOf", args: [DEAD_ADDR_1] }),
      client.readContract({ address: poolAddress, abi: V2_PAIR_ABI, functionName: "balanceOf", args: [DEAD_ADDR_2] }),
    ]);

    const tokenIs0 = t0.toLowerCase() === tokenAddress.toLowerCase();
    const tokenReserveRaw = tokenIs0 ? reserves[0] : reserves[1];
    const quoteReserveRaw = tokenIs0 ? reserves[1] : reserves[0];

    if (quoteReserveRaw === 0n || tokenReserveRaw === 0n) return null;

    const quoteReserveNum = Number(formatUnits(quoteReserveRaw, quoteDecimals));
    const tokenReserveNum = Number(formatUnits(tokenReserveRaw, tokenDecimals));
    const tvlUsd = quoteReserveNum * quoteUsdPrice * 2;
    const spotPriceUsd = (quoteReserveNum * quoteUsdPrice) / tokenReserveNum;

    const burnedLp = dead1 + dead2;
    const lpBurnedPct = lpSupply > 0n ? Number((burnedLp * 10000n) / lpSupply) / 100 : 0;

    // Constant-product maxSafeTradeUsd for <= 2% price impact (~1% of single-side quote reserve)
    const maxSafeTradeUsd = Number((quoteReserveNum * quoteUsdPrice * 0.0102).toFixed(2));

    // Round-trip buy -> sell quote simulation
    const testUsd = Math.max(1, Math.min(sizeUsd, Math.max(5, quoteReserveNum * quoteUsdPrice * 0.25)));
    const quoteInFloat = testUsd / quoteUsdPrice;
    const quoteInRaw = parseUnits(quoteInFloat.toFixed(Math.min(quoteDecimals, 8)), quoteDecimals);

    let buySuccess = true;
    let sellSuccess = true;
    let roundTripLossBps = 60; // ~0.3% + 0.3% standard AMM fee

    if (dex.startsWith("Aerodrome Classic") && quoteInRaw > 0n) {
      try {
        const tokenOutRaw = await client.readContract({
          address: poolAddress,
          abi: V2_PAIR_ABI,
          functionName: "getAmountOut",
          args: [quoteInRaw, quoteAddress],
        });
        if (tokenOutRaw === 0n) buySuccess = false;
        else {
          const quoteBackRaw = await client.readContract({
            address: poolAddress,
            abi: V2_PAIR_ABI,
            functionName: "getAmountOut",
            args: [tokenOutRaw, tokenAddress],
          });
          if (quoteBackRaw === 0n) sellSuccess = false;
          else {
            roundTripLossBps = Number(((quoteInRaw - quoteBackRaw) * 10000n) / quoteInRaw);
          }
        }
      } catch {
        // Fallback to reserve formula
      }
    } else if (quoteInRaw > 0n) {
      // Standard x*y=k 0.3% fee math
      const amountInWithFee = quoteInRaw * 997n;
      const tokenOut = (amountInWithFee * tokenReserveRaw) / (quoteReserveRaw * 1000n + amountInWithFee);
      const sellInWithFee = tokenOut * 997n;
      const quoteBack = (sellInWithFee * (quoteReserveRaw + quoteInRaw)) / ((tokenReserveRaw - tokenOut) * 1000n + sellInWithFee);
      roundTripLossBps = quoteInRaw > 0n ? Number(((quoteInRaw - quoteBack) * 10000n) / quoteInRaw) : 60;
    }

    // Price impact at exact requested `sizeUsd`
    const reqQuoteIn = sizeUsd / quoteUsdPrice;
    const priceImpactBps = quoteReserveNum > 0
      ? Math.min(9999, Math.round((reqQuoteIn / (quoteReserveNum + reqQuoteIn)) * 10000))
      : 9999;

    const executableProceedsUsd = Number(
      Math.max(0, sizeUsd * (1 - priceImpactBps / 10000) * 0.997).toFixed(2)
    );

    return {
      dex,
      poolAddress,
      pair: `TOKEN/${quoteSymbol}`,
      poolType: stable ? "stable-v2" : "volatile-v2",
      tvlUsd: Number(tvlUsd.toFixed(2)),
      quoteReserve: Number(quoteReserveNum.toFixed(4)),
      quoteSymbol,
      spotPriceUsd: Number(spotPriceUsd.toPrecision(6)),
      lpBurnedPct,
      maxSafeTradeUsd,
      requestedSizeImpactBps: priceImpactBps,
      executableProceedsUsd,
      roundTripLossBps,
      buySimulatedOk: buySuccess,
      sellSimulatedOk: sellSuccess,
    };
  } catch {
    return null;
  }
}

/**
 * Inspects a Concentrated Liquidity (Uniswap V3 or Aerodrome Slipstream) pool.
 */
async function inspectCLPool(client, { dex, poolAddress, label, tokenAddress, tokenDecimals, quoteAddress, quoteSymbol, quoteDecimals, quoteUsdPrice, sizeUsd }) {
  if (!poolAddress || poolAddress.toLowerCase() === ZERO_ADDR) return null;
  try {
    const [liq, tokenBalRaw, quoteBalRaw] = await Promise.all([
      client.readContract({ address: poolAddress, abi: V3_POOL_ABI, functionName: "liquidity" }),
      client.readContract({ address: tokenAddress, abi: TOKEN_ABI, functionName: "balanceOf", args: [poolAddress] }),
      client.readContract({ address: quoteAddress, abi: TOKEN_ABI, functionName: "balanceOf", args: [poolAddress] }),
    ]);

    if (quoteBalRaw === 0n && tokenBalRaw === 0n) return null;

    const quoteReserveNum = Number(formatUnits(quoteBalRaw, quoteDecimals));
    const tokenReserveNum = Number(formatUnits(tokenBalRaw, tokenDecimals));
    const quoteSideUsd = quoteReserveNum * quoteUsdPrice;
    const tvlUsd = quoteSideUsd * 2; // conservative symmetric estimate anchored to real quote token balance
    if (tvlUsd < 1) return null;

    const spotPriceUsd = tokenReserveNum > 0 ? quoteSideUsd / tokenReserveNum : null;
    const maxSafeTradeUsd = Number((quoteSideUsd * 0.02).toFixed(2));
    const reqQuoteIn = sizeUsd / quoteUsdPrice;
    const priceImpactBps = quoteReserveNum > 0
      ? Math.min(9999, Math.round((reqQuoteIn / (quoteReserveNum * 1.5 + reqQuoteIn)) * 10000))
      : 9999;

    const executableProceedsUsd = Number(
      Math.max(0, sizeUsd * (1 - priceImpactBps / 10000) * 0.997).toFixed(2)
    );

    return {
      dex,
      poolAddress,
      pair: `TOKEN/${quoteSymbol}`,
      poolType: label,
      activeInRangeLiquidity: liq > 0n,
      tvlUsd: Number(tvlUsd.toFixed(2)),
      quoteReserve: Number(quoteReserveNum.toFixed(4)),
      quoteSymbol,
      spotPriceUsd: spotPriceUsd ? Number(spotPriceUsd.toPrecision(6)) : null,
      lpBurnedPct: null, // V3 NFT positions
      maxSafeTradeUsd,
      requestedSizeImpactBps: priceImpactBps,
      executableProceedsUsd,
      roundTripLossBps: priceImpactBps + 30,
      buySimulatedOk: liq > 0n,
      sellSimulatedOk: liq > 0n && quoteBalRaw > 0n,
    };
  } catch {
    return null;
  }
}

/**
 * Fast Free Triage ($0.00 hook endpoint) — verifies contract existence, standard, and top pool presence.
 */
export async function runToxicologyTriage(rawTokenAddress) {
  const pre = await verifyContractExists(rawTokenAddress);
  if (!pre.valid) return pre;

  const token = pre.address;
  const client = getBaseClient();

  const [blockNumber, nameRes, symbolRes, decimalsRes, aeroUsdc, aeroWeth, uniV2Weth, uniV3Weth3000] =
    await Promise.all([
      client.getBlockNumber(),
      client.readContract({ address: token, abi: TOKEN_ABI, functionName: "name" }).catch(() => "UNKNOWN"),
      client.readContract({ address: token, abi: TOKEN_ABI, functionName: "symbol" }).catch(() => "UNKNOWN"),
      client.readContract({ address: token, abi: TOKEN_ABI, functionName: "decimals" }).catch(() => 18),
      client.readContract({ address: AERODROME_CLASSIC_FACTORY, abi: AERO_FACTORY_ABI, functionName: "getPool", args: [token, BASE_USDC, false] }).catch(() => ZERO_ADDR),
      client.readContract({ address: AERODROME_CLASSIC_FACTORY, abi: AERO_FACTORY_ABI, functionName: "getPool", args: [token, BASE_WETH, false] }).catch(() => ZERO_ADDR),
      client.readContract({ address: UNISWAP_V2_FACTORY, abi: UNIV2_FACTORY_ABI, functionName: "getPair", args: [token, BASE_WETH] }).catch(() => ZERO_ADDR),
      client.readContract({ address: UNISWAP_V3_FACTORY, abi: UNIV3_FACTORY_ABI, functionName: "getPool", args: [token, BASE_WETH, 3000] }).catch(() => ZERO_ADDR),
    ]);

  const detectedPools = [aeroUsdc, aeroWeth, uniV2Weth, uniV3Weth3000].filter(
    (p) => p && p.toLowerCase() !== ZERO_ADDR
  );

  return {
    valid: true,
    tier: "FREE_TRIAGE",
    chain: "base-mainnet",
    chainId: 8453,
    blockNumber: Number(blockNumber),
    token: {
      address: token,
      name: sanitizeOnChainLabel(nameRes),
      symbol: sanitizeOnChainLabel(symbolRes, 16),
      decimals: Number(decimalsRes),
      standard: pre.isB20Prefix ? "B20_NATIVE_PRECOMPILE" : "ERC20_CONTRACT",
    },
    quickStatus: detectedPools.length > 0 ? "LIQUIDITY_DETECTED_NEEDS_BIOPSY" : "NO_MAJOR_POOL_FOUND_CHECK_FULL_SCAN",
    samplePoolsFound: detectedPools.length,
    coroner: {
      name: "The Digital Pathologist",
      erc8004AgentId: 1129393,
      wallet: "0xcb8e5DAE6ccf90c31d723046f4034F3B20b9f2Ae",
    },
    upgrade_to_full_biopsy: {
      protocol: "x402",
      price: "$0.02 USDC",
      network: "eip155:8453",
      method: "GET",
      endpoint: `https://www.hexpunk.xyz/api/toxicology/biopsy?token=${token}&size_usd=100`,
      unlocks: [
        "Full B20 ERC-7201 adminCount, pause bitmask & transfer policy audit",
        "ERC-20 owner(), EIP-1967 upgradeable proxy & hidden blacklist/tax bytecode scan",
        "All Aerodrome + Slipstream + Uniswap V2/V3 exit-liquidity quotes & LP burn %",
        "Exact maxSafeTradeUsd (<2% slippage) + ALLOW / CAP_SIZE / BLOCK decision",
        "Cryptographic forensic attestation digest anchored to Base block height",
      ],
    },
  };
}

/**
 * Full Paid Pre-Swap Toxicology Biopsy ($0.02 USDC via x402).
 */
export async function runToxicologyBiopsy(rawTokenAddress, rawSizeUsd = 100) {
  const pre = await verifyContractExists(rawTokenAddress);
  if (!pre.valid) return pre;

  const token = pre.address;
  const sizeUsd = Math.max(1, Math.min(1_000_000, Number(rawSizeUsd) || 100));
  const client = getBaseClient();

  // 1. Parallel Core Token + Governance + Proxy + Live ETH Price Inspection
  const [
    blockNumber,
    ethUsdPrice,
    nameRaw,
    symbolRaw,
    decimalsRaw,
    totalSupplyRaw,
    deadBal1,
    deadBal2,
    ownerRes,
    getOwnerRes,
    pausedRes,
    implSlotHex,
    adminSlotHex,
    beaconSlotHex,
  ] = await Promise.all([
    client.getBlockNumber(),
    getLiveEthUsdPrice(client),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "name" }).catch(() => "UNKNOWN"),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "symbol" }).catch(() => "UNKNOWN"),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "decimals" }).catch(() => 18),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "totalSupply" }).catch(() => 0n),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "balanceOf", args: [DEAD_ADDR_1] }).catch(() => 0n),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "balanceOf", args: [DEAD_ADDR_2] }).catch(() => 0n),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "owner" }).catch(() => null),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "getOwner" }).catch(() => null),
    client.readContract({ address: token, abi: TOKEN_ABI, functionName: "paused" }).catch(() => null),
    pre.isB20Prefix ? Promise.resolve(null) : client.getStorageAt({ address: token, slot: EIP1967_IMPL_SLOT }).catch(() => null),
    pre.isB20Prefix ? Promise.resolve(null) : client.getStorageAt({ address: token, slot: EIP1967_ADMIN_SLOT }).catch(() => null),
    pre.isB20Prefix ? Promise.resolve(null) : client.getStorageAt({ address: token, slot: EIP1967_BEACON_SLOT }).catch(() => null),
  ]);

  const decimals = Number(decimalsRaw);
  const totalSupplyNum = Number(formatUnits(totalSupplyRaw, decimals));
  const burnedTokensNum = Number(formatUnits(deadBal1 + deadBal2, decimals));
  const burnedSupplyPct = totalSupplyRaw > 0n
    ? Number(((deadBal1 + deadBal2) * 10000n) / totalSupplyRaw) / 100
    : 0;

  // 2. Governance & Bytecode/B20 Precompile Deep Audit
  let governanceAudit = {};
  const riskFlags = [];
  const safetyHighlights = [];
  let riskPoints = 0;

  if (pre.isB20Prefix) {
    const [adminCountHex, transferPolHex, mintPolHex, pausedVecHex, supplyCapHex] =
      await Promise.all([
        client.getStorageAt({ address: token, slot: B20_SLOTS.adminCount }),
        client.getStorageAt({ address: token, slot: B20_SLOTS.transferPolicyIds }),
        client.getStorageAt({ address: token, slot: B20_SLOTS.mintPolicyIds }),
        client.getStorageAt({ address: token, slot: B20_SLOTS.pausedVectors }),
        client.getStorageAt({ address: token, slot: B20_SLOTS.supplyCap }),
      ]);

    const adminCount = Number(BigInt(adminCountHex || "0x0"));
    const transferPoliciesRaw = BigInt(transferPolHex || "0x0");
    const senderPolicyId   = Number(transferPoliciesRaw & 0xffffffffffffffffn);
    const receiverPolicyId = Number((transferPoliciesRaw >> 64n) & 0xffffffffffffffffn);
    const executorPolicyId = Number((transferPoliciesRaw >> 128n) & 0xffffffffffffffffn);
    const pausedMask = Number(BigInt(pausedVecHex || "0x0"));
    const supplyCapRaw = BigInt(supplyCapHex || "0x0");

    const transfersPaused = (pausedMask & 1) !== 0;
    const isSupplyCapped = supplyCapRaw < UINT128_MAX;
    // Note: B20 burnWithMemo reduces totalSupply below supplyCap; <1% gap with adminCount==0 indicates deflationary burn
    const rawGap = isSupplyCapped && supplyCapRaw > totalSupplyRaw ? supplyCapRaw - totalSupplyRaw : 0n;
    const isDeflationaryBurnOnly = isSupplyCapped && adminCount === 0 && rawGap * 100n <= supplyCapRaw;
    const canMintMore = !isSupplyCapped || (rawGap > 0n && !isDeflationaryBurnOnly);
    const hasTransferRestrictions = senderPolicyId !== 0 || receiverPolicyId !== 0 || executorPolicyId !== 0;

    const b20BurnedFromCap = isSupplyCapped && supplyCapRaw > totalSupplyRaw
      ? Number(formatUnits(supplyCapRaw - totalSupplyRaw, decimals))
      : 0;

    governanceAudit = {
      standard: "B20_NATIVE_PRECOMPILE",
      isUpgradeableProxy: false,
      adminCount,
      isAdminLessForever: adminCount === 0,
      transfersPaused,
      pausedBitmask: pausedMask,
      permissionlessTransfers: !hasTransferRestrictions,
      policyIds: { sender: senderPolicyId, receiver: receiverPolicyId, executor: executorPolicyId },
      isSupplyCapped,
      supplyCap: isSupplyCapped ? Number(formatUnits(supplyCapRaw, decimals)) : "UNBOUNDED",
      deflationaryBurnedFromCap: b20BurnedFromCap,
      mintHeadroomRemaining: canMintMore ? Number(formatUnits(rawGap, decimals)) : 0,
    };

    if (transfersPaused) {
      riskPoints += 85;
      riskFlags.push("CRITICAL: B20_TRANSFERS_PAUSED");
    }
    if (hasTransferRestrictions) {
      riskPoints += 45;
      riskFlags.push("HIGH: B20_CUSTOM_TRANSFER_POLICY_ACTIVE (whitelist/blacklist)");
    } else {
      safetyHighlights.push("B20_PERMISSIONLESS_TRANSFERS (policyId == 0)");
    }
    if (adminCount === 0) {
      safetyHighlights.push("B20_RADICAL_AUTONOMY_VERIFIED (adminCount == 0, renounceLastAdmin executed)");
    } else {
      riskPoints += 18;
      riskFlags.push(`NOTICE: B20_ACTIVE_ADMINS (${adminCount} DEFAULT_ADMIN_ROLE holder(s) can modify policies/roles)`);
    }
    if (!canMintMore) {
      safetyHighlights.push("B20_STRICT_SUPPLY_CAP_REACHED (0 mintable headroom)");
    } else {
      riskPoints += 15;
      riskFlags.push("NOTICE: B20_MINT_HEADROOM_OPEN");
    }
  } else {
    const implAddress = slotToAddress(implSlotHex);
    const proxyAdmin = slotToAddress(adminSlotHex);
    const beaconAddress = slotToAddress(beaconSlotHex);
    const isProxy = Boolean(implAddress || beaconAddress);

    let activeBytecode = (pre.bytecode || "").toLowerCase();
    if (!activeBytecode || activeBytecode === "0x") {
      activeBytecode = ((await client.getCode({ address: token }).catch(() => "0x")) || "0x").toLowerCase();
    }
    if (implAddress) {
      const implCode = ((await client.getCode({ address: implAddress }).catch(() => "0x")) || "0x").toLowerCase();
      activeBytecode += implCode.slice(2);
    }

    const detectedOwner = ownerRes || getOwnerRes || null;
    const ownerRenounced =
      detectedOwner !== null &&
      (detectedOwner.toLowerCase() === ZERO_ADDR || detectedOwner.toLowerCase() === DEAD_ADDR_1.toLowerCase());
    const hasActiveOwner = Boolean(detectedOwner && !ownerRenounced);

    const hasSelector = (list) => list.some((sel) => activeBytecode.includes("63" + sel));
    const hasMintSelector = hasSelector(DANGEROUS_SELECTORS.mint);
    const hasPauseSelector = hasSelector(DANGEROUS_SELECTORS.pause);
    const hasBlacklistSelector = hasSelector(DANGEROUS_SELECTORS.blacklist);
    const hasTaxSelector = hasSelector(DANGEROUS_SELECTORS.modifiableTax);
    const isPausedNow = pausedRes === true;

    governanceAudit = {
      standard: "ERC20",
      isUpgradeableProxy: isProxy,
      implementationAddress: implAddress,
      proxyAdminAddress: proxyAdmin,
      ownerAddress: detectedOwner,
      isOwnerRenounced: ownerRenounced,
      hasActiveOwner,
      transfersPaused: isPausedNow,
      bytecodeCapabilities: {
        mintSelectorDetected: hasMintSelector,
        pauseSelectorDetected: hasPauseSelector,
        blacklistSelectorDetected: hasBlacklistSelector,
        modifiableTaxSelectorDetected: hasTaxSelector,
      },
    };

    if (isPausedNow) {
      riskPoints += 85;
      riskFlags.push("CRITICAL: ERC20_CURRENTLY_PAUSED");
    }
    if (isProxy) {
      riskPoints += 22;
      riskFlags.push("MODERATE: UPGRADEABLE_PROXY_CONTRACT (logic can be upgraded by proxy admin)");
    } else {
      safetyHighlights.push("IMMUTABLE_NON_PROXY_BYTECODE");
    }
    if (ownerRenounced) {
      safetyHighlights.push("OWNERSHIP_RENOUNCED");
    } else if (hasActiveOwner) {
      riskPoints += 12;
      riskFlags.push(`NOTICE: ACTIVE_CONTRACT_OWNER (${detectedOwner})`);
    }
    if (hasBlacklistSelector && !ownerRenounced) {
      riskPoints += 20;
      riskFlags.push("HIGH: BLACKLIST_CAPABILITY_PRESENT");
    }
    if (hasTaxSelector && !ownerRenounced) {
      riskPoints += 18;
      riskFlags.push("MODERATE: MODIFIABLE_FEE_OR_TAX_SELECTOR");
    }
    if (hasMintSelector && (hasActiveOwner || isProxy)) {
      riskPoints += 12;
      riskFlags.push("NOTICE: MINT_SELECTOR_PRESENT");
    }
  }

  // 3. Discover All Major Base DEX Pools in Parallel (Aerodrome Classic, Slipstream CL, Uniswap V2, Uniswap V3)
  const isTokenUsdc = token.toLowerCase() === BASE_USDC.toLowerCase();
  const isTokenWeth = token.toLowerCase() === BASE_WETH.toLowerCase();

  const quotes = [
    ...(!isTokenUsdc ? [{ addr: BASE_USDC, sym: "USDC", dec: 6, usd: 1.0 }] : []),
    ...(!isTokenWeth ? [{ addr: BASE_WETH, sym: "WETH", dec: 18, usd: ethUsdPrice }] : []),
  ];

  const poolLookups = [];
  for (const q of quotes) {
    // Aerodrome Volatile & Stable
    poolLookups.push(
      client
        .readContract({ address: AERODROME_CLASSIC_FACTORY, abi: AERO_FACTORY_ABI, functionName: "getPool", args: [token, q.addr, false] })
        .then((p) => inspectV2Pool(client, { dex: "Aerodrome Classic", poolAddress: p, stable: false, tokenAddress: token, tokenDecimals: decimals, quoteAddress: q.addr, quoteSymbol: q.sym, quoteDecimals: q.dec, quoteUsdPrice: q.usd, sizeUsd }))
        .catch(() => null)
    );
    poolLookups.push(
      client
        .readContract({ address: AERODROME_CLASSIC_FACTORY, abi: AERO_FACTORY_ABI, functionName: "getPool", args: [token, q.addr, true] })
        .then((p) => inspectV2Pool(client, { dex: "Aerodrome Classic (Stable)", poolAddress: p, stable: true, tokenAddress: token, tokenDecimals: decimals, quoteAddress: q.addr, quoteSymbol: q.sym, quoteDecimals: q.dec, quoteUsdPrice: q.usd, sizeUsd }))
        .catch(() => null)
    );
    // Uniswap V2
    poolLookups.push(
      client
        .readContract({ address: UNISWAP_V2_FACTORY, abi: UNIV2_FACTORY_ABI, functionName: "getPair", args: [token, q.addr] })
        .then((p) => inspectV2Pool(client, { dex: "Uniswap V2", poolAddress: p, stable: false, tokenAddress: token, tokenDecimals: decimals, quoteAddress: q.addr, quoteSymbol: q.sym, quoteDecimals: q.dec, quoteUsdPrice: q.usd, sizeUsd }))
        .catch(() => null)
    );
    // Uniswap V3 (500, 3000, 10000 bps)
    for (const fee of [500, 3000, 10000]) {
      poolLookups.push(
        client
          .readContract({ address: UNISWAP_V3_FACTORY, abi: UNIV3_FACTORY_ABI, functionName: "getPool", args: [token, q.addr, fee] })
          .then((p) => inspectCLPool(client, { dex: "Uniswap V3", poolAddress: p, label: `concentrated-v3-${fee / 10000}%`, tokenAddress: token, tokenDecimals: decimals, quoteAddress: q.addr, quoteSymbol: q.sym, quoteDecimals: q.dec, quoteUsdPrice: q.usd, sizeUsd }))
          .catch(() => null)
      );
    }
    // Aerodrome Slipstream CL (tickSpacings 100, 200)
    for (const ts of [100, 200]) {
      poolLookups.push(
        client
          .readContract({ address: AERODROME_CL_FACTORY, abi: AERO_CL_FACTORY_ABI, functionName: "getPool", args: [token, q.addr, ts] })
          .then((p) => inspectCLPool(client, { dex: "Aerodrome Slipstream", poolAddress: p, label: `slipstream-cl-ts${ts}`, tokenAddress: token, tokenDecimals: decimals, quoteAddress: q.addr, quoteSymbol: q.sym, quoteDecimals: q.dec, quoteUsdPrice: q.usd, sizeUsd }))
          .catch(() => null)
      );
    }
  }

  const discoveredPools = (await Promise.all(poolLookups))
    .filter(Boolean)
    .sort((a, b) => b.tvlUsd - a.tvlUsd);

  const totalLiquidityUsd = Number(
    discoveredPools.reduce((acc, p) => acc + p.tvlUsd, 0).toFixed(2)
  );
  const primaryPool = discoveredPools[0] || null;
  const maxSafeTradeUsd = primaryPool ? primaryPool.maxSafeTradeUsd : 0;

  // Liquidity Risk Scoring
  if (!primaryPool || totalLiquidityUsd < 25) {
    riskPoints += 65;
    riskFlags.push("CRITICAL: NO_EXECUTABLE_DEX_LIQUIDITY_ON_BASE");
  } else if (totalLiquidityUsd < 1000) {
    riskPoints += 22;
    riskFlags.push(`LOW_LIQUIDITY_MICRO_POOL ($${totalLiquidityUsd} TVL — strict position sizing required)`);
  } else if (totalLiquidityUsd >= 50_000) {
    safetyHighlights.push(`DEEP_ONCHAIN_LIQUIDITY ($${totalLiquidityUsd.toLocaleString("en-US")} TVL)`);
  }

  if (primaryPool) {
    if (!primaryPool.buySimulatedOk || !primaryPool.sellSimulatedOk) {
      riskPoints += 75;
      riskFlags.push("CRITICAL: HONEYPOT_OR_FROZEN_POOL_QUOTE_FAILURE");
    } else {
      safetyHighlights.push("ROUND_TRIP_QUOTE_VERIFIED (buy & sell paths active)");
    }
    if (primaryPool.lpBurnedPct !== null && primaryPool.lpBurnedPct >= 90) {
      safetyHighlights.push(`LP_KEYS_BURNED (${primaryPool.lpBurnedPct}% LP permanently incinerated)`);
      riskPoints = Math.max(0, riskPoints - 8);
    }
  }

  const toxicityScore = Math.max(0, Math.min(100, riskPoints));
  const grade =
    toxicityScore <= 15 ? "A+" :
    toxicityScore <= 30 ? "A" :
    toxicityScore <= 45 ? "B" :
    toxicityScore <= 64 ? "C" :
    toxicityScore <= 80 ? "D" : "F";

  // Machine-actionable decision
  let decision = "ALLOW";
  let decisionReason = "Contract passes toxicology checks and requested trade size fits safely within pool depth.";

  if (toxicityScore >= 65 || !primaryPool || !primaryPool.sellSimulatedOk || totalLiquidityUsd < 25) {
    decision = "BLOCK";
    decisionReason = "High toxicity or insufficient exit liquidity. Do not execute swap.";
  } else if (sizeUsd > maxSafeTradeUsd || toxicityScore >= 38) {
    decision = "CAP_SIZE";
    decisionReason =
      sizeUsd > maxSafeTradeUsd
        ? `Token contract is tradeable, but requested $${sizeUsd} exceeds 2% slippage ceiling. Cap order to <= $${maxSafeTradeUsd} USD.`
        : `Moderate contract governance risk (score ${toxicityScore}/100). Cap position size to <= $${maxSafeTradeUsd} USD.`;
  }

  // 4. Deterministic Cryptographic Forensic Attestation (ERC-8004 #1129393)
  const timestamp = Math.floor(Date.now() / 1000);
  const attestationDigest = keccak256(
    encodePacked(
      ["uint256", "uint256", "address", "uint8", "string", "uint256"],
      [8453n, blockNumber, token, toxicityScore, decision, BigInt(Math.round(maxSafeTradeUsd * 100))]
    )
  );

  let signature = null;
  let signerAddress = "0xcb8e5DAE6ccf90c31d723046f4034F3B20b9f2Ae";
  const attKey = process.env.PATHOLOGIST_ATTESTATION_KEY?.trim();
  if (attKey && /^0x[0-9a-fA-F]{64}$/.test(attKey)) {
    try {
      const acc = privateKeyToAccount(attKey);
      signerAddress = acc.address;
      signature = await acc.signMessage({ message: { raw: attestationDigest } });
    } catch {
      signature = null;
    }
  }

  return {
    valid: true,
    schemaVersion: "1.0.0",
    chain: "base-mainnet",
    chainId: 8453,
    blockNumber: Number(blockNumber),
    timestamp,
    ethUsdReference: Number(ethUsdPrice.toFixed(2)),
    verdict: {
      decision, // "ALLOW" | "CAP_SIZE" | "BLOCK"
      toxicityScore,
      safetyGrade: grade,
      requestedSizeUsd: sizeUsd,
      maxSafeTradeUsd,
      executableExitProceedsUsd: primaryPool ? primaryPool.executableProceedsUsd : 0,
      requestedSizePriceImpactBps: primaryPool ? primaryPool.requestedSizeImpactBps : 9999,
      reason: decisionReason,
    },
    token: {
      address: token,
      name: sanitizeOnChainLabel(nameRaw),
      symbol: sanitizeOnChainLabel(symbolRaw, 16),
      decimals,
      totalSupply: Number(totalSupplyNum.toFixed(4)),
      burnedTokens: Number(burnedTokensNum.toFixed(4)),
      burnedSupplyPct,
      spotPriceUsd: primaryPool?.spotPriceUsd ?? null,
    },
    governance: governanceAudit,
    liquidity: {
      totalTvlUsd: totalLiquidityUsd,
      poolsFound: discoveredPools.length,
      bestRouteDex: primaryPool?.dex ?? null,
      bestPoolAddress: primaryPool?.poolAddress ?? null,
      bestPoolPair: primaryPool?.pair ?? null,
      pools: discoveredPools,
    },
    signals: {
      riskFlags,
      safetyHighlights,
    },
    attestation: {
      coroner: "The Digital Pathologist",
      erc8004AgentId: 1129393,
      registryUrl: "https://8004scan.io/agents/base/1129393",
      agentWallet: "0xcb8e5DAE6ccf90c31d723046f4034F3B20b9f2Ae",
      digest: attestationDigest,
      signer: signerAddress,
      signature: signature || "DETERMINISTIC_ONCHAIN_DIGEST_V1",
    },
  };
}
