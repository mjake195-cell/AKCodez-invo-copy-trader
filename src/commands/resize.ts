import 'dotenv/config';
import { spawnSync } from 'child_process';
import { dirname, join } from 'path';
import * as hl from '../hl-client.js';
import { LEDGER_FILE, loadLedger, saveLedger } from '../ledger.js';
import { planResize, DEFAULT_MAX_INCREASE_RATIO } from '../resize-plan.js';

/**
 * resize <coin> <ratio> [--update=<updateId>] [--posted-at=<ISO time>] [--max-increase-ratio=<n>] [--max-add-age=<seconds>] [--dry-run]
 *
 * Copy a trader's increase or reduce: scale the position this agent opened in
 * <coin> by <ratio> (the signal's ratio = trader's position after / before).
 * An increase runs trade.ts --add; a reduce runs close.ts --size=…, so every
 * safety check in those commands still applies. --dry-run only prints the plan.
 *
 * --posted-at=<signal.postedAt>: when the trader made the update. An add older than
 * --max-add-age seconds (default 120, or MAX_ADD_AGE_SECONDS in .env) is skipped, since
 * the price has moved on; a reduce is copied at any age. Always pass it for an add.
 *
 * An add that is refused (e.g. not enough margin) is still marked as handled, so it is
 * never bought late once margin frees up. A refused reduce is not marked, so it can be retried.
 */
const DEFAULT_MAX_ADD_AGE_SECONDS = 120;
const MIN_NOTIONAL_USD = 10;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  // --update=<updateId>: the signal's updateId. Each one is applied at most once,
  // so a retry or a repeated signal can never double an increase or a reduce.
  const updateArg = argv.find(a => a.startsWith('--update='));
  const updateId = updateArg ? updateArg.slice('--update='.length) || null : null;
  // --max-increase-ratio=<n>: skip an add when the trader multiplies his position
  // by more than n in one go (default DEFAULT_MAX_INCREASE_RATIO, or MAX_INCREASE_RATIO in .env).
  const maxArg = argv.find(a => a.startsWith('--max-increase-ratio='));
  const maxIncreaseRatio = Number(maxArg ? maxArg.split('=')[1] : (process.env.MAX_INCREASE_RATIO ?? DEFAULT_MAX_INCREASE_RATIO));
  if (!(maxIncreaseRatio > 1)) fail(`--max-increase-ratio must be a number above 1, got ${maxArg ?? process.env.MAX_INCREASE_RATIO}`);
  const postedArg = argv.find(a => a.startsWith('--posted-at='));
  const postedAt = postedArg ? Date.parse(postedArg.slice('--posted-at='.length)) : null;
  if (postedArg && Number.isNaN(postedAt)) fail(`--posted-at must be an ISO time, got ${postedArg}`);
  const ageArg = argv.find(a => a.startsWith('--max-add-age='));
  const maxAddAge = Number(ageArg ? ageArg.split('=')[1] : (process.env.MAX_ADD_AGE_SECONDS ?? DEFAULT_MAX_ADD_AGE_SECONDS));
  if (!(maxAddAge > 0)) fail(`--max-add-age must be a number of seconds above 0, got ${ageArg ?? process.env.MAX_ADD_AGE_SECONDS}`);
  const known = ['--update=', '--max-increase-ratio=', '--posted-at=', '--max-add-age='];
  const unknownFlag = argv.find(a => a.startsWith('--') && a !== '--dry-run' && !known.some(k => a.startsWith(k)));
  if (unknownFlag) fail(`Unknown option ${unknownFlag}`);
  const [coin, ratioStr] = argv.filter(a => !a.startsWith('--'));
  if (!coin || !ratioStr) {
    fail('Usage: resize <coin> <ratio> [--update=<updateId>] [--posted-at=<ISO time>] [--max-increase-ratio=<n>] [--max-add-age=<seconds>] [--dry-run]   (ratio = trader position after / before)');
  }
  const ratio = Number(ratioStr);

  let mine;
  try {
    mine = loadLedger().open[coin];
  } catch (e: any) {
    fail(`Cannot read ${LEDGER_FILE}: ${e.message}. Fix or restore it first.`);
  }
  if (!mine) fail(`Refusing: no ${coin} position opened by this agent in ${LEDGER_FILE}`);
  if (updateId && (mine.appliedUpdates ?? []).includes(updateId)) {
    fail(`Refusing: update ${updateId} was already applied to ${coin}. Not resizing again`);
  }

  const meta = await hl.getMeta();
  const asset = meta.universe.find(a => a.name === coin);
  if (!asset) fail(`Unknown coin: ${coin}`);
  const price = parseFloat((await hl.getAllMids())[coin]);
  if (!price) fail(`No mid price for ${coin}`);

  let plan = planResize({ ourSize: mine.size, ratio, szDecimals: asset.szDecimals, price, minNotionalUsd: MIN_NOTIONAL_USD, maxIncreaseRatio });
  const ageSeconds = postedAt === null ? null : Math.round((Date.now() - postedAt) / 1000);
  if (plan.action === 'add' && ageSeconds !== null && ageSeconds > maxAddAge) {
    plan = { action: 'none', reason: `The trader's add is ${ageSeconds}s old, more than the ${maxAddAge}s limit for copying an add. Skipped; later adds and trims are still copied` };
  }
  console.log(JSON.stringify({
    type: 'resize_plan',
    coin,
    side: mine.side,
    ratio,
    ageSeconds,
    currentSize: mine.size,
    price,
    dryRun,
    ...plan,
  }));

  if (dryRun) return;
  // Nothing tradeable (e.g. under the $10 minimum): count the update as handled,
  // so it isn't retried, and leave the position as it is.
  if (plan.action === 'none') {
    markApplied(coin, updateId);
    return;
  }

  // Hand off to the command that does it, with all its checks.
  const dir = dirname(process.argv[1]);
  const childArgs = plan.action === 'add'
    ? [join(dir, 'trade.ts'), coin, mine.side, plan.sizeWire, String(mine.leverage), '--add']
    : [join(dir, 'close.ts'), coin, `--size=${plan.sizeWire}`];
  const child = spawnSync('npx', ['tsx', ...childArgs], { stdio: 'inherit', env: process.env });
  process.exitCode = child.status ?? 1;
  // Record the update once an order went out (even a partial fill), so a retry
  // can't add or reduce a second time. A refused add is recorded too, so it is never
  // bought late; a refused reduce isn't, so it can be retried.
  if (child.status === 0 || plan.action === 'add' || tradedSomething(coin, mine.size)) markApplied(coin, updateId);
}

/** Did the position size change (the child traded, even if it then reported a problem)? */
function tradedSomething(coin: string, sizeBefore: number): boolean {
  try {
    const now = loadLedger().open[coin];
    return !now || Math.abs(now.size - sizeBefore) > 1e-12;
  } catch {
    return true; // can't tell: safer to treat it as applied than to risk a repeat
  }
}

function markApplied(coin: string, updateId: string | null) {
  if (!updateId) return;
  try {
    const ledger = loadLedger(); // re-read: the child command has updated it
    const pos = ledger.open[coin];
    if (!pos) return;
    pos.appliedUpdates = [...(pos.appliedUpdates ?? []), updateId];
    saveLedger(ledger);
  } catch (e: any) {
    console.error(`Warning: could not record update ${updateId} in ${LEDGER_FILE}: ${e.message}`);
    process.exitCode = 1;
  }
}

main()
  .then(() => process.stdout.write('', () => process.exit()))
  .catch(e => { console.error(e.message); process.exit(1); });
