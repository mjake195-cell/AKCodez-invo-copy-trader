import { Hyperliquid } from 'hyperliquid';

const INVO_BUILDER = { address: '0x557edb253b1d7ed5f15b248a5a3fd919fa5d3c81', fee: 35 };

// SDK expects "SOL-PERP" format; REST API uses "SOL"
function toSdkCoin(coin: string): string {
  return coin.includes('-') ? coin : `${coin}-PERP`;
}

let sdk: Hyperliquid | null = null;

export async function connect(agentKey: string, walletAddress: string): Promise<Hyperliquid> {
  sdk = new Hyperliquid({
    privateKey: agentKey,
    walletAddress,
    enableWs: false,
  });
  await sdk.connect();
  return sdk;
}

export function getSdk(): Hyperliquid {
  if (!sdk) throw new Error('HL SDK not connected. Call connect() first.');
  return sdk;
}

export async function getMeta() {
  const resp = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'meta' }),
  });
  return (await resp.json()) as { universe: { name: string; szDecimals: number; maxLeverage: number }[] };
}

export async function getAllMids(): Promise<Record<string, string>> {
  // Hyperliquid occasionally answers with `null` (seen 2026-12-01), which made
  // trade.ts fail with "Cannot read properties of null". Retry a few times.
  let lastError = '';
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const resp = await fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'allMids' }),
      });
      const data = await resp.json();
      if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, string>;
      lastError = `unexpected response (HTTP ${resp.status}): ${JSON.stringify(data)?.slice(0, 100)}`;
    } catch (e: any) {
      lastError = e?.message ?? String(e);
    }
    await new Promise(r => setTimeout(r, 500 * attempt));
  }
  throw new Error(`Could not get prices from Hyperliquid: ${lastError}`);
}

export async function getPositions(wallet: string) {
  const resp = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'clearinghouseState', user: wallet }),
  });
  const data = await resp.json();
  return data.assetPositions
    .filter((p: any) => parseFloat(p.position.szi) !== 0)
    .map((p: any) => p.position);
}

/** Free margin and positions for a wallet (Hyperliquid clearinghouseState). */
export async function getAccountState(wallet: string) {
  const resp = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'clearinghouseState', user: wallet }),
  });
  const data = await resp.json();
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
  const result = await s.exchange.updateLeverage(toSdkCoin(coin), 'isolated', leverage);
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
  return s.exchange.placeOrder({
    coin: toSdkCoin(coin),
    is_buy: isBuy,
    sz: parseFloat(size),
    limit_px: parseFloat(limitPx),
    order_type: { limit: { tif: 'Ioc' } },
    reduce_only: false,
    grouping: 'na',
    builder: INVO_BUILDER,
  });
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
