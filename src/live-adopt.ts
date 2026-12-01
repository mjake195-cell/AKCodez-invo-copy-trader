/**
 * Matching a position the user opened in the Invo app (by mimicking a live
 * trader) to that trader's live trade, so monitor.ts can tell the agent to adopt it.
 *
 * Why this is needed: a live trader's "opened" notification carries only an
 * internal trade id. The trade's 10-character short id, which /dex/trade and
 * adopt.ts need, only appears in the post attached to his later update
 * notifications (POST /v1_0/posts/get_post_by_id → post.liveTrade.position).
 */

export interface LiveTrade {
  tradeId: string;
  shortId: string;
  coin: string;
  side: 'long' | 'short';
  leverage: number | null;
  openedAt: string;
  closedAt: string | null;
  isOpen: boolean;
  portfolioId: string | null;
  traderId: string | null;
  traderUsername: string | null;
}

/** Read a LiveTrade out of a get_post_by_id answer; null if it isn't a live-trade post. */
export function parseLiveTradePost(resp: any, notification?: any): LiveTrade | null {
  const lt = resp?.post?.liveTrade;
  const pos = lt?.position;
  if (!pos?.id || !pos?.shortId || !pos?.assetSymbol || !pos?.openedAt) return null;
  if (pos.side !== 'long' && pos.side !== 'short') return null;
  return {
    tradeId: pos.id,
    shortId: pos.shortId,
    coin: String(pos.assetSymbol).toUpperCase(),
    side: pos.side,
    leverage: typeof pos.leverage === 'number' ? pos.leverage : null,
    openedAt: pos.openedAt,
    closedAt: pos.closedAt ?? null,
    isOpen: pos.isOpen === true,
    portfolioId: lt.portfolioId ?? notification?.portfolioId ?? null,
    traderId: resp.post?.owner?.id ?? notification?.notifierId ?? null,
    traderUsername: resp.post?.owner?.username ?? notification?.notifier?.username ?? null,
  };
}

/** Allowance for clock differences between Invo and Hyperliquid. */
export const CLOCK_SLACK_MS = 60_000;

/**
 * The trader's trade our position copies: same coin and side, opened before our
 * copy (give or take the clock slack), and still open when our copy was opened.
 * If several fit, the most recently opened one wins: you copy a trade right after
 * being notified of it.
 */
export function matchLiveTrade(
  ours: { coin: string; side: 'long' | 'short'; openedAt: string },
  trades: LiveTrade[],
): LiveTrade | null {
  const ourOpen = Date.parse(ours.openedAt);
  if (Number.isNaN(ourOpen)) return null;
  const fits = trades.filter(t => {
    if (t.coin !== ours.coin || t.side !== ours.side) return false;
    const opened = Date.parse(t.openedAt);
    if (Number.isNaN(opened) || opened > ourOpen + CLOCK_SLACK_MS) return false;
    if (t.isOpen) return true;
    const closed = t.closedAt ? Date.parse(t.closedAt) : NaN;
    return !Number.isNaN(closed) && closed >= ourOpen - CLOCK_SLACK_MS;
  });
  fits.sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt));
  return fits[0] ?? null;
}
