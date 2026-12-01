import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { validateEnv, INVO_TOKEN, INVO_REFRESH_TOKEN, WALLET_ADDRESS } from '../env.js';
import * as invo from '../invo-client.js';
import * as hl from '../hl-client.js';
import { classify } from '../feed-classify.js';
import { parseTradeUpdates } from '../trade-updates.js';
import { loadLedger } from '../ledger.js';
import { LiveTrade, matchLiveTrade, parseLiveTradePost } from '../live-adopt.js';

/**
 * The copied trades this agent holds, from positions.json: which trader trade
 * each came from, and since when (only updates after we copied it matter).
 */
function heldTrades() {
  const entries: { baseShortId: string; mimicStartedAt: string }[] = [];
  const coinBySource = new Map<string, string>();
  try {
    for (const p of Object.values(loadLedger().open)) {
      if (!p.source.traderBaseShortId) continue;
      entries.push({ baseShortId: p.source.traderBaseShortId, mimicStartedAt: p.openedAt });
      coinBySource.set(p.source.traderBaseShortId, p.coin);
    }
  } catch (e: any) {
    return { entries, coinBySource, error: `Cannot read positions.json: ${e.message}` };
  }
  return { entries, coinBySource, error: null as string | null };
}

validateEnv();
if (INVO_TOKEN) invo.setToken(INVO_TOKEN);
if (INVO_REFRESH_TOKEN) invo.setRefreshToken(INVO_REFRESH_TOKEN);

interface WatchEntry {
  baseShortId: string;
  mimicStartedAt: string;
}

const POLL_INTERVAL = 5_000;
// Give up after this many failed polls in a row (~1 minute), so a dead login or
// network never leaves --wait-for-signal hanging forever.
const MAX_CONSECUTIVE_FAILURES = 12;
// How many seen ids to remember on disk (the feed only returns the newest 20).
const MAX_REMEMBERED = 2000;
// Live traders (who never post to the feed) are followed through notifications,
// read every LIVE_EVERY polls (every 10 s).
const LIVE_EVERY = 2;

// Seen posts/updates are kept on disk so a restart only skips what was already
// reported, instead of silently dropping everything posted while it was down.
const STATE_FILE = resolve(process.env.MONITOR_STATE_FILE ?? '.monitor-state.json');

interface State {
  seenPosts: string[];
  seenUpdates: string[];
  seenEvents: string[]; // "<baseShortId>:open" / "<baseShortId>:close" already reported
  seenNotifications?: string[]; // live-trader notifications already looked at (absent in older state files)
}

function loadState(): State | null {
  if (!existsSync(STATE_FILE)) return null;
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return {
      seenPosts: Array.isArray(s.seenPosts) ? s.seenPosts : [],
      seenUpdates: Array.isArray(s.seenUpdates) ? s.seenUpdates : [],
      seenEvents: Array.isArray(s.seenEvents) ? s.seenEvents : [],
      seenNotifications: Array.isArray(s.seenNotifications) ? s.seenNotifications : undefined,
    };
  } catch {
    console.error(JSON.stringify({ type: 'error', source: 'state', message: `Unreadable ${STATE_FILE}; starting fresh` }));
    return null;
  }
}

function saveState(seenPosts: Set<string>, seenUpdates: Set<string>, seenEvents: Set<string>, seenNotifications: Set<string>) {
  const state: State = {
    seenPosts: [...seenPosts].slice(-MAX_REMEMBERED),
    seenUpdates: [...seenUpdates].slice(-MAX_REMEMBERED),
    seenEvents: [...seenEvents].slice(-MAX_REMEMBERED),
    seenNotifications: [...seenNotifications].slice(-MAX_REMEMBERED),
  };
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, STATE_FILE); // atomic, so a crash mid-write can't corrupt the file
}

function ageSeconds(iso: string | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.round((Date.now() - t) / 1000);
}

async function main() {
  const args = process.argv.slice(2);
  const waitMode = args.includes('--wait-for-signal');
  const jsonArgs = args.filter(a => a.startsWith('['));

  if (jsonArgs.length === 0) {
    console.error('Usage: monitor [--wait-for-signal] <portfolioIds> [watchEntries]');
    console.error('  Portfolio IDs: \'["id1","id2"]\'  (only these portfolios\' trades are reported)');
    console.error('  Watch entries: \'[{"baseShortId":"x","mimicStartedAt":"..."}]\'');
    console.error('  Both:          \'["id1"]\'  \'[{"baseShortId":"x","mimicStartedAt":"..."}]\'');
    console.error('');
    console.error('Modes:');
    console.error('  default:             Run forever, print all signals as JSON lines');
    console.error('  --wait-for-signal:   Exit after first signal (for agent auto-notify)');
    console.error('');
    console.error(`Seen posts are remembered in ${STATE_FILE} (override with MONITOR_STATE_FILE).`);
    process.exit(1);
  }

  // Parse all JSON args — separate portfolio IDs (strings) from watch entries (objects)
  let portfolioIds: string[] = [];
  let watchEntries: WatchEntry[] = [];
  for (const arg of jsonArgs) {
    const arr = JSON.parse(arg);
    if (Array.isArray(arr) && arr.length > 0) {
      if (typeof arr[0] === 'string') portfolioIds = portfolioIds.concat(arr);
      else if (arr[0]?.baseShortId) watchEntries = watchEntries.concat(arr);
    }
  }

  const isWatchEntries = watchEntries.length > 0;
  // With no portfolio IDs given, every followed trader is reported (as before).
  const portfolioFilter = portfolioIds.length > 0 ? new Set(portfolioIds) : null;

  const saved = loadState();
  const seenPosts = new Set<string>(saved?.seenPosts ?? []);
  const seenUpdates = new Set<string>(saved?.seenUpdates ?? []);
  const seenEvents = new Set<string>(saved?.seenEvents ?? []);
  // Only on the very first run (no state file yet) are existing posts and updates
  // indexed silently; after that, anything unseen is reported, even after a restart.
  let indexing = saved === null;
  const seenNotifications = new Set<string>(saved?.seenNotifications ?? []);
  // Same for notifications, separately: older state files have none recorded.
  let indexingLive = saved?.seenNotifications === undefined;

  let pollCount = 0;
  let feedFailures = 0;
  let tradeFailures = 0;
  let liveFailures = 0;

  // Live trades resolved from notification posts (tradeId → trade), and the
  // adopt signals already given in this run (repeated after a restart if still needed).
  const liveTrades = new Map<string, LiveTrade>();
  const triedPosts = new Set<string>();
  const adoptSignalled = new Set<string>();
  const waitingReported = new Set<string>();
  const openedAtCache = new Map<string, string | null>();

  const giveUp = (source: string, failures: number, message: string) => {
    console.log(JSON.stringify({
      type: 'fatal',
      source,
      consecutiveFailures: failures,
      message: `Stopping: ${failures} failed ${source} polls in a row. Last error: ${message}`,
    }));
    process.exit(2);
  };

  const pollLive = async (held: ReturnType<typeof heldTrades>): Promise<boolean> => {
    let found = false;
    const data = await invo.getNotifications(1, 30);
    const notes: any[] = (data.items ?? []).filter((n: any) =>
      n.positionType === 'live' && (!portfolioFilter || portfolioFilter.has(n.portfolioId)));

    // (1) New live opens.
    for (const n of notes) {
      if (n.notificationType !== 'user_position_added' || seenNotifications.has(n.id)) continue;
      seenNotifications.add(n.id);
      if (indexingLive) continue;
      console.log(JSON.stringify({
        type: 'signal',
        source: 'notifications',
        poll: pollCount,
        action: 'live_open',
        postedAt: n.createdAt ?? null,
        ageSeconds: ageSeconds(n.createdAt),
        coin: n.ticker ?? null,
        trader: { id: n.notifierId ?? null, username: n.notifier?.username ?? null },
        portfolioId: n.portfolioId ?? null,
        tradeId: n.tradeId ?? null,
        note: 'Live trader opened a trade. It cannot be copied from here: ask the user to mimic it in the Invo app; monitor then reports "adopt" for the copy.',
      }));
      found = true;
    }

    // (2) Positions on Hyperliquid that this agent doesn't manage yet.
    const ledgerCoins = new Set(Object.values(loadLedger().open).map(p => p.coin));
    const account = await hl.getAccountState(WALLET_ADDRESS);
    const unmanaged = account.positions.filter((p: any) => !ledgerCoins.has(p.coin));
    if (unmanaged.length === 0) return found;

    // Resolve the trades behind notifications that carry a post (update / close
    // notifications do; "opened" ones don't), for the coins we need.
    const coinsNeeded = new Set(unmanaged.map((p: any) => p.coin));
    for (const n of notes) {
      if (!n.postId || triedPosts.has(n.postId) || !coinsNeeded.has(String(n.ticker).toUpperCase())) continue;
      if (n.tradeId && liveTrades.has(n.tradeId)) continue;
      triedPosts.add(n.postId);
      const trade = parseLiveTradePost(await invo.getPostById(n.postId), n);
      if (trade) liveTrades.set(trade.tradeId, trade);
    }

    for (const pos of unmanaged) {
      const szi = parseFloat(pos.szi);
      const side: 'long' | 'short' = szi > 0 ? 'long' : 'short';
      const key = `${pos.coin}:${pos.szi}:${pos.entryPx}`;
      if (!openedAtCache.has(key)) openedAtCache.set(key, await hl.getPositionOpenedAt(WALLET_ADDRESS, pos.coin));
      const openedAt = openedAtCache.get(key);
      if (!openedAt) {
        if (!waitingReported.has(key)) {
          waitingReported.add(key);
          console.log(JSON.stringify({ type: 'unmanaged_position', coin: pos.coin, side, size: Math.abs(szi), reason: 'Cannot find when this position was opened in the recent fills; adopt it by hand if it is a copy.' }));
        }
        continue;
      }
      const match = matchLiveTrade({ coin: pos.coin, side, openedAt }, [...liveTrades.values()]);
      if (!match) {
        if (!waitingReported.has(key)) {
          waitingReported.add(key);
          console.log(JSON.stringify({
            type: 'unmanaged_position', coin: pos.coin, side, size: Math.abs(szi), openedAt,
            reason: 'Not managed by this agent and no matching live trade yet. If it is a copy of a live trader, the trade is found from his first update notification.',
          }));
        }
        continue;
      }
      const signalKey = `${pos.coin}:${match.shortId}:${openedAt}`;
      if (adoptSignalled.has(signalKey)) continue;
      adoptSignalled.add(signalKey);
      console.log(JSON.stringify({
        type: 'signal',
        source: 'notifications',
        poll: pollCount,
        action: 'adopt',
        coin: pos.coin,
        side,
        size: Math.abs(szi),
        entryPx: parseFloat(pos.entryPx),
        positionOpenedAt: openedAt,
        traderBaseShortId: match.shortId,
        trader: { id: match.traderId, username: match.traderUsername },
        portfolioId: match.portfolioId,
        traderTrade: { side: match.side, leverage: match.leverage, openedAt: match.openedAt, isOpen: match.isOpen, closedAt: match.closedAt },
        command: `adopt.ts ${pos.coin} --source=${match.shortId} --since=${openedAt}${match.isOpen ? '' : ' --allow-closed'}`,
      }));
      found = true;
    }
    return found;
  };

  const poll = async (): Promise<boolean> => {
    pollCount++;
    let signalFound = false;
    let feedOk = false;

    // Poll /dex/trade for the trades we copied (from positions.json, re-read every
    // poll) plus any watch entries given on the command line. This is the only
    // place a trader's partial closes show up; the feed never posts them.
    const held = heldTrades();
    // Without positions.json we can't watch the trades we hold, so stop rather than
    // silently miss their reduces and closes.
    if (held.error) giveUp('positions', 1, held.error);
    const entries = [...watchEntries, ...held.entries.filter(e => !watchEntries.some(w => w.baseShortId === e.baseShortId))];
    if (entries.length > 0) {
      try {
        const data = await invo.getTradeUpdates(entries);
        for (const ev of parseTradeUpdates(data)) {
          if (seenUpdates.has(ev.id)) continue;
          seenUpdates.add(ev.id);
          if (ev.kind === 'ignore') continue; // TP/SL edits: nothing to copy
          if (ev.kind === 'unknown') {
            console.log(JSON.stringify({
              type: 'skipped',
              poll: pollCount,
              traderBaseShortId: ev.traderBaseShortId,
              reason: `Unrecognised trade update type "${ev.updateType}"`,
            }));
            continue;
          }
          // Report each trade's close once, whether it comes from here or the feed.
          if (ev.action === 'close') {
            const eventKey = `${ev.traderBaseShortId}:close`;
            if (seenEvents.has(eventKey)) continue;
            seenEvents.add(eventKey);
          }
          console.log(JSON.stringify({
            type: 'signal',
            source: 'trade_updates',
            poll: pollCount,
            updateId: ev.id,
            postedAt: ev.updatedAt,
            ageSeconds: ageSeconds(ev.updatedAt ?? undefined),
            action: ev.action,
            coin: held.coinBySource.get(ev.traderBaseShortId) ?? null,
            traderBaseShortId: ev.traderBaseShortId,
            ratio: ev.ratio,
            traderPositionSize: { before: ev.sizeBefore, after: ev.sizeAfter },
            closePrice: ev.closePrice,
            reasonClosed: ev.reasonClosed,
          }));
          signalFound = true;
        }
        tradeFailures = 0;
      } catch (e: any) {
        tradeFailures++;
        console.error(JSON.stringify({ type: 'error', source: 'trade', consecutiveFailures: tradeFailures, message: e.message }));
        if (tradeFailures >= MAX_CONSECUTIVE_FAILURES) giveUp('trade', tradeFailures, e.message);
      }
    }

    // Poll feed for trade signals from followed traders
    try {
      const data = await invo.getFeed('following', null, 20);
      const posts = data.items ?? [];
      for (const post of posts) {
        if (seenPosts.has(post.id)) continue;
        seenPosts.add(post.id);

        // Skip non-trade posts (photos, text, etc.)
        const update = post.update;
        if (!update || !update.ticker) continue;

        // Don't report posts that already existed on the first-ever run
        if (indexing) continue;

        // Only process verified trades
        if (!update.verifiedTrade) continue;

        // Only the requested portfolios
        if (portfolioFilter && !portfolioFilter.has(update.portfolio?.id)) continue;

        // A missing direction used to be reported as "short"; skip it instead.
        if (typeof update.directionLong !== 'boolean') {
          console.log(JSON.stringify({
            type: 'skipped',
            poll: pollCount,
            postId: post.id,
            coin: update.ticker,
            reason: 'Post has no trade direction (directionLong missing)',
          }));
          continue;
        }

        const event = classify(update);
        if (event.kind === 'ignore') continue; // TP/SL/notes edits: nothing to copy
        if (event.kind === 'unknown') {
          console.log(JSON.stringify({
            type: 'skipped',
            poll: pollCount,
            postId: post.id,
            coin: update.ticker,
            reason: `Unrecognised trade change (${event.changedFields.join(', ') || 'no fields'})`,
          }));
          continue;
        }
        const action = event.kind;
        const isOpen = update.isOpen === true;

        // Trades we copied are followed through /dex/trade (above), which also sees
        // partial closes; ignore their feed posts so nothing is reported twice.
        if (held.coinBySource.has(update.baseShortId)) continue;

        // The update fields show the trade as it is NOW, not when the post was made.
        // Don't copy an open or add-on for a trade the trader has already closed
        // (this happens when a restart catches up on older posts).
        if ((action === 'open' || action === 'increase' || action === 'reduce') && !isOpen) {
          console.log(JSON.stringify({
            type: 'skipped',
            poll: pollCount,
            postId: post.id,
            coin: update.ticker,
            reason: `"${action}" post for a trade that has since closed`,
          }));
          continue;
        }

        // Report each trade's open and close only once.
        if (action === 'open' || action === 'close') {
          const eventKey = `${update.baseShortId}:${action}`;
          if (seenEvents.has(eventKey)) continue;
          seenEvents.add(eventKey);
        }

        console.log(JSON.stringify({
          type: 'signal',
          poll: pollCount,
          postId: post.id,
          postedAt: post.createdAt ?? null,
          ageSeconds: ageSeconds(post.createdAt),
          action,
          owner: {
            id: update.owner?.id ?? post.owner?.id,
            username: update.owner?.username ?? post.owner?.username,
          },
          trade: {
            coin: update.ticker,
            name: update.name,
            side: update.directionLong ? 'long' : 'short',
            leverage: update.leverage,
            entryPrice: update.entryPrice,
            closingPrice: update.closingPrice ?? null,
            entrySize: update.entrySize,
            previousEntrySize: event.previousEntrySize ?? null,
            reasonClosed: action === 'close' ? (update.reasonClosed ?? null) : null,
            isOpen,
          },
          portfolio: {
            id: update.portfolio?.id,
            title: update.portfolio?.title,
            winRate: update.portfolio?.winRate,
            closedPositions: update.portfolio?.closedPositionsCount,
            openPositions: update.portfolio?.openPositionsCount,
            pnl: update.portfolio?.plSnapshot,
          },
          mimicMeta: {
            portfolioId: update.portfolio?.id,
            creatorInvoUserId: update.owner?.id ?? post.owner?.id,
            baseId: update.baseId,
            baseShortId: update.baseShortId,
          },
        }));
        signalFound = true;
      }
      feedOk = true;
      feedFailures = 0;
    } catch (e: any) {
      feedFailures++;
      console.error(JSON.stringify({ type: 'error', source: 'feed', consecutiveFailures: feedFailures, message: e.message }));
      if (feedFailures >= MAX_CONSECUTIVE_FAILURES) giveUp('feed', feedFailures, e.message);
    }

    // Indexing ends once the feed has been read successfully
    if (indexing && feedOk) indexing = false;

    // Live traders: their trades never reach the feed. Read notifications to
    // (1) report a live trader opening a trade, so the user can mimic it in the app, and
    // (2) find the trade behind a position the user mimicked in the app, so the agent
    //     can adopt it (adopt.ts) and from then on copy the trader's adds, trims and close.
    if ((pollCount - 1) % LIVE_EVERY === 0) { // the first poll, then every LIVE_EVERY polls
      try {
        if (await pollLive(held)) signalFound = true;
        liveFailures = 0;
        if (indexingLive) indexingLive = false;
      } catch (e: any) {
        liveFailures++;
        console.error(JSON.stringify({ type: 'error', source: 'live', consecutiveFailures: liveFailures, message: e.message }));
        if (liveFailures >= MAX_CONSECUTIVE_FAILURES) giveUp('live', liveFailures, e.message);
      }
    }

    try {
      saveState(seenPosts, seenUpdates, seenEvents, seenNotifications);
    } catch (e: any) {
      console.error(JSON.stringify({ type: 'error', source: 'state', message: `Could not save ${STATE_FILE}: ${e.message}` }));
    }

    return signalFound;
  };

  const mode = isWatchEntries && portfolioIds.length > 0 ? 'trade_poll+feed'
    : isWatchEntries ? 'trade_poll'
    : 'feed_only';
  console.log(JSON.stringify({
    type: 'started',
    mode,
    waitForSignal: waitMode,
    watchEntries: watchEntries.length,
    portfolioIds: portfolioIds.length,
    feedFilter: portfolioFilter ? 'listed portfolios only' : 'all followed traders',
    resumedFromState: saved !== null,
    heldTradesWatched: heldTrades().entries.length,
    stateFile: STATE_FILE,
  }));

  // A restart reports anything missed while it was down, so check right away.
  while (true) {
    const found = await poll();
    if (waitMode && found) process.exit(0);
    await new Promise(r => setTimeout(r, POLL_INTERVAL));
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
