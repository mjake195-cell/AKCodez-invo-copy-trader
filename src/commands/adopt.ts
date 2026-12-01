import 'dotenv/config';
import { validateEnv, INVO_TOKEN, INVO_REFRESH_TOKEN } from '../env.js';
import * as hl from '../hl-client.js';
import * as invo from '../invo-client.js';
import { LEDGER_FILE, loadLedger, saveLedger } from '../ledger.js';

/**
 * adopt <coin> --source=<traderShortId> [--portfolio=<uuid>] [--creator=<uuid>]
 *
 * Take over a position you opened yourself, e.g. by mimicking a trader in the Invo
 * app (so the app shows the trader's avatar and sends you his update notifications).
 * It records the position, exactly as it is now on Hyperliquid, in positions.json,
 * linked to the trader's trade. From then on monitor.ts watches that trade, and
 * resize.ts / close.ts copy the trader's adds, trims and close onto this position.
 *
 * Only the trader's updates made AFTER adopting are copied: the adoption time is
 * used as the trade's mimicStartedAt.
 *
 * Read-only towards the exchange and Invo: it places no order.
 */

validateEnv();
if (INVO_TOKEN) invo.setToken(INVO_TOKEN);
if (INVO_REFRESH_TOKEN) invo.setRefreshToken(INVO_REFRESH_TOKEN);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(message: string, extra: Record<string, unknown> = {}): never {
  console.log(JSON.stringify({ status: 'refused', reason: message, ...extra }));
  process.exit(1);
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (const a of argv) {
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const [k, ...v] = a.slice(2).split('=');
    if (!['source', 'portfolio', 'creator'].includes(k) || v.length === 0) fail(`Unknown or empty flag: ${a}`);
    flags.set(k, v.join('='));
  }
  const coin = positional[0]?.toUpperCase();
  const source = flags.get('source') ?? '';
  const portfolioId = flags.get('portfolio') ?? null;
  const creatorInvoUserId = flags.get('creator') ?? null;
  if (!coin || positional.length !== 1 || !source) {
    console.error('Usage: adopt <coin> --source=<traderShortId> [--portfolio=<uuid>] [--creator=<uuid>]');
    process.exit(1);
  }
  if (!/^[A-Za-z0-9_-]{10}$/.test(source)) fail(`--source must be the trader's 10-character trade short ID, got "${source}"`);
  for (const [name, v] of [['portfolio', portfolioId], ['creator', creatorInvoUserId]] as const) {
    if (v && !UUID.test(v)) fail(`--${name} must be a UUID, got "${v}"`);
  }

  const wallet = process.env.WALLET_ADDRESS ?? '';
  if (!wallet) fail('Missing WALLET_ADDRESS in .env');

  // A damaged ledger is fatal, as in trade.ts: never overwrite it blindly.
  const ledger = loadLedger();
  if (ledger.open[coin]) {
    fail(`positions.json already has an open ${coin} position (linked to ${ledger.open[coin].source.traderBaseShortId}). Close or archive it first.`);
  }

  const account = await hl.getAccountState(wallet);
  const pos = account.positions.find((p: any) => p.coin === coin);
  if (!pos) fail(`No open ${coin} position on Hyperliquid to adopt.`);
  const szi = parseFloat(pos.szi);
  const side: 'long' | 'short' = szi > 0 ? 'long' : 'short';
  const size = Math.abs(szi);
  const entryPx = parseFloat(pos.entryPx);
  const leverage = Number(pos.leverage?.value ?? 0);

  // Check the trader's trade is one Invo knows, and take the portfolio/creator from it if not given.
  const adoptedAt = new Date().toISOString();
  const res = await invo.getTradeUpdates([{ baseShortId: source, mimicStartedAt: adoptedAt }]);
  const info = res?.data?.[0];
  if (!res?.success || !info) fail(`Invo does not know a trade with short ID ${source}.`, { invo: res });
  if (info.investmentBaseShortId && info.investmentBaseShortId !== source) {
    fail(`Invo answered for a different trade (${info.investmentBaseShortId}) than ${source}.`);
  }
  const lastUpdate = (info.updates ?? []).at(-1);
  if (lastUpdate?.updateType === 'close') fail(`The trader's trade ${source} is already closed.`);

  ledger.open[coin] = {
    coin,
    side,
    size,
    avgPx: entryPx,
    leverage,
    openedAt: adoptedAt,
    updatedAt: adoptedAt,
    source: {
      traderBaseShortId: source,
      portfolioId: portfolioId ?? info.portfolioId ?? null,
      creatorInvoUserId: creatorInvoUserId ?? info.creatorAppUserId ?? null,
    },
    invoPositionRecordId: null,
    fills: [{ at: adoptedAt, size, px: entryPx, clientTxId: 'adopted' }],
    adoptedFromApp: true,
  };
  saveLedger(ledger);

  console.log(JSON.stringify({
    status: 'adopted',
    ledgerFile: LEDGER_FILE,
    coin,
    side,
    size,
    entryPx,
    leverage,
    positionValueUsd: Math.round(Math.abs(parseFloat(pos.positionValue ?? String(size * entryPx))) * 100) / 100,
    traderTrade: source,
    portfolioId: ledger.open[coin].source.portfolioId,
    creatorInvoUserId: ledger.open[coin].source.creatorInvoUserId,
    copiesUpdatesAfter: adoptedAt,
  }));
}

main()
  .catch(e => { console.log(JSON.stringify({ status: 'error', reason: e.message })); process.exitCode = 1; })
  .then(() => process.stdout.write('', () => process.exit()));
