import type { Address, Chain } from "viem";
import { arbitrum, base, optimism } from "viem/chains";

export type Factory =
  | { kind: "v2"; address: Address; feeBps: number }
  | { kind: "v3"; address: Address; feeTiers: number[] }
  | { kind: "slipstream"; address: Address; tickSpacings: number[] }
  | { kind: "solidly"; address: Address };

export type ChainConfig = {
  chain: Chain;
  weth: Address;
  /** Seed tokens: every pair among them is looked up on every factory, on top of pools found by swap activity. */
  tokens: Address[];
  factories: Factory[];
  /** Current block cadence; viem's chain definitions predate Base's 200 ms blocks. */
  blockTimeMs: number;
  /** Validity-transaction endpoint, used only by `--submit validity`; `SUBMIT_RPC_URL` overrides it. Raw submissions
   * go to `RPC_URL` unless `SUBMIT_RPC_URL` is set, so a fork run can never broadcast to a live sequencer. */
  sequencerUrl?: string;
  /** Base validity transactions: pending until predicates hold, never included (and never charged) otherwise. */
  validity: boolean;
};

const uniswapV3Tiers = [100, 500, 3000, 10000];

export const chains: Record<string, ChainConfig> = {
  base: {
    chain: base,
    blockTimeMs: 200,
    weth: "0x4200000000000000000000000000000000000006",
    tokens: [
      "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
      "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", // cbBTC
      "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", // DAI
      "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", // wstETH
      "0x940181a94A35A4569E4529A3CDfB74e38FD98631", // AERO
    ],
    factories: [
      { kind: "v3", address: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD", feeTiers: uniswapV3Tiers },
      { kind: "v2", address: "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6", feeBps: 30 },
      { kind: "slipstream", address: "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A", tickSpacings: [1, 50, 100, 200, 2000] },
      { kind: "solidly", address: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da" },
    ],
    sequencerUrl: "https://mainnet-sequencer.base.org",
    validity: true,
  },
  optimism: {
    chain: optimism,
    blockTimeMs: 2000,
    weth: "0x4200000000000000000000000000000000000006",
    tokens: [
      "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", // USDC
      "0x68f180fcCe6836688e9084f035309E29Bf0A2095", // WBTC
      "0x4200000000000000000000000000000000000042", // OP
      "0x1F32b1c2345538c0c6f582fCB022739c4A194Ebb", // wstETH
    ],
    factories: [
      { kind: "v3", address: "0x1F98431c8aD98523631AE4a59f267346ea31F984", feeTiers: uniswapV3Tiers },
      { kind: "solidly", address: "0xF1046053aa5682b4F9a81b5481394DA16BE5FF5a" },
    ],
    validity: false,
  },
  arbitrum: {
    chain: arbitrum,
    blockTimeMs: 250,
    weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    tokens: [
      "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // USDC
      "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", // WBTC
      "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", // USDT0
      "0x912CE59144191C1204E64559FE8253a0e49E6548", // ARB
    ],
    factories: [
      { kind: "v3", address: "0x1F98431c8aD98523631AE4a59f267346ea31F984", feeTiers: uniswapV3Tiers },
      { kind: "v2", address: "0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9", feeBps: 30 },
      { kind: "v2", address: "0xc35DADB65012eC5796536bD9864eD8773aBc74C4", feeBps: 30 },
    ],
    validity: false,
  },
};
