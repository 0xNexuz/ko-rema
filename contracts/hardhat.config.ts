import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";
import * as path from "path";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

const ownerKey = process.env.HEDERA_OWNER_PRIVATE_KEY || process.env.HEDERA_PRIVATE_KEY;
const accounts = ownerKey && ownerKey.startsWith("0x") && ownerKey.length === 66 ? [ownerKey] : [];

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
      viaIR: true,
    },
  },
  networks: {
    hardhat: {
      chainId: 31337,
    },
    hederaTestnet: {
      url: process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api",
      chainId: 296,
      accounts,
      timeout: 120000,
    },
    hederaMainnet: {
      url: process.env.HEDERA_RPC_URL || "https://mainnet.hashio.io/api",
      chainId: 295,
      accounts,
      timeout: 120000,
    },
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};

export default config;
