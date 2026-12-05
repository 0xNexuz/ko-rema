"use client";

import React, { createContext, useCallback, useContext, useState } from "react";
import { ethers } from "ethers";

interface WalletState {
  address: string | null;
  providerLabel: string | null;
  signer: ethers.JsonRpcSigner | null;
  connecting: boolean;
  error: string | null;
  connectHashPack: () => Promise<void>;
  disconnect: () => void;
}

const WalletContext = createContext<WalletState>({
  address: null,
  providerLabel: null,
  signer: null,
  connecting: false,
  error: null,
  connectHashPack: async () => {},
  disconnect: () => {},
});

declare global {
  interface Window {
    ethereum?: ethers.Eip1193Provider & {
      isHashPack?: boolean;
    };
  }
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [address, setAddress] = useState<string | null>(null);
  const [providerLabel, setProviderLabel] = useState<string | null>(null);
  const [signer, setSigner] = useState<ethers.JsonRpcSigner | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connectHashPack = useCallback(async () => {
    setConnecting(true);
    setError(null);
    try {
      if (typeof window === "undefined" || !window.ethereum) {
        throw new Error("NO_WALLET");
      }
      const browserProvider = new ethers.BrowserProvider(window.ethereum);
      await browserProvider.send("eth_requestAccounts", []);
      // Ko-Rema runs on Hedera Testnet (chain 296). Switch, or add it if the wallet doesn't know it.
      try {
        await browserProvider.send("wallet_switchEthereumChain", [{ chainId: "0x128" }]);
      } catch {
        try {
          await browserProvider.send("wallet_addEthereumChain", [
            {
              chainId: "0x128",
              chainName: "Hedera Testnet",
              nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
              rpcUrls: ["https://testnet.hashio.io/api"],
              blockExplorerUrls: ["https://hashscan.io/testnet"],
            },
          ]);
        } catch {
          // HashPack handles networks itself; carry on.
        }
      }
      const activeSigner = await browserProvider.getSigner();
      const addr = await activeSigner.getAddress();
      setSigner(activeSigner);
      setAddress(addr);
      setProviderLabel(window.ethereum.isHashPack ? "HashPack" : "Hedera EVM");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(
        msg === "NO_WALLET"
          ? "No wallet found. Install MetaMask or HashPack, then try again."
          : /reject|denied|4001/i.test(msg)
            ? "You cancelled the wallet connection."
            : "Your wallet didn't connect. Please try again."
      );
    } finally {
      setConnecting(false);
    }
  }, []);

  const disconnect = useCallback(() => {
    setAddress(null);
    setProviderLabel(null);
    setSigner(null);
    setError(null);
  }, []);

  return (
    <WalletContext.Provider
      value={{
        address,
        providerLabel,
        signer,
        connecting,
        error,
        connectHashPack,
        disconnect,
      }}
    >
      {children}
    </WalletContext.Provider>
  );
}

export function useWallet() {
  return useContext(WalletContext);
}
