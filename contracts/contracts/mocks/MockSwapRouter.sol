// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../interfaces/ISwapRouter.sol";
import "../interfaces/IERC20Minimal.sol";

/// @notice Deterministic SaucerSwap V2 router mock with configurable exit rate and slippage
///         for local Hardhat tests and testnet depth-drain simulations.
contract MockSwapRouter is ISwapRouter {
    address public immutable usdc;
    // Price of tokenIn in USDC (6 decimals) per 1e8 collateral units
    mapping(address => uint256) public usdcPerUnitE8;
    // Simulated slippage in bps applied per swap
    uint256 public slippageBps;

    constructor(address _usdc) {
        usdc = _usdc;
    }

    function setRate(address tokenIn, uint256 _usdcPerUnitE8, uint256 _slippageBps) external {
        usdcPerUnitE8[tokenIn] = _usdcPerUnitE8;
        slippageBps = _slippageBps;
    }

    function exactInput(ExactInputParams calldata params) external payable override returns (uint256 amountOut) {
        require(block.timestamp <= params.deadline, "EXPIRED");
        require(params.path.length >= 20, "INVALID_PATH");

        address tokenIn;
        bytes memory path = params.path;
        assembly {
            tokenIn := shr(96, mload(add(path, 32)))
        }

        require(IERC20Minimal(tokenIn).transferFrom(msg.sender, address(this), params.amountIn), "PULL_FAILED");

        uint256 rate = usdcPerUnitE8[tokenIn];
        require(rate > 0, "RATE_UNSET");

        uint256 rawOut = (params.amountIn * rate) / 1e8;
        amountOut = (rawOut * (10_000 - slippageBps)) / 10_000;
        require(amountOut >= params.amountOutMinimum, "SLIPPAGE_TOO_HIGH");

        require(IERC20Minimal(usdc).transfer(params.recipient, amountOut), "PAYOUT_FAILED");
    }
}
