// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./interfaces/IERC20Minimal.sol";
import "./interfaces/IHederaTokenService.sol";
import "./interfaces/ISwapRouter.sol";

/// @title Ko-Rema LoanBook
/// @notice Autonomous exit-priced lending vault on Hedera HSCS.
///         Only the designated agent key can underwrite (approve/reject), pause markets on
///         oracle divergence, and execute chunked SaucerSwap liquidations.
contract LoanBook {
    address public constant HTS_PRECOMPILE = address(0x167);
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant SECONDS_PER_YEAR = 365 days;

    enum LoanStatus {
        NONE,
        PENDING,
        ACTIVE,
        REPAID,
        LIQUIDATED,
        REJECTED
    }

    struct MarketConfig {
        bool enabled;
        bool paused;
        uint256 maxLoanCapUsdc;
        uint16 liquidationThresholdBps;
        uint16 annualInterestBps;
        uint8 collateralDecimals;
    }

    struct Loan {
        uint256 id;
        address borrower;
        address collateralToken;
        uint256 collateralAmount;
        uint256 requestedUsdc;
        uint256 principalUsdc;
        uint256 exitValueAtOpenUsdc;
        uint16 haircutBpsAtOpen;
        uint64 requestedAt;
        uint64 approvedAt;
        LoanStatus status;
        string hcsRef;
    }

    address public owner;
    address public agent;
    address public immutable usdc;
    address public swapRouter;

    uint256 public nextLoanId = 1;
    uint256 public availableLiquidity;
    uint256 public totalLentUsdc;

    uint256 private _locked = 1;

    mapping(address => MarketConfig) public markets;
    mapping(uint256 => Loan) private _loans;
    mapping(address => uint256[]) private _borrowerLoans;
    mapping(uint256 => uint256) public liquidatedRecoveredUsdc;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event AgentUpdated(address indexed previousAgent, address indexed newAgent);
    event SwapRouterUpdated(address indexed previousRouter, address indexed newRouter);
    event TokenAssociated(address indexed token, int64 responseCode);
    event MarketConfigured(
        address indexed collateralToken,
        uint256 maxLoanCapUsdc,
        uint16 liquidationThresholdBps,
        uint16 annualInterestBps,
        bool enabled
    );
    event MarketPauseChanged(
        address indexed collateralToken,
        bool paused,
        string reason,
        string hcsRef
    );
    event LiquidityFunded(address indexed lender, uint256 amountUsdc);
    event LiquidityWithdrawn(address indexed lender, uint256 amountUsdc);
    event LoanRequested(
        uint256 indexed loanId,
        address indexed borrower,
        address indexed collateralToken,
        uint256 collateralAmount,
        uint256 requestedUsdc
    );
    event LoanApproved(
        uint256 indexed loanId,
        address indexed borrower,
        uint256 approvedUsdc,
        uint256 exitValueUsdc,
        uint16 haircutBps,
        string hcsRef
    );
    event LoanRejected(
        uint256 indexed loanId,
        address indexed borrower,
        string reason,
        string hcsRef
    );
    event LoanRepaid(
        uint256 indexed loanId,
        address indexed borrower,
        uint256 principalPaid,
        uint256 interestPaid,
        uint256 collateralReturned
    );
    event LoanLiquidatedChunk(
        uint256 indexed loanId,
        uint256 collateralSold,
        uint256 usdcRecovered,
        uint256 remainingDebtUsdc,
        uint256 remainingCollateral,
        bool closed,
        string hcsRef
    );

    error Unauthorized();
    error ZeroAddress();
    error InvalidAmount();
    error MarketDisabled();
    error MarketPaused();
    error InvalidLoanStatus();
    error ExceedsRequest();
    error ExceedsMarketCap();
    error InsufficientLiquidity();
    error TransferFailed();
    error AssociationFailed(int64 responseCode);
    error Reentrancy();
    error SlippageExceeded();

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyAgent() {
        if (msg.sender != agent) revert Unauthorized();
        _;
    }

    modifier onlyAgentOrOwner() {
        if (msg.sender != agent && msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(address _usdc, address _agent, address _swapRouter) {
        if (_usdc == address(0) || _agent == address(0) || _swapRouter == address(0)) {
            revert ZeroAddress();
        }
        owner = msg.sender;
        agent = _agent;
        usdc = _usdc;
        swapRouter = _swapRouter;
    }

    // -------------------------------------------------------------------------
    // Admin & Hedera HTS Setup
    // -------------------------------------------------------------------------

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function setAgent(address newAgent) external onlyOwner {
        if (newAgent == address(0)) revert ZeroAddress();
        emit AgentUpdated(agent, newAgent);
        agent = newAgent;
    }

    function setSwapRouter(address newRouter) external onlyOwner {
        if (newRouter == address(0)) revert ZeroAddress();
        emit SwapRouterUpdated(swapRouter, newRouter);
        swapRouter = newRouter;
    }

    /// @notice Associates this contract with an HTS fungible token via precompile 0x167.
    function associateHtsToken(address token) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        int64 rc = IHederaTokenService(HTS_PRECOMPILE).associateToken(address(this), token);
        if (
            rc != HederaResponseCodes.SUCCESS &&
            rc != HederaResponseCodes.TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT
        ) {
            revert AssociationFailed(rc);
        }
        emit TokenAssociated(token, rc);
    }

    function configureMarket(
        address collateralToken,
        uint256 maxLoanCapUsdc,
        uint16 liquidationThresholdBps,
        uint16 annualInterestBps,
        uint8 collateralDecimals,
        bool enabled
    ) external onlyOwner {
        if (collateralToken == address(0)) revert ZeroAddress();
        if (liquidationThresholdBps == 0 || liquidationThresholdBps > BPS_DENOMINATOR) {
            revert InvalidAmount();
        }
        MarketConfig storage m = markets[collateralToken];
        m.enabled = enabled;
        m.maxLoanCapUsdc = maxLoanCapUsdc;
        m.liquidationThresholdBps = liquidationThresholdBps;
        m.annualInterestBps = annualInterestBps;
        m.collateralDecimals = collateralDecimals;
        emit MarketConfigured(
            collateralToken,
            maxLoanCapUsdc,
            liquidationThresholdBps,
            annualInterestBps,
            enabled
        );
    }

    // -------------------------------------------------------------------------
    // Lender Liquidity Management
    // -------------------------------------------------------------------------

    function fundLiquidity(uint256 amountUsdc) external onlyOwner nonReentrant {
        if (amountUsdc == 0) revert InvalidAmount();
        _safeTransferFrom(usdc, msg.sender, address(this), amountUsdc);
        availableLiquidity += amountUsdc;
        emit LiquidityFunded(msg.sender, amountUsdc);
    }

    function withdrawLiquidity(uint256 amountUsdc) external onlyOwner nonReentrant {
        if (amountUsdc == 0) revert InvalidAmount();
        if (amountUsdc > availableLiquidity) revert InsufficientLiquidity();
        availableLiquidity -= amountUsdc;
        _safeTransfer(usdc, msg.sender, amountUsdc);
        emit LiquidityWithdrawn(msg.sender, amountUsdc);
    }

    // -------------------------------------------------------------------------
    // Borrower Flows
    // -------------------------------------------------------------------------

    /// @notice Borrower deposits HTS collateral and requests a USDC loan for agent underwriting.
    function requestLoan(
        address collateralToken,
        uint256 collateralAmount,
        uint256 requestedUsdc
    ) external nonReentrant returns (uint256 loanId) {
        MarketConfig memory m = markets[collateralToken];
        if (!m.enabled) revert MarketDisabled();
        if (m.paused) revert MarketPaused();
        if (collateralAmount == 0 || requestedUsdc == 0) revert InvalidAmount();

        _safeTransferFrom(collateralToken, msg.sender, address(this), collateralAmount);

        loanId = nextLoanId++;
        _loans[loanId] = Loan({
            id: loanId,
            borrower: msg.sender,
            collateralToken: collateralToken,
            collateralAmount: collateralAmount,
            requestedUsdc: requestedUsdc,
            principalUsdc: 0,
            exitValueAtOpenUsdc: 0,
            haircutBpsAtOpen: 0,
            requestedAt: uint64(block.timestamp),
            approvedAt: 0,
            status: LoanStatus.PENDING,
            hcsRef: ""
        });
        _borrowerLoans[msg.sender].push(loanId);

        emit LoanRequested(loanId, msg.sender, collateralToken, collateralAmount, requestedUsdc);
    }

    /// @notice Repays full USDC debt (principal + accrued interest) and returns collateral to borrower.
    function repayLoan(uint256 loanId) external nonReentrant {
        Loan storage loan = _loans[loanId];
        if (loan.status != LoanStatus.ACTIVE) revert InvalidLoanStatus();

        (uint256 principal, uint256 interest, uint256 totalDue) = getTotalDebt(loanId);
        uint256 collateralToReturn = loan.collateralAmount;

        loan.status = LoanStatus.REPAID;
        loan.collateralAmount = 0;
        loan.principalUsdc = 0;

        _safeTransferFrom(usdc, msg.sender, address(this), totalDue);
        availableLiquidity += totalDue;
        if (totalLentUsdc >= principal) {
            totalLentUsdc -= principal;
        } else {
            totalLentUsdc = 0;
        }

        _safeTransfer(loan.collateralToken, loan.borrower, collateralToReturn);

        emit LoanRepaid(loanId, loan.borrower, principal, interest, collateralToReturn);
    }

    // -------------------------------------------------------------------------
    // Agent-Only Autonomous Underwriting, Defense & Liquidation
    // -------------------------------------------------------------------------

    /// @notice Approves a pending loan (at full or downsized exit-backed amount) after HCS logging.
    function approveLoan(
        uint256 loanId,
        uint256 approvedUsdc,
        uint256 exitValueUsdc,
        uint16 haircutBps,
        string calldata hcsRef
    ) external onlyAgent nonReentrant {
        Loan storage loan = _loans[loanId];
        if (loan.status != LoanStatus.PENDING) revert InvalidLoanStatus();

        MarketConfig memory m = markets[loan.collateralToken];
        if (!m.enabled) revert MarketDisabled();
        if (m.paused) revert MarketPaused();
        if (approvedUsdc == 0) revert InvalidAmount();
        if (approvedUsdc > loan.requestedUsdc) revert ExceedsRequest();
        if (m.maxLoanCapUsdc > 0 && approvedUsdc > m.maxLoanCapUsdc) revert ExceedsMarketCap();
        if (approvedUsdc > availableLiquidity) revert InsufficientLiquidity();

        loan.status = LoanStatus.ACTIVE;
        loan.principalUsdc = approvedUsdc;
        loan.exitValueAtOpenUsdc = exitValueUsdc;
        loan.haircutBpsAtOpen = haircutBps;
        loan.approvedAt = uint64(block.timestamp);
        loan.hcsRef = hcsRef;

        availableLiquidity -= approvedUsdc;
        totalLentUsdc += approvedUsdc;

        _safeTransfer(usdc, loan.borrower, approvedUsdc);

        emit LoanApproved(
            loanId,
            loan.borrower,
            approvedUsdc,
            exitValueUsdc,
            haircutBps,
            hcsRef
        );
    }

    /// @notice Rejects a pending loan (e.g. manipulation flag or insufficient exit capacity) and refunds collateral.
    function rejectLoan(
        uint256 loanId,
        string calldata reason,
        string calldata hcsRef
    ) external onlyAgent nonReentrant {
        Loan storage loan = _loans[loanId];
        if (loan.status != LoanStatus.PENDING) revert InvalidLoanStatus();

        uint256 refundAmount = loan.collateralAmount;
        loan.status = LoanStatus.REJECTED;
        loan.collateralAmount = 0;
        loan.hcsRef = hcsRef;

        _safeTransfer(loan.collateralToken, loan.borrower, refundAmount);

        emit LoanRejected(loanId, loan.borrower, reason, hcsRef);
    }

    /// @notice Circuit breaker: agent or owner can pause a market when oracle diverges from exit quote.
    function pauseMarket(
        address collateralToken,
        string calldata reason,
        string calldata hcsRef
    ) external onlyAgentOrOwner {
        MarketConfig storage m = markets[collateralToken];
        if (!m.enabled) revert MarketDisabled();
        m.paused = true;
        emit MarketPauseChanged(collateralToken, true, reason, hcsRef);
    }

    function unpauseMarket(
        address collateralToken,
        string calldata reason,
        string calldata hcsRef
    ) external onlyAgentOrOwner {
        MarketConfig storage m = markets[collateralToken];
        if (!m.enabled) revert MarketDisabled();
        m.paused = false;
        emit MarketPauseChanged(collateralToken, false, reason, hcsRef);
    }

    /// @notice Liquidates an unhealthy position in bounded chunks via SaucerSwap V2 SwapRouter
    ///         to stay under the market slippage cap. Returns any surplus collateral once debt is cleared.
    function liquidateChunk(
        uint256 loanId,
        uint256 collateralChunk,
        uint256 minUsdcOut,
        bytes calldata swapPath,
        string calldata hcsRef
    ) external onlyAgent nonReentrant returns (uint256 usdcRecovered) {
        Loan storage loan = _loans[loanId];
        if (loan.status != LoanStatus.ACTIVE) revert InvalidLoanStatus();
        if (collateralChunk == 0 || collateralChunk > loan.collateralAmount) {
            revert InvalidAmount();
        }

        (uint256 principalBefore, , uint256 totalDueBefore) = getTotalDebt(loanId);

        loan.collateralAmount -= collateralChunk;
        loan.hcsRef = hcsRef;

        // Approve SaucerSwap V2 router for this exact chunk and swap to USDC
        _safeApprove(loan.collateralToken, swapRouter, collateralChunk);
        uint256 usdcBefore = IERC20Minimal(usdc).balanceOf(address(this));

        usdcRecovered = ISwapRouter(swapRouter).exactInput(
            ISwapRouter.ExactInputParams({
                path: swapPath,
                recipient: address(this),
                deadline: block.timestamp + 300,
                amountIn: collateralChunk,
                amountOutMinimum: minUsdcOut
            })
        );

        uint256 actualReceived = IERC20Minimal(usdc).balanceOf(address(this)) - usdcBefore;
        if (actualReceived < minUsdcOut) revert SlippageExceeded();
        usdcRecovered = actualReceived;

        liquidatedRecoveredUsdc[loanId] += usdcRecovered;

        uint256 remainingDebt;
        bool closed;

        if (usdcRecovered >= totalDueBefore) {
            // Debt fully covered: credit lender pool and return excess USDC + leftover collateral to borrower
            availableLiquidity += totalDueBefore;
            uint256 excessUsdc = usdcRecovered - totalDueBefore;
            if (totalLentUsdc >= principalBefore) {
                totalLentUsdc -= principalBefore;
            } else {
                totalLentUsdc = 0;
            }

            loan.principalUsdc = 0;
            loan.status = LoanStatus.LIQUIDATED;
            closed = true;
            remainingDebt = 0;

            if (excessUsdc > 0) {
                _safeTransfer(usdc, loan.borrower, excessUsdc);
            }
            if (loan.collateralAmount > 0) {
                uint256 leftoverCollateral = loan.collateralAmount;
                loan.collateralAmount = 0;
                _safeTransfer(loan.collateralToken, loan.borrower, leftoverCollateral);
            }
        } else {
            // Partial chunk recovery: credit lender pool and reduce remaining debt
            availableLiquidity += usdcRecovered;
            remainingDebt = totalDueBefore - usdcRecovered;

            if (loan.collateralAmount == 0) {
                // Collateral exhausted; close position and clear remaining lent accounting
                if (totalLentUsdc >= principalBefore) {
                    totalLentUsdc -= principalBefore;
                } else {
                    totalLentUsdc = 0;
                }
                loan.principalUsdc = 0;
                loan.status = LoanStatus.LIQUIDATED;
                closed = true;
            } else {
                // Rebase remaining debt as new principal for subsequent chunk(s)
                uint256 principalReduction = usdcRecovered > principalBefore
                    ? principalBefore
                    : usdcRecovered;
                if (totalLentUsdc >= principalReduction) {
                    totalLentUsdc -= principalReduction;
                } else {
                    totalLentUsdc = 0;
                }
                loan.principalUsdc = remainingDebt;
                loan.approvedAt = uint64(block.timestamp);
                closed = false;
            }
        }

        emit LoanLiquidatedChunk(
            loanId,
            collateralChunk,
            usdcRecovered,
            remainingDebt,
            loan.collateralAmount,
            closed,
            hcsRef
        );
    }

    // -------------------------------------------------------------------------
    // Views
    // -------------------------------------------------------------------------

    function getLoan(uint256 loanId) external view returns (Loan memory) {
        return _loans[loanId];
    }

    function getBorrowerLoans(address borrower) external view returns (uint256[] memory) {
        return _borrowerLoans[borrower];
    }

    function getTotalDebt(
        uint256 loanId
    ) public view returns (uint256 principal, uint256 interest, uint256 total) {
        Loan storage loan = _loans[loanId];
        if (loan.status != LoanStatus.ACTIVE) {
            return (0, 0, 0);
        }
        principal = loan.principalUsdc;
        MarketConfig memory m = markets[loan.collateralToken];
        uint256 elapsed = block.timestamp > loan.approvedAt
            ? block.timestamp - loan.approvedAt
            : 0;
        interest = (principal * m.annualInterestBps * elapsed) / (BPS_DENOMINATOR * SECONDS_PER_YEAR);
        total = principal + interest;
    }

    // -------------------------------------------------------------------------
    // Internal ERC-20 / HTS Safe Transfer Helpers
    // -------------------------------------------------------------------------

    function _safeTransfer(address token, address to, uint256 value) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20Minimal.transfer.selector, to, value)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) {
            revert TransferFailed();
        }
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, to, value)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) {
            revert TransferFailed();
        }
    }

    function _safeApprove(address token, address spender, uint256 value) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20Minimal.approve.selector, spender, value)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) {
            revert TransferFailed();
        }
    }
}
