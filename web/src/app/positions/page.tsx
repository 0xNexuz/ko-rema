"use client";

import { useCallback, useEffect, useState } from "react";
import { ethers } from "ethers";
import { RefreshCw } from "lucide-react";
import { EnrichedPosition, ERC20_MINIMAL_ABI, LOAN_BOOK_ABI } from "@ko-rema/shared";
import { fetchPositions } from "@/lib/api";
import { useWallet } from "@/components/WalletProvider";

export default function PositionsPage() {
  const { address, signer, connectHashPack } = useWallet();
  const [positions, setPositions] = useState<EnrichedPosition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [repayingId, setRepayingId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPositions();
      setPositions(res.positions);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function handleRepayOnChain(pos: EnrichedPosition) {
    if (!signer || !address) {
      await connectHashPack();
      return;
    }
    const loanBookAddress = process.env.NEXT_PUBLIC_LOANBOOK_ADDRESS || "";
    if (!loanBookAddress) {
      setError("NEXT_PUBLIC_LOANBOOK_ADDRESS is not configured.");
      return;
    }

    setRepayingId(pos.loanId);
    setError(null);
    try {
      const loanBook = new ethers.Contract(loanBookAddress, LOAN_BOOK_ABI, signer);
      const usdcAddr: string = await loanBook.usdc();
      const [, , totalDue]: [bigint, bigint, bigint] = await loanBook.getTotalDebt(pos.loanId);

      const usdc = new ethers.Contract(usdcAddr, ERC20_MINIMAL_ABI, signer);
      const approveAmount = totalDue + 5_000n;
      const allowance: bigint = await usdc.allowance(address, loanBookAddress);
      if (allowance < approveAmount) {
        await (await usdc.approve(loanBookAddress, approveAmount)).wait();
      }
      await (await loanBook.repayLoan(pos.loanId)).wait();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRepayingId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-white">Live On-Chain Positions</h1>
          <p className="mt-1 text-sm text-slate-400">
            Repriced continuously by Loop 2 against real SaucerSwap V2/V3 exit liquidity.
          </p>
        </div>
        <button
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-panel px-3 py-1.5 text-xs text-slate-300 hover:text-white"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          {error}
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-hairline bg-panel">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-hairline bg-panelElevated text-xs uppercase tracking-wider text-slate-400">
            <tr>
              <th className="px-4 py-3">Loan</th>
              <th className="px-4 py-3">Collateral</th>
              <th className="px-4 py-3">Debt (USDC)</th>
              <th className="px-4 py-3">Oracle vs Exit Value</th>
              <th className="px-4 py-3">Exit Health</th>
              <th className="px-4 py-3">HCS Proof</th>
              <th className="px-4 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline">
            {loading && positions.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                  Loading on-chain LoanBook positions...
                </td>
              </tr>
            ) : positions.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                  No on-chain loans found on LoanBook.sol yet.
                </td>
              </tr>
            ) : (
              positions.map((pos) => (
                <tr key={pos.loanId} className="hover:bg-panelElevated/40">
                  <td className="px-4 py-3.5">
                    <div className="font-mono font-medium text-white">#{pos.loanId}</div>
                    <span className="mt-0.5 inline-block rounded bg-panelElevated px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                      {pos.status}
                    </span>
                  </td>
                  <td className="px-4 py-3.5 font-mono tabular-nums text-slate-200">
                    {pos.collateralAmount.toLocaleString()} {pos.collateralSymbol}
                  </td>
                  <td className="px-4 py-3.5 font-mono tabular-nums text-white">
                    ${pos.totalDebtUsdc.toFixed(2)}
                  </td>
                  <td className="px-4 py-3.5 font-mono tabular-nums">
                    <div className="text-emerald-400">${pos.exitValueUsdc.toFixed(2)} exit</div>
                    <div className="text-[11px] text-slate-500">
                      ${pos.oracleValueUsdc.toFixed(2)} oracle ({(pos.haircutBps / 100).toFixed(2)}%
                      haircut)
                    </div>
                  </td>
                  <td className="px-4 py-3.5 font-mono tabular-nums">
                    {pos.status === "ACTIVE" ? (
                      <span
                        className={`font-semibold ${
                          pos.exitHealthFactor < 1.05
                            ? "text-rose-400"
                            : pos.exitHealthFactor < 1.25
                              ? "text-amber-300"
                              : "text-emerald-400"
                        }`}
                      >
                        {pos.exitHealthFactor.toFixed(2)}x
                      </span>
                    ) : (
                      <span className="text-slate-500">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3.5 font-mono text-xs text-slate-400">
                    {pos.hcsRef || "—"}
                  </td>
                  <td className="px-4 py-3.5 text-right">
                    {pos.status === "ACTIVE" && (
                      <button
                        onClick={() => handleRepayOnChain(pos)}
                        disabled={repayingId === pos.loanId}
                        className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                      >
                        {repayingId === pos.loanId ? "Repaying..." : "Repay On-Chain"}
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
