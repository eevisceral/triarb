// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

interface IUniswapV2Pair {
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface ISolidlyPool {
    function getAmountOut(uint256 amountIn, address tokenIn) external view returns (uint256);
}

interface IUniswapV3Pool {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

/// @dev V2: Uniswap V2 and forks (fee from `v2FeeBps`). V3: Uniswap V3, PancakeSwap V3, Aerodrome Slipstream.
/// Solidly: Aerodrome and Velodrome classic pools, volatile or stable; the pool quotes its own output.
enum PoolKind {
    V2,
    V3,
    Solidly
}

/// @param tokenIn token this leg sells. A wrong value cannot move funds: the pool's own balance checks reject the
/// swap and the whole cycle reverts.
/// @param v2FeeBps swap fee of a V2 pair (30 for Uniswap V2, 25 for PancakeSwap V2). Ignored for other kinds.
struct Leg {
    address pool;
    address tokenIn;
    PoolKind kind;
    bool zeroForOne;
    uint16 v2FeeBps;
}

/// @notice Executes a closed swap cycle in one transaction, borrowing the input from the first pool
/// (flash swap or V3 pay-in-callback) and reverting unless the cycle repays it plus `minProfit`.
/// Holds no balances between transactions. The hot `operator` key can only trigger cycles; profit goes to the
/// cold `owner`, so a leaked operator key cannot move funds. Both roles are immutable: the contract is stateless,
/// so rotating a key means deploying a new executor.
contract TriArbExecutor {
    using SafeERC20 for IERC20;

    error NotOperator();
    error NotOwner();
    error ZeroAddress();
    error Expired();
    error TooFewLegs();
    error InvalidV2Fee();
    error UnexpectedCallback();
    error Unprofitable(uint256 received, uint256 owed);
    error InsufficientProfit(uint256 profit, uint256 minProfit);

    event Arbitrage(address indexed token, uint256 amountIn, uint256 profit);

    uint160 private constant MIN_SQRT_RATIO_PLUS_ONE = 4295128740;
    uint160 private constant MAX_SQRT_RATIO_MINUS_ONE = 1461446703485210103287373558950843780453;

    address public immutable owner;
    address public immutable operator;

    /// @dev The only address allowed to invoke a swap callback, set immediately before each pool call.
    address private transient expectedPool;
    /// @dev Cycle proceeds left after repaying the flash leg, written by the flash callback.
    uint256 private transient flashProfit;

    constructor(address owner_, address operator_) {
        if (owner_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        owner = owner_;
        operator = operator_;
    }

    function execute(Leg[] calldata legs, uint256 amountIn, uint256 minProfit, uint256 deadlineBlock)
        external
        returns (uint256 profit)
    {
        if (msg.sender != operator) revert NotOperator();
        if (block.number > deadlineBlock) revert Expired();
        if (legs.length < 2) revert TooFewLegs();

        Leg calldata first = legs[0];
        bytes memory data = abi.encode(true, legs, amountIn);
        expectedPool = first.pool;
        if (first.kind == PoolKind.V3) {
            _v3Swap(first.pool, first.zeroForOne, amountIn, data);
        } else {
            uint256 out =
                _pairAmountOut(first.pool, first.tokenIn, first.kind, first.zeroForOne, first.v2FeeBps, amountIn);
            IUniswapV2Pair(first.pool).swap(first.zeroForOne ? 0 : out, first.zeroForOne ? out : 0, address(this), data);
        }
        if (expectedPool != address(0)) revert UnexpectedCallback();

        profit = flashProfit;
        if (profit < minProfit) revert InsufficientProfit(profit, minProfit);
        if (profit != 0) IERC20(first.tokenIn).safeTransfer(owner, profit);
        emit Arbitrage(first.tokenIn, amountIn, profit);
    }

    function sweep(IERC20 token, address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        token.safeTransfer(to, amount);
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _v3Callback(amount0Delta, amount1Delta, data);
    }

    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _v3Callback(amount0Delta, amount1Delta, data);
    }

    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        _pairCallback(sender, amount0, amount1, data);
    }

    function pancakeCall(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        _pairCallback(sender, amount0, amount1, data);
    }

    /// @dev Aerodrome and Velodrome classic pools (IPoolCallee).
    function hook(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        _pairCallback(sender, amount0, amount1, data);
    }

    function _v3Callback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) private {
        if (expectedPool == address(0) || msg.sender != expectedPool) revert UnexpectedCallback();
        expectedPool = address(0);
        (uint256 owed, uint256 received) = amount0Delta > 0
            ? (SafeCast.toUint256(amount0Delta), SafeCast.toUint256(-amount1Delta))
            : (SafeCast.toUint256(amount1Delta), SafeCast.toUint256(-amount0Delta));
        address tokenIn;
        if (abi.decode(data[:32], (bool))) {
            (, Leg[] memory legs,) = abi.decode(data, (bool, Leg[], uint256));
            _settleFlash(legs, received, owed);
            tokenIn = legs[0].tokenIn;
        } else {
            (, tokenIn) = abi.decode(data, (bool, address));
        }
        IERC20(tokenIn).safeTransfer(msg.sender, owed);
    }

    function _pairCallback(address sender, uint256 amount0, uint256 amount1, bytes calldata data) private {
        if (expectedPool == address(0) || msg.sender != expectedPool || sender != address(this)) {
            revert UnexpectedCallback();
        }
        expectedPool = address(0);
        (, Leg[] memory legs, uint256 amountIn) = abi.decode(data, (bool, Leg[], uint256));
        _settleFlash(legs, amount0 + amount1, amountIn);
        IERC20(legs[0].tokenIn).safeTransfer(msg.sender, amountIn);
    }

    /// @dev Runs legs[1..] on the borrowed `received` and records what is left after repaying `owed`.
    function _settleFlash(Leg[] memory legs, uint256 received, uint256 owed) private {
        uint256 amount = received;
        for (uint256 i = 1; i < legs.length; ++i) {
            amount = _swap(legs[i], amount);
        }
        if (amount < owed) revert Unprofitable(amount, owed);
        flashProfit = amount - owed;
    }

    function _swap(Leg memory leg, uint256 amountIn) private returns (uint256 amountOut) {
        if (leg.kind == PoolKind.V3) {
            expectedPool = leg.pool;
            amountOut = _v3Swap(leg.pool, leg.zeroForOne, amountIn, abi.encode(false, leg.tokenIn));
            if (expectedPool != address(0)) revert UnexpectedCallback();
        } else {
            amountOut = _pairAmountOut(leg.pool, leg.tokenIn, leg.kind, leg.zeroForOne, leg.v2FeeBps, amountIn);
            IERC20(leg.tokenIn).safeTransfer(leg.pool, amountIn);
            IUniswapV2Pair(leg.pool)
                .swap(leg.zeroForOne ? 0 : amountOut, leg.zeroForOne ? amountOut : 0, address(this), "");
        }
    }

    function _v3Swap(address pool, bool zeroForOne, uint256 amountIn, bytes memory data) private returns (uint256) {
        (int256 amount0, int256 amount1) = IUniswapV3Pool(pool)
            .swap(
                address(this),
                zeroForOne,
                SafeCast.toInt256(amountIn),
                zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE,
                data
            );
        return SafeCast.toUint256(-(zeroForOne ? amount1 : amount0));
    }

    function _pairAmountOut(
        address pool,
        address tokenIn,
        PoolKind kind,
        bool zeroForOne,
        uint16 v2FeeBps,
        uint256 amountIn
    ) private view returns (uint256) {
        if (kind == PoolKind.Solidly) return ISolidlyPool(pool).getAmountOut(amountIn, tokenIn);
        if (v2FeeBps == 0 || v2FeeBps >= 10_000) revert InvalidV2Fee();
        (uint112 reserve0, uint112 reserve1,) = IUniswapV2Pair(pool).getReserves();
        (uint256 reserveIn, uint256 reserveOut) = zeroForOne ? (reserve0, reserve1) : (reserve1, reserve0);
        uint256 amountInWithFee = amountIn * (10_000 - v2FeeBps);
        return (amountInWithFee * reserveOut) / (reserveIn * 10_000 + amountInWithFee);
    }
}
