"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ShieldCheck, Wallet, LogOut } from "lucide-react";
import { useWallet } from "./WalletProvider";

const NAV_ITEMS = [
  { href: "/", label: "Borrow" },
  { href: "/positions", label: "Positions" },
  { href: "/markets", label: "Markets (ENSv2)" },
  { href: "/logs", label: "HCS Audit Log" },
];

export function Navbar() {
  const pathname = usePathname();
  const { address, providerLabel, connecting, connectHashPack, disconnect } = useWallet();

  const shortAddr = address ? `${address.slice(0, 6)}...${address.slice(-4)}` : null;

  return (
    <header className="sticky top-0 z-30 border-b border-hairline bg-obsidian/90 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
        <div className="flex items-center gap-8">
          <Link href="/" className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-400">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div>
              <div className="text-sm font-semibold tracking-tight text-white">Ko-Rema</div>
              <div className="text-[10px] uppercase tracking-widest text-slate-400">
                Exit-Priced Lending
              </div>
            </div>
          </Link>

          <nav className="hidden items-center gap-1 md:flex">
            {NAV_ITEMS.map((item) => {
              const active = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`rounded-md px-3 py-1.5 text-sm font-medium transition ${
                    active
                      ? "bg-panelElevated text-white"
                      : "text-slate-400 hover:bg-panel hover:text-slate-200"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden rounded-full border border-hairline bg-panel px-2.5 py-1 font-mono text-[11px] text-emerald-400 sm:inline-flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            Hedera • ko-rema.eth
          </span>

          {address ? (
            <div className="flex items-center gap-2 rounded-lg border border-hairline bg-panel px-3 py-1.5 text-xs">
              <span className="text-slate-400">{providerLabel}</span>
              <span className="font-mono text-white">{shortAddr}</span>
              <button
                onClick={disconnect}
                title="Disconnect wallet"
                className="ml-1 text-slate-400 hover:text-rose-400"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button
              onClick={connectHashPack}
              disabled={connecting}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
            >
              <Wallet className="h-3.5 w-3.5" />
              {connecting ? "Connecting..." : "Connect HashPack"}
            </button>
          )}
        </div>
      </div>

      {/* Mobile navigation strip */}
      <div className="flex items-center gap-1 overflow-x-auto border-t border-hairline px-4 py-2 md:hidden">
        {NAV_ITEMS.map((item) => {
          const active = pathname === item.href;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium ${
                active ? "bg-panelElevated text-white" : "text-slate-400"
              }`}
            >
              {item.label}
            </Link>
          );
        })}
      </div>
    </header>
  );
}
