// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TriArbExecutor, Leg, PoolKind, IUniswapV2Pair} from "../src/TriArbExecutor.sol";
import {IPoolTokens, PriceMover} from "./TriArbExecutor.fork.t.sol";

/// Drives the executor through random sequences of market moves, operator cycles, forged callbacks and stranger calls.
contract Handler is Test {
    address public constant WETH = 0x4200000000000000000000000000000000000006;
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address constant UNI_V3_WETH_USDC_500 = 0xd0b53D9277642d899DF5C87A3966A349A798F224;
    address constant UNI_V3_USDC_CBBTC_500 = 0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef;
    address constant UNI_V3_WETH_CBBTC_500 = 0x7AeA2E8A3843516afa07293a10Ac8E49906dabD1;
    address constant UNI_V2_WETH_USDC = 0x88A43bbDF9D098eEC7bCEda4e2494615dfD9bB9C;
    address constant AERO_VOLATILE_WETH_USDC = 0xcDAC0d6c6C59727a65F871236188350531885C43;

    TriArbExecutor immutable executor;
    address immutable operator;
    PriceMover immutable mover;

    uint256 public ghostProfit;
    uint256 public ghostCycles;
    uint256 public ghostForgedAccepted;
    uint256 public ghostStrangerAccepted;

    constructor(TriArbExecutor executor_, address operator_) {
        executor = executor_;
        operator = operator_;
        mover = new PriceMover();
    }

    function moveMarket(uint8 venue, uint256 amount) external {
        amount = bound(amount, 1_000e6, 2_000_000e6);
        deal(USDC, address(mover), amount);
        venue %= 3;
        if (venue == 0) {
            mover.v3Swap(UNI_V3_WETH_USDC_500, USDC == IPoolTokens(UNI_V3_WETH_USDC_500).token0(), amount);
        } else if (venue == 1) {
            mover.solidlySwap(AERO_VOLATILE_WETH_USDC, USDC, bound(amount, 1_000e6, 400_000e6));
        } else {
            (uint112 r0, uint112 r1,) = IUniswapV2Pair(UNI_V2_WETH_USDC).getReserves();
            uint256 cap = uint256(r1) / 20;
            uint256 amountIn = bound(amount, 1_000e6, cap > 1_000e6 ? cap : 1_000e6);
            deal(USDC, address(this), amountIn);
            IERC20(USDC).transfer(UNI_V2_WETH_USDC, amountIn);
            uint256 inWithFee = amountIn * 997;
            IUniswapV2Pair(UNI_V2_WETH_USDC)
                .swap((inWithFee * r0) / (uint256(r1) * 1000 + inWithFee), 0, address(this), "");
        }
    }

    function arbitrage(uint8 route, uint256 amountIn, uint256 minProfit) external {
        Leg[] memory legs = new Leg[](3);
        route %= 3;
        legs[0] = route == 0
            ? _leg(UNI_V3_WETH_USDC_500, PoolKind.V3, 0)
            : route == 1 ? _leg(UNI_V2_WETH_USDC, PoolKind.V2, 30) : _leg(AERO_VOLATILE_WETH_USDC, PoolKind.Solidly, 0);
        legs[1] = Leg(UNI_V3_USDC_CBBTC_500, USDC, PoolKind.V3, USDC == IPoolTokens(UNI_V3_USDC_CBBTC_500).token0(), 0);
        legs[2] =
            Leg(UNI_V3_WETH_CBBTC_500, CBBTC, PoolKind.V3, CBBTC == IPoolTokens(UNI_V3_WETH_CBBTC_500).token0(), 0);
        amountIn = bound(amountIn, 1e15, 50 ether);
        minProfit = bound(minProfit, 0, 1 ether);
        vm.prank(operator);
        try executor.execute(legs, amountIn, minProfit, block.number) returns (uint256 profit) {
            ghostProfit += profit;
            ghostCycles++;
        } catch {}
    }

    function forgeCallback(uint8 which, address caller, int256 a0, int256 a1, bytes calldata data) external {
        bytes memory call = which % 5 == 0
            ? abi.encodeCall(executor.uniswapV3SwapCallback, (a0, a1, data))
            : which % 5 == 1
                ? abi.encodeCall(executor.pancakeV3SwapCallback, (a0, a1, data))
                : which % 5 == 2
                    ? abi.encodeCall(executor.uniswapV2Call, (caller, uint256(a0), uint256(a1), data))
                    : which % 5 == 3
                        ? abi.encodeCall(executor.pancakeCall, (caller, uint256(a0), uint256(a1), data))
                        : abi.encodeCall(executor.hook, (caller, uint256(a0), uint256(a1), data));
        vm.prank(caller);
        (bool ok,) = address(executor).call(call);
        if (ok) ghostForgedAccepted++;
    }

    function strangerCalls(address caller, uint256 amount) external {
        if (caller == operator || caller == executor.owner()) return;
        Leg[] memory legs = new Leg[](3);
        vm.startPrank(caller);
        try executor.execute(legs, amount, 0, block.number) {
            ghostStrangerAccepted++;
        } catch {}
        try executor.sweep(IERC20(WETH), caller, amount) {
            ghostStrangerAccepted++;
        } catch {}
        vm.stopPrank();
    }

    function _leg(address pool, PoolKind kind, uint16 v2FeeBps) internal view returns (Leg memory) {
        return Leg(pool, WETH, kind, WETH == IPoolTokens(pool).token0(), v2FeeBps);
    }
}

contract TriArbExecutorInvariantTest is Test {
    address owner = makeAddr("owner");
    address operator = makeAddr("operator");
    TriArbExecutor executor;
    Handler handler;

    function setUp() public {
        vm.createSelectFork("base", 55_917_000);
        executor = new TriArbExecutor(owner, operator);
        handler = new Handler(executor, operator);
        targetContract(address(handler));
    }

    function invariant_executorHoldsNothing() public view {
        assertEq(IERC20(handler.WETH()).balanceOf(address(executor)), 0, "WETH");
        assertEq(IERC20(handler.USDC()).balanceOf(address(executor)), 0, "USDC");
        assertEq(IERC20(handler.CBBTC()).balanceOf(address(executor)), 0, "cbBTC");
    }

    function invariant_ownerReceivesExactlyReportedProfit() public view {
        assertEq(IERC20(handler.WETH()).balanceOf(owner), handler.ghostProfit(), "owner WETH == sum of reported profit");
    }

    function invariant_rolesFixed() public view {
        assertEq(executor.owner(), owner);
        assertEq(executor.operator(), operator);
    }

    function invariant_noUnauthorizedSuccess() public view {
        assertEq(handler.ghostForgedAccepted(), 0, "forged callback accepted");
        assertEq(handler.ghostStrangerAccepted(), 0, "stranger call accepted");
    }
}
