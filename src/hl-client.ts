import { Hyperliquid } from 'hyperliquid';

const INVO_BUILDER = { address: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', fee: 35 };

// SDK expects "SOL-PERP" format; REST API uses "SOL"
function toSdkCoin(coin: string): string {
  return coin.includes('-') ? coin : `${coin}-PERP`;
}

let sdk: Hyperliquid | null = null;

// --- Retries -------------------------------------------------------------------
// Hyperliquid rate-limits bursts of requests with HTTP 429 (seen 2026-12-01 when a
// close came right after several resizes). A 429 is rejected before Hyperliquid
// handles the request, so retrying it can never place an order twice.

const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 8000]; // 5 retries, ~23 s in total

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** True for a rate-limit rejection, however the SDK or fetch reports it. */
export function isRateLimited(e: any): boolean {
  if (!e) return false;
  if (e.code === 429 || e.status === 429 || e.response?.status === 429) return true;
  return /\b429\b|rate.?limit|too many requests/i.test(String(e.message ?? e));
}

/**
 * Run an exchange action (order, leverage change, SDK connect), retrying only when
 * Hyperliquid rejected it for rate limiting. Any other error is thrown at once:
 * after a timeout, for example, we can't know whether the order went through.
 */
async function withRateLimitRetry<T>(action: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result: any = await fn();
      // The SDK sometimes returns {status:'err', response:'...rate limit...'} instead of throwing.
      if (result?.status === 'err' && isRateLimited(result.response) && attempt < RETRY_DELAYS_MS.length) {
        console.error(`[hl] ${action}: rate limited, retry ${attempt + 1}/${RETRY_DELAYS_MS.length}`);
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      return result;
    } catch (e: any) {
      if (!isRateLimited(e) || attempt >= RETRY_DELAYS_MS.length) throw e;
      console.error(`[hl] ${action}: rate limited, retry ${attempt + 1}/${RETRY_DELAYS_MS.length}`);
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
}

/**
 * POST to Hyperliquid's read-only info API. Reads are always safe to repeat, so
 * rate limits, server errors, network errors and empty or garbled answers are all retried.
 */
async function infoPost<T>(body: object, isValid: (data: any) => boolean, what: string): Promise<T> {
  let lastError = '';
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
    try {
      const resp = await fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (resp.status === 429 || resp.status >= 500) {
        lastError = `HTTP ${resp.status}`;
        continue;
      }
      const data = await resp.json();
      if (isValid(data)) return data as T;
      lastError = `unexpected response (HTTP ${resp.status}): ${JSON.stringify(data)?.slice(0, 100)}`;
    } catch (e: any) {
      lastError = e?.message ?? String(e);
    }
  }
  throw new Error(`Could not get ${what} from Hyperliquid: ${lastError}`);
}

const isObject = (d: any) => !!d && typeof d === 'object' && !Array.isArray(d);

// --- SDK -----------------------------------------------------------------------

export async function connect(agentKey: string, walletAddress: string): Promise<Hyperliquid> {
  sdk = new Hyperliquid({
    privateKey: agentKey,
    walletAddress,
    enableWs: false,
  });
  const s = sdk;
  await withRateLimitRetry('connect', () => s.connect());
  return sdk;
}

export function getSdk(): Hyperliquid {
  if (!sdk) throw new Error('HL SDK not connected. Call connect() first.');
  return sdk;
}

// --- Info (read-only) ------------------------------------------------------------

export async function getMeta() {
  return infoPost<{ universe: { name: string; szDecimals: number; maxLeverage: number }[] }>(
    { type: 'meta' },
    d => isObject(d) && Array.isArray(d.universe),
    'coin data',
  );
}

export async function getAllMids(): Promise<Record<string, string>> {
  // Hyperliquid occasionally answers with `null` (seen 2026-12-01); infoPost retries that too.
  return infoPost<Record<string, string>>({ type: 'allMids' }, isObject, 'prices');
}

async function getClearinghouseState(wallet: string): Promise<any> {
  return infoPost<any>(
    { type: 'clearinghouseState', user: wallet },
    d => isObject(d) && Array.isArray(d.assetPositions),
    'account state',
  );
}

export async function getPositions(wallet: string) {
  const data = await getClearinghouseState(wallet);
  return data.assetPositions
    .filter((p: any) => parseFloat(p.position.szi) !== 0)
    .map((p: any) => p.position);
}

export interface UserFill {
  coin: string;
  time: number;           // ms since epoch
  dir: string;            // "Open Long", "Close Short", ...
  sz: string;
  px: string;
  startPosition: string;  // signed position size before this fill
}

/** The wallet's recent fills, newest first. */
export async function getUserFills(wallet: string): Promise<UserFill[]> {
  return infoPost<UserFill[]>({ type: 'userFills', user: wallet }, d => Array.isArray(d), 'fills');
}

/**
 * When the position currently open in `coin` was opened: the time of the newest
 * fill that started from a flat position. Null if the fills don't go back that far.
 */
export async function getPositionOpenedAt(wallet: string, coin: string): Promise<string | null> {
  const fills = (await getUserFills(wallet)).filter(f => f.coin === coin).sort((a, b) => b.time - a.time);
  const opening = fills.find(f => parseFloat(f.startPosition) === 0);
  return opening ? new Date(opening.time).toISOString() : null;
}

/** Free margin and positions for a wallet (Hyperliquid clearinghouseState). */
export async function getAccountState(wallet: string) {
  const data = await getClearinghouseState(wallet);
  return {
    withdrawable: parseFloat(data.withdrawable ?? '0'),
    positions: (data.assetPositions ?? [])
      .filter((p: any) => parseFloat(p.position.szi) !== 0)
      .map((p: any) => p.position),
  };
}

/** The SDK returns Hyperliquid's {status:'err'} answers instead of throwing; turn them into errors. */
function assertOk(result: any, action: string) {
  if (!result || result.status !== 'ok') {
    const reason = typeof result?.response === 'string' ? result.response : (JSON.stringify(result) ?? 'No response from Hyperliquid');
    throw new Error(`Hyperliquid rejected ${action}: ${reason}`);
  }
  return result;
}

export async function setLeverage(coin: string, leverage: number) {
  const s = getSdk();
  const result = await withRateLimitRetry(`leverage ${leverage}x on ${coin}`, () =>
    s.exchange.updateLeverage(toSdkCoin(coin), 'isolated', leverage),
  );
  return assertOk(result, `leverage ${leverage}x on ${coin}`);
}

export type OrderOutcome =
  | { kind: 'filled'; filledSz: number; avgPx: number; oid: number }
  | { kind: 'resting'; oid: number }
  | { kind: 'error'; error: string };

/** Read the per-order status out of an order response (filled / resting / error). */
export function parseOrderOutcome(result: any): OrderOutcome {
  if (!result || result.status !== 'ok') {
    const reason = typeof result?.response === 'string' ? result.response : (JSON.stringify(result) ?? 'No response from Hyperliquid');
    return { kind: 'error', error: reason };
  }
  const st = result.response?.data?.statuses?.[0];
  if (st?.filled) {
    return {
      kind: 'filled',
      filledSz: parseFloat(st.filled.totalSz),
      avgPx: parseFloat(st.filled.avgPx),
      oid: st.filled.oid,
    };
  }
  if (st?.resting) return { kind: 'resting', oid: st.resting.oid };
  return { kind: 'error', error: st?.error ?? `Unrecognised order response: ${JSON.stringify(result)}` };
}

export async function placeMarketOrder(
  coin: string,
  isBuy: boolean,
  size: string,
  slippagePct = 0.02,
) {
  const mids = await getAllMids();
  const mid = parseFloat(mids[coin]);
  if (!mid) throw new Error(`No mid price for ${coin}`);

  const rawPx = isBuy ? mid * (1 + slippagePct) : mid * (1 - slippagePct);
  const limitPx = parseFloat(rawPx.toPrecision(5)).toString();

  const s = getSdk();
  // The limit price stays the one computed above: if the retries take a while and
  // the price runs away by more than the slippage, the IOC order simply doesn't fill.
  return withRateLimitRetry(`${isBuy ? 'buy' : 'sell'} ${size} ${coin}`, () =>
    s.exchange.placeOrder({
      coin: toSdkCoin(coin),
      is_buy: isBuy,
      sz: parseFloat(size),
      limit_px: parseFloat(limitPx),
      order_type: { limit: { tif: 'Ioc' } },
      reduce_only: false,
      grouping: 'na',
      builder: INVO_BUILDER,
    }),
  );
}

export async function closePosition(coin: string, wallet: string) {
  const positions = await getPositions(wallet);
  const pos = positions.find((p: any) => p.coin === coin);
  if (!pos) throw new Error(`No open position for ${coin}`);

  const isLong = parseFloat(pos.szi) > 0;
  // Use Hyperliquid's own size string (already at the coin's decimals) rather than
  // number.toString(), which turns tiny sizes into "1e-7" notation that HL rejects.
  const size = String(pos.szi).replace(/^-/, '');

  // Close = opposite direction
  return placeMarketOrder(coin, !isLong, size, 0.02);
}

export { INVO_BUILDER };
