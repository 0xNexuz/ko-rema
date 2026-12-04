// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Controllable oracle price feed (8 decimals) used on testnet to replay
///         Bonzo-style oracle manipulation attacks safely.
contract MockOracle {
    address public owner;
    mapping(address => uint256) public pricesE8;
    mapping(address => uint256) public updatedAt;

    event PriceUpdated(address indexed token, uint256 priceE8, uint256 timestamp);

    constructor() {
        owner = msg.sender;
    }

    function setPrice(address token, uint256 priceE8) external {
        require(msg.sender == owner, "ONLY_OWNER");
        pricesE8[token] = priceE8;
        updatedAt[token] = block.timestamp;
        emit PriceUpdated(token, priceE8, block.timestamp);
    }

    function getPrice(address token) external view returns (uint256 priceE8, uint256 timestamp) {
        return (pricesE8[token], updatedAt[token]);
    }
}
