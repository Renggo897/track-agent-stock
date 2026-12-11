// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IB20Like {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
    function decimals() external view returns (uint8);
    function symbol() external view returns (string memory);
}

/// @title StockDEX
/// @notice Constant-product pools of a Base-issued B20 stock token against a test USD,
/// decimals-aware so six-decimal B20 assets price correctly. Every swap carries the
/// agent's written reason in the event log, so the reasoning trail is on-chain.
contract StockDEX {
    struct Pool {
        uint256 stock;   // raw token units
        uint256 usd;     // raw usd units
        uint8 sDec;
        uint8 uDec;
    }

    address public immutable usd;
    address public immutable owner;
    mapping(address => Pool) public pools;
    address[] public tokens;

    event PoolSeeded(address indexed token, uint256 stock, uint256 usd, uint256 priceE18);
    event AgentSwap(
        address indexed agent,
        address indexed token,
        bool isBuy,
        uint256 amountIn,
        uint256 amountOut,
        uint256 priceE18,
        string reason
    );

    constructor(address _usd) {
        usd = _usd;
        owner = msg.sender;
    }

    function tokenCount() external view returns (uint256) {
        return tokens.length;
    }

    function _norm(uint256 amount, uint8 dec) internal pure returns (uint256) {
        if (dec == 18) return amount;
        if (dec < 18) return amount * (10 ** (18 - dec));
        return amount / (10 ** (dec - 18));
    }

    function _denorm(uint256 norm, uint8 dec) internal pure returns (uint256) {
        if (dec == 18) return norm;
        if (dec < 18) return norm / (10 ** (18 - dec));
        return norm * (10 ** (dec - 18));
    }

    function seedPool(address token, uint256 stockAmt, uint256 usdAmt) external {
        require(msg.sender == owner, "owner");
        require(pools[token].stock == 0, "seeded");
        require(IB20Like(token).transferFrom(msg.sender, address(this), stockAmt), "xfer stock");
        require(IB20Like(usd).transferFrom(msg.sender, address(this), usdAmt), "xfer usd");
        pools[token] = Pool(stockAmt, usdAmt, IB20Like(token).decimals(), IB20Like(usd).decimals());
        tokens.push(token);
        emit PoolSeeded(token, stockAmt, usdAmt, price(token));
    }

    /// @notice USD price of one whole stock token, 18 decimals.
    function price(address token) public view returns (uint256) {
        Pool memory p = pools[token];
        if (p.stock == 0) return 0;
        uint256 s = _norm(p.stock, p.sDec);
        uint256 u = _norm(p.usd, p.uDec);
        return (u * 1e18) / s;
    }

    /// @notice Output amount for a given raw input, 0.3% fee, in raw units.
    function quote(address token, bool isBuy, uint256 amountIn) public view returns (uint256) {
        Pool memory p = pools[token];
        require(p.stock > 0 && p.usd > 0, "no pool");
        uint256 inNorm = _norm(amountIn, isBuy ? p.uDec : p.sDec);
        uint256 inAfterFee = (inNorm * 997) / 1000;
        uint256 s = _norm(p.stock, p.sDec);
        uint256 u = _norm(p.usd, p.uDec);
        if (isBuy) {
            return _denorm((s * inAfterFee) / (u + inAfterFee), p.sDec);
        }
        return _denorm((u * inAfterFee) / (s + inAfterFee), p.uDec);
    }

    function swap(address token, bool isBuy, uint256 amountIn, string calldata reason) external returns (uint256 out) {
        Pool storage p = pools[token];
        require(p.stock > 0 && p.usd > 0, "no pool");
        require(amountIn > 0, "amount");
        out = quote(token, isBuy, amountIn);
        require(out > 0, "out");
        if (isBuy) {
            require(IB20Like(usd).transferFrom(msg.sender, address(this), amountIn), "xfer usd in");
            p.usd += amountIn;
            p.stock -= out;
            require(IB20Like(token).transfer(msg.sender, out), "xfer stock out");
        } else {
            require(IB20Like(token).transferFrom(msg.sender, address(this), amountIn), "xfer stock in");
            p.stock += amountIn;
            p.usd -= out;
            require(IB20Like(usd).transfer(msg.sender, out), "xfer usd out");
        }
        emit AgentSwap(msg.sender, token, isBuy, amountIn, out, price(token), reason);
    }
}
