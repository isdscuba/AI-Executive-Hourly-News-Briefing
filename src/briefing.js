'use strict';

const fs = require('fs');
const path = require('path');

const config = require('./config');
const { fetchAllTweets, getFetchErrors, getFailedBatchCount } = require('./twitter');
const { fetchNewsFeeds } = require('./newsFeeds');
const { stripAllBatches } = require('./transform');
const { getState, saveState } = require('./state');
const { generateBrief } = require('./gemini');
const { sendTelegram } = require('./telegram');
const { dedupeTweetPool } = require('./dedup');

const BATCH_KEYS = ['tweets1', 'tweets2', 'tweets3', 'tweets4', 'tweets5'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

/**
 * Returns the UTC ISO string for midnight ET today.
 * Handles DST automatically by computing elapsed ms since midnight ET.
 */
function getMidnightEtUtc() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const h = parseInt(parts.find(p => p.type === 'hour').value) % 24;
  const m = parseInt(parts.find(p => p.type === 'minute').value);
  const s = parseInt(parts.find(p => p.type === 'second').value);
  const msFromMidnight = (h * 3600 + m * 60 + s) * 1000;
  return new Date(now.getTime() - msFromMidnight).toISOString();
}

/**
 * Filters stripped tweet batches to only tweets newer than sinceTimestamp.
 * On first run (sinceTimestamp = null), all tweets pass through.
 */
function filterNewTweets(strippedBatches, sinceTimestamp) {
  if (!sinceTimestamp) return strippedBatches;

  const since = new Date(sinceTimestamp);
  const filterBatch = tweets => tweets.filter(t => {
    const d = new Date(t.createdAt);
    return !isNaN(d) && d > since;
  });

  return {
    tweets1: filterBatch(strippedBatches.tweets1),
    tweets2: filterBatch(strippedBatches.tweets2),
    tweets3: filterBatch(strippedBatches.tweets3),
    tweets4: filterBatch(strippedBatches.tweets4),
    tweets5: filterBatch(strippedBatches.tweets5),
  };
}

/**
 * Dedupes tweet batches against tweet texts/near-duplicates seen in any
 * recent run (up to config.history.maxEntries runs back), AND against
 * each other across the 5 account batches in this same run (so multiple
 * accounts covering the same event in one run collapse to one tweet).
 *
 * Four passes, all handled by dedupeTweetPool: exact tweet-id match, exact
 * canonical-URL match (catches different accounts sharing the same article),
 * exact match on normalized text (URL/RT-prefix/punctuation stripped), then
 * near-duplicate detection via word-shingle Jaccard similarity. Every
 * URL/near-dup collapse is logged individually for auditing — see
 * config.dedup.jaccardThreshold. Near-misses just under the threshold are
 * also logged (not dropped) to gather data for future threshold tuning.
 */
function dedupeAgainstRecentTweets(filteredBatches, recentTweets) {
  const historicalPool = (recentTweets || []).flatMap(batch => Object.values(batch).flat());

  const tagged = BATCH_KEYS.flatMap(key =>
    (filteredBatches[key] || []).map(t => ({ ...t, _batch: key }))
  );

  const { kept, idDropped, urlDropped, exactDropped, nearDupDropped, nearMisses } =
    dedupeTweetPool(tagged, { against: historicalPool });

  for (const tweet of urlDropped) {
    log(`URL-dup dropped: "${tweet.text.slice(0, 80)}" ~ ${tweet.url}`);
  }
  for (const { tweet, matchedText, similarity } of nearDupDropped) {
    log(`Near-dup dropped (similarity ${similarity.toFixed(2)}): "${tweet.text.slice(0, 80)}" ~ "${matchedText.slice(0, 80)}"`);
  }
  for (const { tweet, matchedText, similarity } of nearMisses) {
    log(`Near-miss (similarity ${similarity.toFixed(2)}, below threshold): "${tweet.text.slice(0, 80)}" ~ "${matchedText.slice(0, 80)}"`);
  }
  log(`Local dedup: ${idDropped.length} id + ${urlDropped.length} url + ${exactDropped.length} exact + ${nearDupDropped.length} near-dup removed (against ${recentTweets ? recentTweets.length : 0} prior runs)`);

  const result = { tweets1: [], tweets2: [], tweets3: [], tweets4: [], tweets5: [] };
  for (const t of kept) {
    const { _batch, ...tweet } = t;
    result[_batch].push(tweet);
  }
  return result;
}

// Story lines contain lowercase letters; section headers ("📈 MARKETS:",
// "KEY INTELLIGENCE:", "🚨 URGENT DEVELOPMENTS:") are all caps.
function hasStoryContent(briefText) {
  return String(briefText).split('\n').some(l => /[a-z]/.test(l));
}

/**
 * Caps a brief at maxChars without cutting a story mid-sentence: cuts back to
 * the last line break within the limit, then removes any section header left
 * dangling at the end.
 */
function capBrief(text, maxChars) {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lines = cut.slice(0, cut.lastIndexOf('\n') + 1 || maxChars).split('\n');
  // Drop trailing blank lines and header lines (headers are all caps)
  while (lines.length > 0 && !/[a-z]/.test(lines[lines.length - 1])) lines.pop();
  return lines.join('\n').trim();
}

// Append-only record of every brief actually sent, kept outside data/ so
// reviews of duplicate/quality issues don't depend on state.json.
const SENT_LOG = process.env.EXEC_NEWS_SENT_LOG
  || path.join(process.env.HOME || '/tmp', 'Library/Logs/exec-briefing/sent-briefs.jsonl');

function recordSentBrief(text, messageId) {
  try {
    fs.mkdirSync(path.dirname(SENT_LOG), { recursive: true });
    fs.appendFileSync(SENT_LOG, JSON.stringify({ sentAt: new Date().toISOString(), messageId, text }) + '\n');
  } catch (err) {
    log(`Sent-brief log failed (continuing): ${err.message}`);
  }
}

/** Briefs sent in the last config.history.reviewDays days, newest first: [{ sentAt, text }]. */
function readSentBriefs() {
  try {
    const since = Date.now() - config.history.reviewDays * 86_400_000;
    return fs.readFileSync(SENT_LOG, 'utf8').split('\n')
      .flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } })
      .filter(b => b?.text && new Date(b.sentAt).getTime() > since)
      .reverse();
  } catch (err) {
    if (err.code !== 'ENOENT') log(`Sent-brief log unreadable (continuing): ${err.message}`);
    return [];
  }
}

/**
 * Main pipeline.
 *
 * @param {Object} opts
 * @param {boolean} opts.isOpeningBrief - If true, fetch and filter from midnight ET
 *   instead of the last run timestamp. Used for the 6 AM weekday and 7 AM weekend briefs.
 */
/**
 * Human-readable cause (for the log) when Twitter batches failed or came back empty, e.g.
 * "Twitter API (twitterapis.com) provider error: HTTP 503 (10x)". Falls back to
 * the generic message if there were no recorded errors (API really returned nothing).
 */
function describeFetchFailure() {
  const errs = (typeof getFetchErrors === 'function' && getFetchErrors()) || [];
  if (!errs.length) return 'Twitter API returned 0 tweets across all batches';
  const counts = {};
  for (const e of errs) counts[e] = (counts[e] || 0) + 1;
  const parts = Object.entries(counts).map(([k, n]) => `${k} (${n}x)`).join(', ');
  const is5xx = errs.some(e => /^HTTP 5\d\d/.test(e));
  return `Twitter API (twitterapis.com) ${is5xx ? 'provider error — server down/unavailable' : 'request failed'}: ${parts}`;
}

/** Fetches the Twitter batches and strips them to minimal fields (~95% token reduction). */
async function fetchStrippedTweets(fetchSince) {
  log(`Fetching tweets (5 batches in parallel, since: ${fetchSince || '1 hour ago'})...`);
  const rawBatches = await fetchAllTweets(fetchSince);
  const rawCounts = [1, 2, 3, 4, 5].map(n => rawBatches[`tweets${n}`].length);
  const rawTotal = rawCounts.reduce((a, b) => a + b, 0);
  log(`Batch 1: ${rawCounts[0]} | Batch 2: ${rawCounts[1]} | Batch 3: ${rawCounts[2]} | Batch 4: ${rawCounts[3]} | Batch 5: ${rawCounts[4]} | Total: ${rawTotal} tweets`);
  const failedBatches = getFailedBatchCount() || 0;
  if (failedBatches > 0 || rawTotal === 0) log(`${describeFetchFailure()} — ${failedBatches}/5 batches failed`);

  const rawBytes = Buffer.byteLength(JSON.stringify(rawBatches), 'utf8');
  const stripped = stripAllBatches(rawBatches);
  const strippedBytes = Buffer.byteLength(JSON.stringify(stripped), 'utf8');
  const reductionPct = Math.round((1 - strippedBytes / rawBytes) * 100);
  log(`Payload: ${Math.round(rawBytes / 1024)}KB → ${Math.round(strippedBytes / 1024)}KB after strip (~${reductionPct}% reduction)`);
  return { ...stripped };
}

async function runBriefingPipeline({ isOpeningBrief = false } = {}) {
  log(`Starting briefing pipeline${isOpeningBrief ? ' [OPENING BRIEF — midnight window]' : ''}`);

  // For opening brief, use midnight ET as the since timestamp for both
  // the Twitter API query and the client-side tweet filter.
  const midnightEtUtc = isOpeningBrief ? getMidnightEtUtc() : null;

  // Load state first — needed to compute the correct fetch window (catch-up after crash)
  const { lastRunAt, recentBriefs, recentTweets } = getState();

  // Compute the fetch window. Opening briefs always use midnight ET.
  // Normal runs use lastRunAt when it's 1–4 hours old (crash catch-up), otherwise 1 hour ago.
  // This ensures the API query window matches the state filter so no tweets are missed.
  let fetchSince = midnightEtUtc; // null → 1 hour ago default inside fetchAllTweets
  if (!isOpeningBrief && lastRunAt) {
    const lastRunMs = new Date(lastRunAt).getTime();
    const oneHourAgo = Date.now() - 3_600_000;
    const fourHoursAgo = Date.now() - 14_400_000;
    if (lastRunMs < oneHourAgo && lastRunMs > fourHoursAgo) {
      fetchSince = lastRunAt; // widen fetch window to cover the gap after a crash
    }
  }

  // Opening brief: filter since midnight ET (ignore lastRunAt — we want all overnight news)
  // Normal run: filter since last run timestamp
  const filterSince = isOpeningBrief ? midnightEtUtc : lastRunAt;

  // Step 1: Fetch the news feeds, plus tweets if Twitter is switched on
  // The feeds look back past the last run to catch missed stories; the dedup
  // below drops everything already seen.
  const feedsSince = filterSince
    ? new Date(new Date(filterSince).getTime() - config.newsFeeds.lookbackMs).toISOString()
    : new Date(Date.now() - 7_200_000).toISOString();
  const [feedItems, stripped] = await Promise.all([
    fetchNewsFeeds(feedsSince, { brief: 'INTEL BRIEF' }),
    config.twitter.enabled
      ? fetchStrippedTweets(fetchSince)
      : { tweets1: [], tweets2: [], tweets3: [], tweets4: [], tweets5: [] },
  ]);

  if (feedItems.length + Object.values(stripped).flat().length === 0) {
    log('No items from any source — skipping');
    await sendTelegram('⚠️ No brief this run: no news came back from any source. The next run will cover the gap.')
      .catch(e => log(`Health alert failed: ${e.message}`));
    return;
  }

  // Step 3: Filter tweets to new ones only, then merge in the feed items
  // (already cut off at feedsSince) so every dedup rule applies to both
  const timestampFiltered = filterNewTweets(stripped, filterSince);
  timestampFiltered.tweets1 = [...timestampFiltered.tweets1, ...feedItems];

  // Step 4b: Tweet-level dedup — exact + near-duplicate, against stored history
  // (config.history.maxEntries runs back) and across this run's own 5 batches
  const newTweets = dedupeAgainstRecentTweets(timestampFiltered, recentTweets);
  const newTotal = Object.values(newTweets).reduce((a, b) => a + b.length, 0);
  const tsTotal = Object.values(timestampFiltered).reduce((a, b) => a + b.length, 0);
  const dedupedCount = tsTotal - newTotal;
  log(`New tweets since ${filterSince || 'beginning'}: ${tsTotal} (${dedupedCount} deduped against recent runs) → ${newTotal} unique`);

  const late = filterSince
    ? Object.values(newTweets).flat().filter(t => new Date(t.createdAt) <= new Date(filterSince)).length
    : 0;
  if (late > 0) log(`Picked up ${late} older items missed by earlier runs`);

  // Step 5: Guard — skip if nothing new
  if (newTotal === 0) {
    log('No new tweets — skipping');
    return;
  }

  // Step 6: Generate brief
  const newBytes = Buffer.byteLength(JSON.stringify(newTweets), 'utf8');
  log(`Sending ${Math.round(newBytes / 1024)}KB to Gemini (${newTotal} tweets, tweet dedup: ${recentTweets.length} prior sets)...`);

  const attempts = [
    { delay: 0,      model: undefined },
    { delay: 10_000, model: undefined },
    { delay: 60_000, model: 'gemini-2.5-flash' },
    { delay: 30_000, model: 'gemini-2.0-flash' },
  ];

  const sentBriefs = readSentBriefs();
  let briefText;
  for (let i = 0; i < attempts.length; i++) {
    const { delay, model: modelOverride } = attempts[i];
    if (delay > 0) await sleep(delay);
    try {
      briefText = await generateBrief(newTweets, { modelOverride, recentBriefs, sentBriefs });
      if (modelOverride) log(`Used fallback model: ${modelOverride}`);
      break;
    } catch (err) {
      const attemptNum = i + 1;
      if (attemptNum < attempts.length) {
        const next = attempts[attemptNum];
        const label = next.model ? `fallback model ${next.model}` : `retry`;
        log(`Gemini failed (attempt ${attemptNum}): ${err.message}. Trying ${label} in ${next.delay / 1000}s...`);
      } else {
        log(`Gemini failed (attempt ${attemptNum}): ${err.message}. Skipping run.`);
        await sendTelegram(`⚠️ exec-news: Gemini failed all ${attempts.length} attempts at ${new Date().toISOString()} — brief skipped (${String(err.message).slice(0, 200)}). Tweets will be covered next run.`)
          .catch(e => log(`Health alert failed: ${e.message}`));
        return;
      }
    }
  }
  log(`Brief generated: ${briefText.length} chars`);

  // Hard-cap brief at 3800 chars so oversized outputs don't bloat the
  // story exclusion list passed to the next run.
  const cappedBrief = capBrief(briefText, 3800);
  if (cappedBrief.length < briefText.length) {
    log(`Brief truncated from ${briefText.length} to ${cappedBrief.length} chars (hard cap)`);
  }

  // Step 6b: Never ship a brief with no stories (just the empty
  // "URGENT DEVELOPMENTS / KEY INTELLIGENCE" shell). This happens when every
  // bullet was stripped by citation verification or story dedup. Still save
  // the tweets so the next run doesn't reprocess them, but keep the empty
  // shell out of the story exclusion history.
  if (!hasStoryContent(cappedBrief)) {
    log('Brief has no verified stories after filtering — not sending to Telegram');
    try {
      saveState('', newTweets);
    } catch (err) {
      log(`State save failed: ${err.message}. Next run will reprocess tweets.`);
    }
    return;
  }

  // Step 7: Send to Telegram (with retries — transient "fetch failed" errors
  // after wake-from-sleep/network blips caused a missed 7am brief on 2026-11-17)
  log('Sending to Telegram...');
  const tgDelays = [0, 5_000, 15_000, 30_000, 60_000, 120_000];
  let sent = false;
  for (let i = 0; i < tgDelays.length; i++) {
    if (tgDelays[i] > 0) await sleep(tgDelays[i]);
    try {
      const tgResult = await sendTelegram(cappedBrief);
      log(`Telegram OK (message_id: ${tgResult?.result?.message_id})`);
      recordSentBrief(cappedBrief, tgResult?.result?.message_id);
      sent = true;
      break;
    } catch (err) {
      log(`Telegram failed (attempt ${i + 1}/${tgDelays.length}): ${err.message}`);
    }
  }

  // If delivery never succeeded, do NOT save state: the tweets must stay
  // "unseen" so the next run re-includes them instead of silently dropping the brief.
  if (!sent) {
    log('Telegram delivery failed after all retries — state NOT saved; next run will cover these tweets.');
    return;
  }

  // Step 8: Save state for next run (brief text + tweet batches for dedup)
  try {
    saveState(cappedBrief, newTweets);
    log('Pipeline complete.');
  } catch (err) {
    log(`State save failed: ${err.message}. Next run will reprocess tweets.`);
  }
}

module.exports = { readSentBriefs, capBrief, runBriefingPipeline, filterNewTweets, getMidnightEtUtc, dedupeAgainstRecentTweets };
