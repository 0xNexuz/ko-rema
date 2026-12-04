import type { Metadata } from "next";
import "./globals.css";
import { WalletProvider } from "@/components/WalletProvider";
import { Navbar } from "@/components/Navbar";

export const metadata: Metadata = {
  title: "Ko-Rema — Autonomous Exit-Priced Lending on Hedera",
  description:
    "An oracle can lie, a market cannot. Ko-Rema lends USDC against real SaucerSwap V2/V3 exit liquidity with HCS audit logs and ENSv2 live risk records.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-obsidian text-slate-100 antialiased">
        <WalletProvider>
          <Navbar />
          <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">{children}</main>
        </WalletProvider>
      </body>
    </html>
  );
}
