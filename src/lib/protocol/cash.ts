/**
 * The one "Cash" figure the header shows: what's free in trading. The deposit wallet is shown apart as
 * "arriving" (it is swept into trading on its own), never added in: that double counted (B21).
 */
export function cashView(tradingFree: number | undefined, funds: { app: number; wallet: number; inOrders: number } | undefined, hasFunds: boolean) {
  const total = tradingFree ?? 0;
  return {
    total,
    trading: total,
    arriving: hasFunds ? (funds?.wallet ?? 0) : 0,
    available: funds ? funds.app + funds.wallet : total,
    inOrders: funds?.inOrders ?? 0,
  };
}
