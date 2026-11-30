import { parseAbi, parseAbiItem } from "viem";

export const factoryAbi = parseAbi([
  "function getPair(address,address) view returns (address)",
  "function getPool(address,address,uint24) view returns (address)",
  "function getFee(address,bool) view returns (uint256)",
]);

/** Slipstream's getPool takes an int24 tick spacing; Aerodrome's classic factory takes a stable flag. */
export const slipstreamFactoryAbi = parseAbi(["function getPool(address,address,int24) view returns (address)"]);
export const solidlyFactoryAbi = parseAbi(["function getPool(address,address,bool) view returns (address)"]);

export const poolAbi = parseAbi([
  "function factory() view returns (address)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
  "function stable() view returns (bool)",
  "function metadata() view returns (uint256,uint256,uint256,uint256,bool,address,address)",
  // Uniswap V2 returns (uint112,uint112,uint32) and Aerodrome (uint256,uint256,uint256); both decode as words.
  "function getReserves() view returns (uint256,uint256,uint256)",
  // Uniswap V3 returns 7 words and Slipstream 6; only the leading sqrtPriceX96 is read.
  "function slot0() view returns (uint160)",
  "function liquidity() view returns (uint128)",
]);

export const swapEvents = [
  parseAbiItem(
    "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
  ),
  parseAbiItem(
    "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  ),
  parseAbiItem(
    "event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)",
  ),
] as const;

export const executorAbi = parseAbi([
  "struct Leg { address pool; address tokenIn; uint8 kind; bool zeroForOne; uint16 v2FeeBps; }",
  "function execute(Leg[] legs, uint256 amountIn, uint256 minProfit, uint256 deadlineBlock) returns (uint256)",
  "function operator() view returns (address)",
]);

export const gasPriceOracleAbi = parseAbi(["function getOperatorFee(uint256 gasUsed) view returns (uint256)"]);

/** Pool creation on each factory kind: Uniswap V2, Uniswap V3, Slipstream, and Aerodrome. Each names the new pool. */
export const poolCreatedEvents = parseAbi([
  "event PairCreated(address indexed token0, address indexed token1, address pair, uint256 index)",
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)",
  "event PoolCreated(address indexed token0, address indexed token1, int24 indexed tickSpacing, address pool)",
  "event PoolCreated(address indexed token0, address indexed token1, bool indexed stable, address pool, uint256 index)",
]);
