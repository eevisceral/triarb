// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TriArbExecutor, Leg, PoolKind, IUniswapV2Pair, IUniswapV3Pool, ISolidlyPool} from "../src/TriArbExecutor.sol";

interface IPoolTokens {
    function token0() external view returns (address);
    function token1() external view returns (address);
}

contract PriceMover {
    function v3Swap(address pool, bool zeroForOne, uint256 amountIn) external {
        IUniswapV3Pool(pool)
            .swap(
                address(this),
                zeroForOne,
                int256(amountIn),
                zeroForOne ? 4295128740 : 1461446703485210103287373558950843780453,
                ""
            );
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        address token = amount0Delta > 0 ? IPoolTokens(msg.sender).token0() : IPoolTokens(msg.sender).token1();
        require(IERC20(token).transfer(msg.sender, uint256(amount0Delta > 0 ? amount0Delta : amount1Delta)));
    }

    function solidlySwap(address pool, address tokenIn, uint256 amountIn) external {
        uint256 out = ISolidlyPool(pool).getAmountOut(amountIn, tokenIn);
        require(IERC20(tokenIn).transfer(pool, amountIn));
        bool zeroForOne = tokenIn == IPoolTokens(pool).token0();
        IUniswapV2Pair(pool).swap(zeroForOne ? 0 : out, zeroForOne ? out : 0, address(this), "");
    }
}

contract TriArbExecutorForkTest is Test {
    uint256 constant FORK_BLOCK = 55_917_000;

    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant CBBTC = 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf;
    address constant DAI = 0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb;

    address constant UNI_V3_WETH_USDC_500 = 0xd0b53D9277642d899DF5C87A3966A349A798F224;
    address constant UNI_V3_USDC_CBBTC_500 = 0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef;
    address constant UNI_V3_WETH_CBBTC_500 = 0x7AeA2E8A3843516afa07293a10Ac8E49906dabD1;
    address constant UNI_V3_WETH_DAI_500 = 0x93e8542E6CA0eFFfb9D57a270b76712b968A38f5;
    address constant UNI_V2_WETH_USDC = 0x88A43bbDF9D098eEC7bCEda4e2494615dfD9bB9C;
    address constant AERO_VOLATILE_WETH_USDC = 0xcDAC0d6c6C59727a65F871236188350531885C43;
    address constant AERO_STABLE_USDC_DAI = 0x67b00B46FA4f4F24c03855c5C8013C0B938B3eEc;
    address constant SLIPSTREAM_WETH_USDC_100 = 0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59;
    address constant SLIPSTREAM_WETH_CBBTC_100 = 0x70aCDF2Ad0bf2402C957154f944c19Ef4e1cbAE1;

    address owner = makeAddr("owner");
    address operator = makeAddr("operator");
    TriArbExecutor executor;
    PriceMover mover;

    function setUp() public {
        vm.createSelectFork("base", FORK_BLOCK);
        executor = new TriArbExecutor(owner, operator);
        mover = new PriceMover();
    }

    function _leg(address pool, address tokenIn, PoolKind kind, uint16 v2FeeBps) internal view returns (Leg memory) {
        return Leg(pool, tokenIn, kind, tokenIn == IPoolTokens(pool).token0(), v2FeeBps);
    }

    /// WETH -> USDC -> cbBTC -> WETH, first leg swappable.
    function _cycle(Leg memory first) internal view returns (Leg[] memory legs) {
        legs = new Leg[](3);
        legs[0] = first;
        legs[1] = _leg(UNI_V3_USDC_CBBTC_500, USDC, PoolKind.V3, 0);
        legs[2] = _leg(UNI_V3_WETH_CBBTC_500, CBBTC, PoolKind.V3, 0);
    }

    function _v3Cycle() internal view returns (Leg[] memory) {
        return _cycle(_leg(UNI_V3_WETH_USDC_500, WETH, PoolKind.V3, 0));
    }

    function _execute(Leg[] memory legs, uint256 amountIn, uint256 minProfit) internal returns (uint256 profit) {
        vm.prank(operator);
        profit = executor.execute(legs, amountIn, minProfit, block.number);
    }

    function _dumpUsdcIntoV3(address pool, uint256 amount) internal {
        deal(USDC, address(mover), amount);
        mover.v3Swap(pool, USDC == IPoolTokens(pool).token0(), amount);
    }

    function _dumpUsdcIntoPair(address pool, uint256 amount, bool solidly) internal {
        deal(USDC, address(mover), amount);
        if (solidly) {
            mover.solidlySwap(pool, USDC, amount);
            return;
        }
        deal(USDC, address(this), amount);
        IERC20(USDC).transfer(pool, amount);
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pool).getReserves();
        uint256 inWithFee = amount * 997;
        IUniswapV2Pair(pool).swap((inWithFee * r0) / (uint256(r1) * 1000 + inWithFee), 0, address(this), "");
    }

    function _assertProfitDelivered(uint256 profit) internal view {
        assertGt(profit, 0, "profitable cycle pays out");
        assertEq(IERC20(WETH).balanceOf(owner), profit, "owner receives profit");
        assertEq(IERC20(WETH).balanceOf(address(executor)), 0, "executor holds no WETH");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor holds no USDC");
        assertEq(IERC20(CBBTC).balanceOf(address(executor)), 0, "executor holds no cbBTC");
        assertEq(IERC20(DAI).balanceOf(address(executor)), 0, "executor holds no DAI");
    }

    function test_uniV3FlashCycle() public {
        _dumpUsdcIntoV3(UNI_V3_WETH_USDC_500, 3_000_000e6);
        _assertProfitDelivered(_execute(_v3Cycle(), 1 ether, 1));
    }

    function test_uniV2FlashCycle() public {
        _dumpUsdcIntoPair(UNI_V2_WETH_USDC, 300_000e6, false);
        _assertProfitDelivered(_execute(_cycle(_leg(UNI_V2_WETH_USDC, WETH, PoolKind.V2, 30)), 1 ether, 1));
    }

    function test_aerodromeVolatileFlashCycle() public {
        _dumpUsdcIntoPair(AERO_VOLATILE_WETH_USDC, 300_000e6, true);
        _assertProfitDelivered(_execute(_cycle(_leg(AERO_VOLATILE_WETH_USDC, WETH, PoolKind.Solidly, 0)), 1 ether, 1));
    }

    function test_slipstreamFlashAndLeg() public {
        _dumpUsdcIntoV3(SLIPSTREAM_WETH_USDC_100, 3_000_000e6);
        Leg[] memory legs = _cycle(_leg(SLIPSTREAM_WETH_USDC_100, WETH, PoolKind.V3, 0));
        legs[2] = _leg(SLIPSTREAM_WETH_CBBTC_100, CBBTC, PoolKind.V3, 0);
        _assertProfitDelivered(_execute(legs, 1 ether, 1));
    }

    function test_aerodromeStableLeg() public {
        _dumpUsdcIntoPair(AERO_VOLATILE_WETH_USDC, 300_000e6, true);
        Leg[] memory legs = new Leg[](3);
        legs[0] = _leg(AERO_VOLATILE_WETH_USDC, WETH, PoolKind.Solidly, 0);
        legs[1] = _leg(AERO_STABLE_USDC_DAI, USDC, PoolKind.Solidly, 0);
        legs[2] = _leg(UNI_V3_WETH_DAI_500, DAI, PoolKind.V3, 0);
        _assertProfitDelivered(_execute(legs, 0.1 ether, 1));
    }

    function test_twoLegCrossVenue() public {
        _dumpUsdcIntoPair(UNI_V2_WETH_USDC, 50_000e6, false);
        Leg[] memory legs = new Leg[](2);
        legs[0] = _leg(UNI_V2_WETH_USDC, WETH, PoolKind.V2, 30);
        legs[1] = _leg(UNI_V3_WETH_USDC_500, USDC, PoolKind.V3, 0);
        _assertProfitDelivered(_execute(legs, 1 ether, 1));
    }

    function test_balancedMarketReverts() public {
        Leg[] memory legs = _v3Cycle();
        vm.prank(operator);
        vm.expectPartialRevert(TriArbExecutor.Unprofitable.selector);
        executor.execute(legs, 1 ether, 0, block.number);
    }

    function test_minProfitEnforced() public {
        _dumpUsdcIntoV3(UNI_V3_WETH_USDC_500, 3_000_000e6);
        Leg[] memory legs = _v3Cycle();
        vm.prank(operator);
        vm.expectPartialRevert(TriArbExecutor.InsufficientProfit.selector);
        executor.execute(legs, 1 ether, 1_000 ether, block.number);
    }

    function test_wrongTokenInReverts() public {
        _dumpUsdcIntoV3(UNI_V3_WETH_USDC_500, 3_000_000e6);
        Leg[] memory legs = _v3Cycle();
        legs[1].tokenIn = WETH;
        vm.prank(operator);
        vm.expectRevert();
        executor.execute(legs, 1 ether, 0, block.number);
    }

    function test_onlyOperatorExecutes(address caller) public {
        vm.assume(caller != operator);
        Leg[] memory legs = _v3Cycle();
        vm.prank(caller);
        vm.expectRevert(TriArbExecutor.NotOperator.selector);
        executor.execute(legs, 1 ether, 0, block.number);
    }

    function test_constructorRejectsZeroRoles() public {
        vm.expectRevert(TriArbExecutor.ZeroAddress.selector);
        new TriArbExecutor(address(0), operator);
        vm.expectRevert(TriArbExecutor.ZeroAddress.selector);
        new TriArbExecutor(owner, address(0));
    }

    function test_rolesSurviveExecution() public {
        _dumpUsdcIntoV3(UNI_V3_WETH_USDC_500, 3_000_000e6);
        _execute(_v3Cycle(), 1 ether, 1);
        assertEq(executor.owner(), owner, "owner unchanged after transient writes");
        assertEq(executor.operator(), operator, "operator unchanged after transient writes");
    }

    function test_expiredDeadline() public {
        Leg[] memory legs = _v3Cycle();
        vm.prank(operator);
        vm.expectRevert(TriArbExecutor.Expired.selector);
        executor.execute(legs, 1 ether, 0, block.number - 1);
    }

    function test_tooFewLegs() public {
        Leg[] memory legs = new Leg[](1);
        legs[0] = _leg(UNI_V3_WETH_USDC_500, WETH, PoolKind.V3, 0);
        vm.prank(operator);
        vm.expectRevert(TriArbExecutor.TooFewLegs.selector);
        executor.execute(legs, 1 ether, 0, block.number);
    }

    function test_oversizedAmountRejected() public {
        Leg[] memory legs = _v3Cycle();
        vm.prank(operator);
        vm.expectRevert();
        executor.execute(legs, uint256(type(int256).max) + 1, 0, block.number);
    }

    function test_forgedCallbacksRevert(address caller, int256 a0, int256 a1, bytes calldata data) public {
        deal(WETH, address(executor), 1 ether);
        vm.startPrank(caller);
        vm.expectRevert(TriArbExecutor.UnexpectedCallback.selector);
        executor.uniswapV3SwapCallback(a0, a1, data);
        vm.expectRevert(TriArbExecutor.UnexpectedCallback.selector);
        executor.pancakeV3SwapCallback(a0, a1, data);
        vm.expectRevert(TriArbExecutor.UnexpectedCallback.selector);
        executor.uniswapV2Call(address(executor), uint256(a0), 0, data);
        vm.expectRevert(TriArbExecutor.UnexpectedCallback.selector);
        executor.pancakeCall(address(executor), 0, uint256(a1), data);
        vm.expectRevert(TriArbExecutor.UnexpectedCallback.selector);
        executor.hook(address(executor), uint256(a0), uint256(a1), data);
        vm.stopPrank();
        assertEq(IERC20(WETH).balanceOf(address(executor)), 1 ether, "stray funds untouched");
    }

    function testFuzz_neverLosesAndNeverRetains(uint256 amountIn) public {
        amountIn = bound(amountIn, 0.001 ether, 200 ether);
        _dumpUsdcIntoV3(UNI_V3_WETH_USDC_500, 3_000_000e6);
        Leg[] memory legs = _v3Cycle();
        vm.prank(operator);
        try executor.execute(legs, amountIn, 0, block.number) returns (uint256 profit) {
            assertEq(IERC20(WETH).balanceOf(owner), profit, "profit reaches owner");
        } catch {
            assertEq(IERC20(WETH).balanceOf(owner), 0, "revert leaves owner unchanged");
        }
        assertEq(IERC20(WETH).balanceOf(address(executor)), 0, "executor holds no WETH");
        assertEq(IERC20(USDC).balanceOf(address(executor)), 0, "executor holds no USDC");
        assertEq(IERC20(CBBTC).balanceOf(address(executor)), 0, "executor holds no cbBTC");
    }

    function test_sweepOnlyOwner() public {
        deal(USDC, address(executor), 5e6);
        vm.expectRevert(TriArbExecutor.NotOwner.selector);
        executor.sweep(IERC20(USDC), address(this), 5e6);
        vm.prank(owner);
        executor.sweep(IERC20(USDC), owner, 5e6);
        assertEq(IERC20(USDC).balanceOf(owner), 5e6, "owner recovers stray tokens");
    }
}
