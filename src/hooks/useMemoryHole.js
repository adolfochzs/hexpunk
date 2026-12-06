import { useState, useCallback } from "react";
import { useWriteContract, useWaitForTransactionReceipt, usePublicClient } from "wagmi";
import { parseUnits } from "viem";

// ─── Contract addresses ────────────────────────────────────────────────────────
const TOKEN_ADDR       = "0xb20000000000000000000024A9Cd928Ff6277db8";
const MEMORY_HOLE_ADDR = "0x31605c0d4729B82D7C61039ccab06b53278d7E6E";

// ─── Minimal ABIs ──────────────────────────────────────────────────────────────
const ERC20_ABI = [
  {
    name: "approve",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount",  type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
];

const MEMORY_HOLE_ABI = [
  {
    name: "castIntoTheVoid",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "amount",  type: "uint256" },
      { name: "epitaph", type: "bytes32" },
    ],
    outputs: [],
  },
];

const _textEncoder = new TextEncoder();

export function utf8ByteLength(str) {
  return _textEncoder.encode(str || "").length;
}

export function truncateUtf8Bytes(str, maxBytes = 32) {
  let out = "";
  let used = 0;
  for (const ch of str || "") {
    const len = _textEncoder.encode(ch).length;
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

/**
 * Convert a UTF-8 string (max 32 UTF-8 bytes) to a 0x-prefixed bytes32 hex string.
 * Safely truncates multi-byte characters (accents, emojis) so padded.set() never throws RangeError.
 */
function stringToBytes32(str) {
  const safeStr = truncateUtf8Bytes(str, 32);
  const bytes = _textEncoder.encode(safeStr);
  const padded = new Uint8Array(32); // zero-padded 32-byte array
  padded.set(bytes);
  return ("0x" + Array.from(padded).map((b) => b.toString(16).padStart(2, "0")).join(""));
}

/**
 * useMemoryHole — Manages the two-step burn ritual:
 *   Step 1: approve(MEMORY_HOLE_ADDR, amount) on the HEXPUNK token
 *   Step 2: castIntoTheVoid(amount, epitaph) on the MemoryHole contract
 *
 * States: "idle" → "approving" → "approved" → "burning" → "done" | "error"
 */
export function useMemoryHole() {
  const [step, setStep]     = useState("idle"); // idle | approving | approved | burning | done | error
  const [txHash, setTxHash] = useState(null);
  const [burnTxHash, setBurnTxHash] = useState(null);
  const [errorMsg, setErrorMsg]     = useState(null);

  const { writeContractAsync } = useWriteContract();
  const publicClient = usePublicClient();

  // Watch for the burn tx confirmation
  const { isLoading: isBurnPending, isSuccess: isBurnConfirmed } =
    useWaitForTransactionReceipt({ hash: burnTxHash });

  const reset = useCallback(() => {
    setStep("idle");
    setTxHash(null);
    setBurnTxHash(null);
    setErrorMsg(null);
  }, []);

  /**
   * Execute the full ritual: approve → castIntoTheVoid
   * @param {string} amountStr - Amount in HEXPUNK tokens (e.g. "500")
   * @param {string} epitaphStr - Epitaph message (max 32 chars)
   */
  const sacrifice = useCallback(
    async (amountStr, epitaphStr) => {
      setErrorMsg(null);

      try {
        const amount  = parseUnits(amountStr, 18);
        const epitaph = stringToBytes32(epitaphStr);

        // ── Step 1: Approve & wait for on-chain confirmation ─────────────────
        setStep("approving");
        const approveTx = await writeContractAsync({
          address: TOKEN_ADDR,
          abi: ERC20_ABI,
          functionName: "approve",
          args: [MEMORY_HOLE_ADDR, amount],
        });
        setTxHash(approveTx);

        if (publicClient) {
          const approveReceipt = await publicClient.waitForTransactionReceipt({ hash: approveTx });
          if (approveReceipt.status !== "success") {
            throw new Error("Approval transaction reverted on-chain.");
          }
        } else {
          await new Promise((r) => setTimeout(r, 2500));
        }

        // ── Step 2: castIntoTheVoid & wait for confirmation ──────────────────
        setStep("approved");
        setStep("burning");
        const burnTx = await writeContractAsync({
          address: MEMORY_HOLE_ADDR,
          abi: MEMORY_HOLE_ABI,
          functionName: "castIntoTheVoid",
          args: [amount, epitaph],
        });
        setBurnTxHash(burnTx);

        if (publicClient) {
          const burnReceipt = await publicClient.waitForTransactionReceipt({ hash: burnTx });
          if (burnReceipt.status !== "success") {
            throw new Error("Sacrifice transaction reverted on-chain.");
          }
        }
        setStep("done");
      } catch (e) {
        // User rejected or tx failed
        const msg = e?.shortMessage || e?.message || "Transaction failed";
        setErrorMsg(msg);
        setStep("error");
      }
    },
    [writeContractAsync, publicClient]
  );

  return {
    step,
    txHash,
    burnTxHash,
    isBurnPending,
    isBurnConfirmed,
    errorMsg,
    sacrifice,
    reset,
  };
}
