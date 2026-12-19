'use strict';

const config = require('./config');

/**
 * Formats a Date as Unix epoch seconds for the since_time: operator.
 * Epoch is timezone-free. (since: only takes whole UTC dates on TwitterAPIs.)
 */
function formatSinceTimestamp(date) {
  return String(Math.floor(date.getTime() / 1000));
}

/**
 * Builds the query string for a batch of account handles.
 */
function buildQuery(accounts, sinceTimestamp) {
  const fromClause = accounts.map(a => `from:${a}`).join(' OR ');
  return `(${fromClause}) lang:en since_time:${sinceTimestamp}`;
}

// Failure reasons from the most recent fetchAllTweets() call (e.g. "HTTP 503"),
// so the pipeline can say WHY it got nothing instead of a generic message.
let fetchErrors = [];
function getFetchErrors() { return fetchErrors.slice(); }

// Batches in the most recent run that got nothing because of an error (after retries).
let failedBatches = 0;
function getFailedBatchCount() { return failedBatches; }

const STATUS_HINTS = { 401: ' bad API key', 402: ' out of credits' };

/**
 * Fetches one page (~20 tweets) of search results.
 * Returns { tweets, nextCursor }, or null on a transient failure the caller may retry.
 * A permanent failure returns an empty final page with failed: true.
 */
async function fetchPageOnce(query, cursor) {
  const failedPage = { tweets: [], nextCursor: null, failed: true };
  const url = new URL(config.twitter.apiBase);
  url.searchParams.set('product', 'Latest');
  url.searchParams.set('query', query);
  if (cursor) url.searchParams.set('cursor', cursor);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.twitter.timeoutMs);

  try {
    const response = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${config.twitter.apiKey}`,
        'Accept-Encoding': 'gzip',
      },
    });

    if (!response.ok) {
      const reason = `HTTP ${response.status}${STATUS_HINTS[response.status] || ''}`;
      console.error(`[twitter] Batch fetch failed: ${reason}`);
      fetchErrors.push(reason);
      return response.status >= 500 || response.status === 429 ? null : failedPage;
    }

    const json = await response.json();
    if (!Array.isArray(json?.tweets)) {
      console.error(`[twitter] Unexpected response (no tweets array):`, JSON.stringify(json).slice(0, 400));
      fetchErrors.push('unexpected response format');
      return failedPage;
    }
    if (json.incomplete) {
      console.error(`[twitter] Page may be missing tweets: ${json.incomplete_reason || 'incomplete'}`);
    }
    const hasMore = json.tweets.length > 0 && json.has_more !== false;
    return { tweets: json.tweets, nextCursor: hasMore ? json.next_cursor || null : null };
  } catch (err) {
    if (err.name === 'AbortError') {
      console.error(`[twitter] Batch timed out after ${config.twitter.timeoutMs / 1000}s`);
      fetchErrors.push('timeout');
    } else {
      console.error('[twitter] Batch fetch error:', err.message);
      fetchErrors.push(`network error (${err.message})`);
    }
    return null; // transient (timeout/network) — caller may retry
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Retries transient failures (5xx, 429, timeouts, network errors) with backoff.
 * A 503 outage at 5pm ET on 2026-12-18 skipped a brief because there was no retry.
 */
async function fetchPage(query, cursor, delays = config.twitter.retryDelaysMs || [0, 5_000, 15_000, 45_000]) {
  for (const d of delays) {
    if (d) await new Promise(r => setTimeout(r, d));
    const page = await fetchPageOnce(query, cursor);
    if (page !== null) return page;
  }
  return { tweets: [], nextCursor: null, failed: true };
}

/**
 * Fetches every tweet for a batch, following cursors up to config.twitter.maxPages.
 * If a later page fails, the pages already fetched are kept.
 */
async function fetchBatch(accounts, sinceTimestamp) {
  const query = buildQuery(accounts, sinceTimestamp);
  const maxPages = config.twitter.maxPages || 5;
  const tweets = [];
  let cursor = null;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchPage(query, cursor);
    if (result.failed && page === 0) failedBatches++;
    tweets.push(...result.tweets);
    cursor = result.nextCursor;
    if (!cursor) return tweets;
  }
  console.error(`[twitter] Batch hit the ${maxPages}-page limit (${tweets.length} tweets); older tweets skipped`);
  return tweets;
}

/**
 * Fetches all 5 Twitter batches in parallel.
 * Returns { tweets1, tweets2, tweets3, tweets4, tweets5 } where each
 * value is the raw tweets array (or [] on failure).
 *
 * @param {string|null} sinceIso - Optional ISO timestamp override for the since filter.
 *   Defaults to 1 hour ago. Pass midnight ET ISO string for opening briefs.
 */
async function fetchAllTweets(sinceIso = null) {
  fetchErrors = [];
  failedBatches = 0;
  const since = sinceIso ? new Date(sinceIso) : new Date(Date.now() - 3_600_000);
  const sinceTimestamp = formatSinceTimestamp(since);

  const [tweets1, tweets2, tweets3, tweets4, tweets5] = await Promise.all(
    config.twitter.batches.map(accounts => fetchBatch(accounts, sinceTimestamp))
  );

  return { tweets1, tweets2, tweets3, tweets4, tweets5 };
}

module.exports = { fetchAllTweets, getFetchErrors, getFailedBatchCount, formatSinceTimestamp, buildQuery };
