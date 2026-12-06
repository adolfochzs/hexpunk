/**
 * useChainData.js
 * Reconstructs the complete + real-time on-chain state of the $HEXPUNK organism on Base Mainnet.
 *
 * Architecture (Zero-Lag, Cloudflare-Proof):
 *   1. Immutable Genesis -> Block #62819289 checkpoint (`historicalCheckpoint.js`) guarantees
 *      instant rendering of all historical scars, burns, transmissions, and the Day 90 seal,
 *      even when third-party block explorers (Blockscout/Basescan) throttle or challenge with 403.
 *   2. Direct Base Mainnet RPC (`eth_getLogs` via Coinbase CDP RPC, up to 99,999 blocks per chunk)
 *      scans all blocks after CHECKPOINT_BLOCK in real time with 0-second indexer delay, so newly
 *      minted scars (`transferWithMemo`), sacrifices (`burnWithMemo`), and broadcasts (`announce`)
 *      appear immediately upon block confirmation.
 *   3. Deduplicates all events by `txHash-logIndex` and polls every 45s + supports manual `refresh()`.
 */

import { createPublicClient, http, fallback, decodeAbiParameters } from "viem";
import { base } from "viem/chains";
import { useState, useEffect, useCallback, useRef } from "react";
import {
  CHECKPOINT_BLOCK,
  DAY90_SEAL_RECORD,
  HISTORICAL_EVENTS,
} from "../data/historicalCheckpoint";

// ─── Constants ────────────────────────────────────────────────────────────────
const HEXPUNK_ADDRESS     = "0xb20000000000000000000024A9Cd928Ff6277db8";
const DEAD_ADDRESS        = "0x000000000000000000000000000000000000dEaD";
const MEMORY_HOLE_ADDRESS = "0x31605c0d4729b82d7c61039ccab06b53278d7e6e";
const ADMIN_ZERO_ADDRESS  = "0xeb3a5c6bac50d63e09c7bd894e9cbe5f3586cbb6";
const INITIAL_SUPPLY      = 3_000_000n * 10n ** 18n;
const DECIMALS            = 18n;

// Event topic0 signatures
const MEMO_TOPIC0          = "0x6989f5818dcfd11f8cd53b27c94cec33dae1589735f03e639cba54553a1825e8";
const ANNOUNCEMENT_TOPIC0  = "0xccebf8218a62875909564adef86a6f4df81503cb617221e793357d62f8e813f7";
const MAX_LOG_BLOCK_SPAN   = 99_999; // CDP RPC max range is 100,000 blocks (~55 hours per call)

// ─── RPC endpoints ────────────────────────────────────────────────────────────
const CDP_RPC      = import.meta.env.VITE_CDP_RPC_URL || "";
const ALCHEMY_KEY  = import.meta.env.VITE_ALCHEMY_KEY || "";
const ALCHEMY_RPC  = ALCHEMY_KEY
  ? `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`
  : null;
const PRIMARY_RPC  = CDP_RPC || ALCHEMY_RPC || "https://mainnet.base.org";

const client = createPublicClient({
  chain: base,
  transport: fallback([
    ...(CDP_RPC ? [http(CDP_RPC)] : []),
    ...(ALCHEMY_RPC ? [http(ALCHEMY_RPC)] : []),
    http("https://mainnet.base.org"),
  ]),
});

const STATS_ABI = [
  {
    name: "totalSupply",
    type: "function",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
  },
  {
    name: "balanceOf",
    type: "function",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
  },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

function decodeBytes32(hex) {
  try {
    const raw = hex.startsWith("0x") ? hex.slice(2) : hex;
    const trimmed = raw.replace(/00+$/, "");
    if (!trimmed) return "";
    const bytes = new Uint8Array(
      trimmed.match(/.{1,2}/g).map((b) => parseInt(b, 16))
    );
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes).trim();
  } catch {
    return hex;
  }
}

function shortAddr(addrOrTopic) {
  if (!addrOrTopic) return "0x???";
  const addr = "0x" + addrOrTopic.slice(-40);
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

function formatTokens(raw) {
  const whole = raw / 10n ** DECIMALS;
  return Number(whole).toLocaleString("en-US");
}

function parseHexInt(val) {
  if (val == null) return 0;
  if (typeof val === "number") return val;
  if (typeof val === "bigint") return Number(val);
  if (typeof val === "string") {
    return val.startsWith("0x") ? parseInt(val, 16) : Number(val);
  }
  return 0;
}

function timeAgo(unixSeconds) {
  if (!unixSeconds) return "?";
  const diff = Math.floor(Date.now() / 1000) - unixSeconds;
  if (diff < 60)    return `${Math.max(1, diff)}s ago`;
  if (diff < 3600)  return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// ─── Direct RPC Log Scanner (Zero Indexer Delay) ─────────────────────────────
async function fetchLiveLogsChunk(fromBlock, toBlock) {
  const res = await fetch(PRIMARY_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: fromBlock,
      method: "eth_getLogs",
      params: [
        {
          address: HEXPUNK_ADDRESS,
          topics: [[MEMO_TOPIC0, ANNOUNCEMENT_TOPIC0]],
          fromBlock: "0x" + fromBlock.toString(16),
          toBlock: "0x" + toBlock.toString(16),
        },
      ],
    }),
  });
  const json = await res.json();
  if (!Array.isArray(json.result)) {
    throw new Error(json.error?.message || "RPC eth_getLogs error");
  }
  return json.result;
}

async function fetchBlockscoutLogsRange(topic0, fromBlock, toBlock) {
  const baseUrl = "https://base.blockscout.com/api";
  const params = new URLSearchParams({
    module: "logs",
    action: "getLogs",
    address: HEXPUNK_ADDRESS,
    topic0,
    fromBlock: String(fromBlock),
    toBlock: String(toBlock),
    page: "1",
    offset: "1000",
  });
  const res = await fetch(`${baseUrl}?${params}`);
  if (!res.ok) throw new Error(`Explorer HTTP ${res.status}`);
  const json = await res.json();
  if (json.status === "1" && Array.isArray(json.result)) return json.result;
  return [];
}

/**
 * Fetches all new Memo + Announcement logs strictly after `CHECKPOINT_BLOCK`.
 * Always queries the latest `MAX_LOG_BLOCK_SPAN` blocks directly from Base RPC
 * so new transactions appear instantaneously without waiting for explorers.
 */
async function fetchLogsAfterCheckpoint(latestBlock) {
  const startBlock = CHECKPOINT_BLOCK + 1;
  if (latestBlock < startBlock) return [];

  const totalSpan = latestBlock - startBlock;
  const rawLogs = [];

  // If <= 600,000 blocks (~14 days), scan directly via RPC in clean chunks (<= 6 calls)
  if (totalSpan <= MAX_LOG_BLOCK_SPAN * 6) {
    const ranges = [];
    for (let b = startBlock; b <= latestBlock; b += MAX_LOG_BLOCK_SPAN + 1) {
      ranges.push([b, Math.min(b + MAX_LOG_BLOCK_SPAN, latestBlock)]);
    }
    const results = await Promise.allSettled(
      ranges.map(([f, t]) => fetchLiveLogsChunk(f, t))
    );
    for (const r of results) {
      if (r.status === "fulfilled") rawLogs.push(...r.value);
    }
    return rawLogs;
  }

  // For spans > 14 days in the future:
  //   - Always fetch the latest ~55h directly from live RPC (0s lag)
  //   - Fetch older intermediate gap via explorer, with chunked RPC fallback if explorer 403s
  const liveWindowStart = Math.max(startBlock, latestBlock - MAX_LOG_BLOCK_SPAN);
  const gapEnd = liveWindowStart - 1;

  const livePromise = fetchLiveLogsChunk(liveWindowStart, latestBlock).catch(() => []);

  let gapLogs = [];
  if (gapEnd >= startBlock) {
    try {
      const [mGap, aGap] = await Promise.all([
        fetchBlockscoutLogsRange(MEMO_TOPIC0, startBlock, gapEnd),
        fetchBlockscoutLogsRange(ANNOUNCEMENT_TOPIC0, startBlock, gapEnd),
      ]);
      gapLogs = [...mGap, ...aGap];
    } catch {
      // Fallback: scan gap via RPC in small batches
      const ranges = [];
      for (let b = startBlock; b <= gapEnd; b += MAX_LOG_BLOCK_SPAN + 1) {
        ranges.push([b, Math.min(b + MAX_LOG_BLOCK_SPAN, gapEnd)]);
      }
      for (let i = 0; i < ranges.length; i += 5) {
        const batch = ranges.slice(i, i + 5);
        const res = await Promise.allSettled(
          batch.map(([f, t]) => fetchLiveLogsChunk(f, t))
        );
        for (const r of res) {
          if (r.status === "fulfilled") gapLogs.push(...r.value);
        }
      }
    }
  }

  const liveLogs = await livePromise;
  return [...gapLogs, ...liveLogs];
}

function normalizeRawLog(log) {
  const topic0 = (log.topics?.[0] || "").toLowerCase();
  const caller = ("0x" + (log.topics?.[1] || "").slice(-40)).toLowerCase();
  const blockNumber = parseHexInt(log.blockNumber);
  const timestamp = parseHexInt(log.blockTimestamp ?? log.timeStamp);
  const logIndex = parseHexInt(log.logIndex);
  const uid = `${(log.transactionHash || "").toLowerCase()}-${logIndex}`;

  if (topic0 === MEMO_TOPIC0) {
    return {
      uid,
      kind: "memo",
      type: caller === MEMORY_HOLE_ADDRESS ? "burn" : "memo",
      caller,
      memo: decodeBytes32(log.topics?.[2] ?? ""),
      txHash: log.transactionHash,
      blockNumber,
      timestamp,
    };
  }

  if (topic0 === ANNOUNCEMENT_TOPIC0) {
    let id = "";
    let description = "";
    let uri = "";
    try {
      const decoded = decodeAbiParameters(
        [{ type: "string" }, { type: "string" }, { type: "string" }],
        log.data
      );
      id = decoded[0];
      description = decoded[1];
      uri = decoded[2];
    } catch (e) {
      console.warn("[useChainData] Failed to decode Announcement data:", e);
    }
    return {
      uid,
      kind: "announcement",
      type: "voice",
      caller,
      id,
      description,
      uri,
      txHash: log.transactionHash,
      blockNumber,
      timestamp,
    };
  }

  return null;
}

function buildDisplayFeed(mergedRecords) {
  // Include the permanent Day 90 Radical Autonomy seal record
  const sealItem = {
    uid: `${DAY90_SEAL_RECORD.renounceAdminTx.toLowerCase()}-seal`,
    kind: "seal",
    type: "sealed",
    from: shortAddr(ADMIN_ZERO_ADDRESS),
    caller: ADMIN_ZERO_ADDRESS,
    memo: "DEFAULT_ADMIN_ROLE RENOUNCED — 100% OWNERLESS",
    txHash: DAY90_SEAL_RECORD.renounceAdminTx,
    blockNumber: DAY90_SEAL_RECORD.blockNumber,
    timestamp: DAY90_SEAL_RECORD.timestamp,
    timeAgo: timeAgo(DAY90_SEAL_RECORD.timestamp),
  };

  const formatted = mergedRecords.map((ev) => ({
    ...ev,
    from: shortAddr(ev.caller),
    timeAgo: ev.timestamp ? timeAgo(ev.timestamp) : "recent",
  }));

  const combined = [...formatted, sealItem].sort((a, b) => {
    if (b.blockNumber !== a.blockNumber) return b.blockNumber - a.blockNumber;
    return (b.timestamp || 0) - (a.timestamp || 0);
  });

  return combined;
}

// ─── Module-level cache (short 20s TTL for snappy tab switches) ──────────────
let _cachedLiveLogs = null;
let _lastFetchTime  = 0;
const CACHE_TTL_MS  = 20 * 1000;

export function useChainData(refreshMs = 45 * 1000) {
  // Hydrate immediately from verified checkpoint so feed is never blank
  const initialRecords = HISTORICAL_EVENTS;
  const initialMemos = initialRecords.filter((e) => e.kind === "memo");
  const initialAnns = initialRecords.filter((e) => e.kind === "announcement");
  const initialCustodians = new Set(initialMemos.map((m) => m.caller)).size;

  const [data, setData] = useState(() => ({
    events: buildDisplayFeed(initialRecords),
    scars: buildDisplayFeed(initialRecords),
    totalScars: initialMemos.length,
    totalAnnouncements: initialAnns.length,
    burnedFragments: "—",
    activeCustodians: initialCustodians,
    loading: false,
    syncing: true,
    lastSyncedAt: null,
    error: null,
  }));

  const mountedRef = useRef(true);

  const poll = useCallback(async (force = false) => {
    if (!mountedRef.current) return;
    setData((prev) => ({ ...prev, syncing: true }));

    try {
      const now = Date.now();

      // 1. Live block number + supply + dead balance in parallel
      const [blockRes, supplyResult, deadResult] = await Promise.allSettled([
        client.getBlockNumber(),
        client.readContract({
          address: HEXPUNK_ADDRESS,
          abi: STATS_ABI,
          functionName: "totalSupply",
        }),
        client.readContract({
          address: HEXPUNK_ADDRESS,
          abi: STATS_ABI,
          functionName: "balanceOf",
          args: [DEAD_ADDRESS],
        }),
      ]);

      const latestBlock =
        blockRes.status === "fulfilled" ? Number(blockRes.value) : CHECKPOINT_BLOCK;

      if (force || !_cachedLiveLogs || now - _lastFetchTime > CACHE_TTL_MS) {
        const freshRaw = await fetchLogsAfterCheckpoint(latestBlock);
        const parsedFresh = freshRaw.map(normalizeRawLog).filter(Boolean);
        _cachedLiveLogs = parsedFresh;
        _lastFetchTime = now;
      }

      const liveRecords = _cachedLiveLogs || [];

      // Deduplicate checkpoint + live records by uid (txHash-logIndex)
      const byUid = new Map();
      for (const item of HISTORICAL_EVENTS) {
        byUid.set(item.uid, item);
      }
      for (const item of liveRecords) {
        byUid.set(item.uid, item);
      }

      const allRecords = Array.from(byUid.values());
      const memoRecords = allRecords.filter((e) => e.kind === "memo");
      const annRecords = allRecords.filter((e) => e.kind === "announcement");

      const currentSupply =
        supplyResult.status === "fulfilled" ? supplyResult.value : INITIAL_SUPPLY;
      const deadBalance =
        deadResult.status === "fulfilled" ? deadResult.value : 0n;
      const burnedRaw =
        (INITIAL_SUPPLY > currentSupply ? INITIAL_SUPPLY - currentSupply : 0n) +
        deadBalance;

      const activeCustodians = new Set(
        memoRecords.map((m) => m.caller?.toLowerCase()).filter(Boolean)
      ).size;

      const displayFeed = buildDisplayFeed(allRecords);

      if (mountedRef.current) {
        setData({
          events: displayFeed,
          scars: displayFeed,
          totalScars: memoRecords.length,
          totalAnnouncements: annRecords.length,
          burnedFragments: formatTokens(burnedRaw),
          activeCustodians,
          loading: false,
          syncing: false,
          lastSyncedAt: new Date(),
          error: null,
        });
      }
    } catch (err) {
      console.error("[useChainData]", err);
      if (mountedRef.current) {
        setData((prev) => ({
          ...prev,
          loading: false,
          syncing: false,
          error: null, // Keep checkpoint + previous state visible
        }));
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    poll(false);

    const onVisible = () => {
      if (mountedRef.current && document.visibilityState === "visible") {
        poll(true);
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    let timer;
    if (refreshMs > 0) {
      timer = setInterval(() => {
        if (mountedRef.current) poll(false);
      }, refreshMs);
    }

    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll, refreshMs]);

  const refresh = useCallback(() => poll(true), [poll]);

  return { ...data, refresh };
}
