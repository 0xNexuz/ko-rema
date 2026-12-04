// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice SaucerSwap V2 SwapRouter interface (Uniswap V3 compatible)
interface ISwapRouter {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}
