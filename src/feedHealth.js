'use strict';

/**
 * Telegram alerts for broken news feeds: one when most of a brief's feeds fail,
 * and one when a single feed keeps failing for more than a day. Each problem is
 * reported once, and again only if it clears and comes back.
 */

const fs = require('fs');
const path = require('path');
const { sendTelegram } = require('./telegram');

const DATA_DIR = process.env.EXEC_NEWS_DATA_DIR || path.join(__dirname, '..', 'data');
const HEALTH_FILE = path.join(DATA_DIR, 'feed-health.json');
const LONG_FAILURE_MS = 24 * 3_600_000;
// Also needed for the 24-hour alert, so a Mac that slept between two failed runs does not set it off
const LONG_FAILURE_RUNS = 3;
const TITLE = '⚠️ NEWS FEED ALERT';

function readHealth() {
  try {
    const health = JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8'));
    return { feeds: health.feeds || {}, mostFailing: health.mostFailing || {} };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[feeds] Health file unreadable, starting fresh: ${err.message}`);
    return { feeds: {}, mostFailing: {} };
  }
}

function writeHealth(health) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(`${HEALTH_FILE}.tmp`, JSON.stringify(health, null, 2), 'utf8');
  fs.renameSync(`${HEALTH_FILE}.tmp`, HEALTH_FILE);
}

/**
 * Records how each feed did after its retries and sends any alert that is due.
 * Never throws: a problem here must not stop the brief.
 *
 * @param {string} brief - name of the brief that fetched the feeds
 * @param {{src: Object, error?: string}[]} results
 */
async function checkFeedHealth(brief, results, now = Date.now()) {
  try {
    const health = readHealth();
    const failed = results.filter(r => r.error);
    // Marked as reported only once delivered, so an alert lost to a network outage goes out next run
    const alert = async (text, markReported) => {
      try {
        await sendTelegram(text, TITLE);
        markReported();
      } catch (err) {
        console.error(`[${new Date(now).toISOString()}] [feeds] Health alert failed: ${err.message}`);
      }
    };

    for (const { src, error } of results) {
      const key = `${src.type}:${src.source}`;
      if (!error) {
        delete health.feeds[key];
        continue;
      }
      const feed = health.feeds[key] ||= { since: new Date(now).toISOString(), runs: 0 };
      feed.runs += 1;
    }

    if (failed.length > results.length / 2) {
      if (!health.mostFailing[brief]) {
        const names = [...new Set(failed.map(r => r.src.author))].join(', ');
        await alert(
          `${brief}: ${failed.length} of ${results.length} news feeds failed after retries, so this brief may miss stories.\n\nFailed: ${names}`,
          () => { health.mostFailing[brief] = new Date(now).toISOString(); },
        );
      }
    } else {
      delete health.mostFailing[brief];
    }

    const overdue = failed
      .map(({ src, error }) => ({ src, error, feed: health.feeds[`${src.type}:${src.source}`] }))
      .filter(({ feed }) => !feed.alerted && feed.runs >= LONG_FAILURE_RUNS && now - new Date(feed.since) > LONG_FAILURE_MS);
    if (overdue.length > 0) {
      const lines = overdue.map(({ src, error, feed }) =>
        `• ${src.author} (${src.source}): ${Math.floor((now - new Date(feed.since)) / 3_600_000)} hours, last error ${error}`);
      await alert(
        `${brief}: failing for more than 24 hours:\n${lines.join('\n')}`,
        () => overdue.forEach(({ feed }) => { feed.alerted = true; }),
      );
    }

    writeHealth(health);
  } catch (err) {
    console.error(`[feeds] Health check failed (continuing): ${err.message}`);
  }
}

module.exports = { checkFeedHealth };
