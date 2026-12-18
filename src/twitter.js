'use strict';

const config = require('./config');

/**
 * Formats a Date object as YYYY-MM-DD_HH:mm:ss_UTC
 * Uses getUTC* methods — critical, Mac Mini runs in ET not UTC.
 */
function formatSinceTimestamp(date) {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const min = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}_${hh}:${min}:${ss}_UTC`;
}

/**
 * Builds the query string for a batch of account handles.
 */
function buildQuery(accounts, sinceTimestamp) {
  const fromClause = accounts.map(a => `from:${a}`).join(' OR ');
  return `(${fromClause}) lang:en since:${sinceTimestamp}`;
}

/**
 * Fetches tweets for a single batch. Returns data.tweets array or [] on any error.
 */
// Failure reasons from the most recent fetchAllTweets() call (e.g. "HTTP 503"),
// so the pipeline can say WHY it got nothing instead of a generic message.
let fetchErrors = [];
function getFetchErrors() { return fetchErrors.slice(); }

async function fetchBatchOnce(accounts, sinceTimestamp) {
  const query = buildQuery(accounts, sinceTimestamp);
  const url = new URL(config.twitter.apiBase);
  url.searchParams.set('queryType', 'Latest');
  url.searchParams.set('query', query);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.twitter.timeoutMs);

  try {
    const response = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        'x-api-key': config.twitter.apiKey,
        'Accept-Encoding': 'gzip',
      },
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      console.error(`[twitter] Batch fetch failed: HTTP ${response.status}`);
      fetchErrors.push(`HTTP ${response.status}`);
      return response.status >= 500 || response.status === 429 ? null : [];
    }

    const json = await response.json();
    // API returns { tweets: [...] } at top level (not nested under data)
    if (!Array.isArray(json?.tweets)) {
      console.error(`[twitter] Unexpected response (no tweets array):`, JSON.stringify(json).slice(0, 400));
      return [];
    }
    return json.tweets;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      console.error('[twitter] Batch timed out after 300s');
      fetchErrors.push('timeout');
    } else {
      console.error('[twitter] Batch fetch error:', err.message);
      fetchErrors.push(`network error (${err.message})`);
    }
    return null; // transient (timeout/network) — caller may retry
  }
}

/**
 * Retries transient failures (5xx, 429, timeouts, network errors) with backoff.
 * A 503 outage at 5pm ET on 2026-12-18 skipped a brief because there was no retry.
 */
async function fetchBatch(accounts, sinceTimestamp, delays = config.twitter.retryDelaysMs || [0, 5_000, 15_000, 45_000]) {
  for (const d of delays) {
    if (d) await new Promise(r => setTimeout(r, d));
    const result = await fetchBatchOnce(accounts, sinceTimestamp);
    if (result !== null) return result;
  }
  return [];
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
  const since = sinceIso ? new Date(sinceIso) : new Date(Date.now() - 3_600_000);
  const sinceTimestamp = formatSinceTimestamp(since);

  const [tweets1, tweets2, tweets3, tweets4, tweets5] = await Promise.all(
    config.twitter.batches.map(accounts => fetchBatch(accounts, sinceTimestamp))
  );

  return { tweets1, tweets2, tweets3, tweets4, tweets5 };
}

module.exports = { fetchAllTweets, getFetchErrors, formatSinceTimestamp, buildQuery };
