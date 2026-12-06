export const LOAN_BOOK_ABI = [
  "event MarketConfigured(address indexed collateralToken, uint256 maxLoanCapUsdc, uint16 liquidationThresholdBps, uint16 annualInterestBps, bool enabled)",
  "event MarketPauseChanged(address indexed collateralToken, bool paused, string reason, string hcsRef)",
  "event LiquidityFunded(address indexed lender, uint256 amountUsdc)",
  "event LiquidityWithdrawn(address indexed lender, uint256 amountUsdc)",
  "event LoanRequested(uint256 indexed loanId, address indexed borrower, address indexed collateralToken, uint256 collateralAmount, uint256 requestedUsdc)",
  "event LoanApproved(uint256 indexed loanId, address indexed borrower, uint256 approvedUsdc, uint256 exitValueUsdc, uint16 haircutBps, string hcsRef)",
  "event LoanRejected(uint256 indexed loanId, address indexed borrower, string reason, string hcsRef)",
  "event LoanRepaid(uint256 indexed loanId, address indexed borrower, uint256 principalPaid, uint256 interestPaid, uint256 collateralReturned)",
  "event LoanLiquidatedChunk(uint256 indexed loanId, uint256 collateralSold, uint256 usdcRecovered, uint256 remainingDebtUsdc, uint256 remainingCollateral, bool closed, string hcsRef)",
  "function owner() view returns (address)",
  "function agent() view returns (address)",
  "function usdc() view returns (address)",
  "function swapRouter() view returns (address)",
  "function nextLoanId() view returns (uint256)",
  "function availableLiquidity() view returns (uint256)",
  "function totalLentUsdc() view returns (uint256)",
  "function markets(address collateralToken) view returns (bool enabled, bool paused, uint256 maxLoanCapUsdc, uint16 liquidationThresholdBps, uint16 annualInterestBps, uint8 collateralDecimals)",
  "function getLoan(uint256 loanId) view returns (tuple(uint256 id, address borrower, address collateralToken, uint256 collateralAmount, uint256 requestedUsdc, uint256 principalUsdc, uint256 exitValueAtOpenUsdc, uint16 haircutBpsAtOpen, uint64 requestedAt, uint64 approvedAt, uint8 status, string hcsRef))",
  "function getTotalDebt(uint256 loanId) view returns (uint256 principal, uint256 interest, uint256 total)",
  "function getBorrowerLoans(address borrower) view returns (uint256[])",
  "function configureMarket(address collateralToken, uint256 maxLoanCapUsdc, uint16 liquidationThresholdBps, uint16 annualInterestBps, uint8 collateralDecimals, bool enabled)",
  "function associateHtsToken(address token)",
  "function fundLiquidity(uint256 amountUsdc)",
  "function withdrawLiquidity(uint256 amountUsdc)",
  "function requestLoan(address collateralToken, uint256 collateralAmount, uint256 requestedUsdc) returns (uint256)",
  "function approveLoan(uint256 loanId, uint256 approvedUsdc, uint256 exitValueUsdc, uint16 haircutBps, string hcsRef)",
  "function rejectLoan(uint256 loanId, string reason, string hcsRef)",
  "function repayLoan(uint256 loanId)",
  "function liquidateChunk(uint256 loanId, uint256 collateralChunk, uint256 minUsdcOut, bytes swapPath, string hcsRef)",
  "function pauseMarket(address collateralToken, string reason, string hcsRef)",
  "function unpauseMarket(address collateralToken, string reason, string hcsRef)",
  "function setAgent(address newAgent)",
] as const;

export const QUOTER_V2_ABI = [
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
] as const;

export const MOCK_ORACLE_ABI = [
  "function getPrice(address token) view returns (uint256 priceE8, uint256 updatedAt)",
  "function setPrice(address token, uint256 priceE8)",
] as const;

export const ENSV2_PERMISSIONED_RESOLVER_ABI = [
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function setText(bytes name, string key, string value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function resolve(bytes name, bytes data) view returns (bytes)",
  "function multicall(bytes[] calls) returns (bytes[] results)",
  "function decodeSetter(bytes setter) pure returns (bytes arg, uint256 resource, uint256 roleBitmap)",
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function grantRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)",
  "function roles(uint256 resource, address account) view returns (uint256)",
  "function grantRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function revokeRoles(uint256 resource, uint256 roleBitmap, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
] as const;

export const ENSIP10_TEXT_ABI = [
  "function text(bytes32 node, string key) view returns (string)",
] as const;

export const ENSV2_UNIVERSAL_RESOLVER_ABI = [
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
  "function findResolver(bytes name) view returns (address resolver, bytes32 node, uint256 offset)",
] as const;

export const ENSV2_VERIFIABLE_FACTORY_ABI = [
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address proxy)",
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
  "function verifyContract(address proxy) view returns (address implementation)",
] as const;

export const ERC20_MINIMAL_ABI = [
  "function approve(address spender, uint256 value) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function decimals() view returns (uint8)",
] as const;
