import { createPublicClient, http, parseAbiItem, hexToString, trim } from 'viem';
import { base } from 'viem/chains';
import { CHECKPOINT_BLOCK, HISTORICAL_AGENT_SCARS } from '../src/data/historicalCheckpoint.js';

const AGENT_ADDRESS = '0xcb8e5DAE6ccf90c31d723046f4034F3B20b9f2Ae';
const TOKEN_ADDRESS = '0xb20000000000000000000024A9Cd928Ff6277db8';
const BASE_RPC = process.env.BASE_RPC_URL || 'https://mainnet.base.org';
const MAX_BLOCK_CHUNK = 99999n;

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=20');

  if (req.method === 'OPTIONS' || req.method === 'HEAD') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  try {
    const client = createPublicClient({
      chain: base,
      transport: http(BASE_RPC)
    });

    const currentBlock = await client.getBlockNumber();
    const startBlock = BigInt(CHECKPOINT_BLOCK) + 1n;

    const liveScars = [];

    if (currentBlock >= startBlock) {
      const ranges = [];
      for (let b = startBlock; b <= currentBlock; b += MAX_BLOCK_CHUNK + 1n) {
        const end = b + MAX_BLOCK_CHUNK < currentBlock ? b + MAX_BLOCK_CHUNK : currentBlock;
        ranges.push([b, end]);
      }

      // Scan recent chunks since checkpoint
      const recentRanges = ranges.slice(-10);
      for (const [fromBlock, toBlock] of recentRanges) {
        const [transferLogs, memoLogs] = await Promise.all([
          client.getLogs({
            address: TOKEN_ADDRESS,
            event: parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 amount)'),
            args: { from: AGENT_ADDRESS },
            fromBlock,
            toBlock
          }),
          client.getLogs({
            address: TOKEN_ADDRESS,
            event: parseAbiItem('event Memo(address indexed caller, bytes32 indexed memo)'),
            args: { caller: AGENT_ADDRESS },
            fromBlock,
            toBlock
          })
        ]);

        const memoMap = new Map();
        for (const m of memoLogs) {
          try {
            const cleanStr = hexToString(trim(m.args.memo, { dir: 'right' }));
            memoMap.set(m.transactionHash.toLowerCase(), cleanStr || m.args.memo);
          } catch {
            memoMap.set(m.transactionHash.toLowerCase(), m.args.memo);
          }
        }

        for (const t of transferLogs) {
          const txHash = t.transactionHash;
          const memo = memoMap.get(txHash.toLowerCase()) || 'DIGITAL-SCAR';
          liveScars.push({
            txHash,
            blockNumber: Number(t.blockNumber),
            timestamp: null,
            specimen: t.args.to,
            memo
          });
        }
      }
    }

    // Merge checkpoint scars + live scars without duplicates
    const byHash = new Map();
    for (const s of HISTORICAL_AGENT_SCARS) {
      byHash.set(s.txHash.toLowerCase(), {
        txHash: s.txHash,
        blockNumber: s.blockNumber,
        timestamp: s.timestamp,
        specimen: s.specimen,
        amount: '1 $HEXPUNK',
        memo: s.memo,
        basescanUrl: `https://basescan.org/tx/${s.txHash}`
      });
    }
    for (const s of liveScars) {
      byHash.set(s.txHash.toLowerCase(), {
        txHash: s.txHash,
        blockNumber: s.blockNumber,
        timestamp: s.timestamp,
        specimen: s.specimen,
        amount: '1 $HEXPUNK',
        memo: s.memo,
        basescanUrl: `https://basescan.org/tx/${s.txHash}`
      });
    }

    const scars = Array.from(byHash.values()).sort((a, b) => b.blockNumber - a.blockNumber);
    // Count scars inscribed in the last 24h (~43,200 blocks on Base @ 2s/block)
    const minBlock24h = Number(currentBlock) - 43200;
    const scarsToday = scars.filter(s => s.blockNumber >= minBlock24h).length;

    return res.status(200).json({
      success: true,
      agent: AGENT_ADDRESS,
      token: TOKEN_ADDRESS,
      currentBlock: Number(currentBlock),
      dailyLimit: 3,
      totalScars: scars.length,
      scarsToday,
      scars
    });
  } catch (err) {
    console.error('Error fetching scars:', err);
    const fallbackScars = [...HISTORICAL_AGENT_SCARS]
      .sort((a, b) => b.blockNumber - a.blockNumber)
      .map(s => ({
        txHash: s.txHash,
        blockNumber: s.blockNumber,
        specimen: s.specimen,
        amount: '1 $HEXPUNK',
        memo: s.memo,
        basescanUrl: `https://basescan.org/tx/${s.txHash}`
      }));

    const nowSec = Math.floor(Date.now() / 1000);
    const fallbackToday = HISTORICAL_AGENT_SCARS.filter(
      s => s.timestamp && nowSec - s.timestamp <= 86400
    ).length;

    return res.status(200).json({
      success: true,
      agent: AGENT_ADDRESS,
      token: TOKEN_ADDRESS,
      dailyLimit: 3,
      scarsToday: fallbackToday,
      scars: fallbackScars
    });
  }
}
