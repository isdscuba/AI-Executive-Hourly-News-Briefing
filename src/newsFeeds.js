'use strict';

const config = require('./config');

/**
 * The primary news sources: Bluesky, RSS and public Telegram channels, all free.
 * Items come back in the same shape stripTweets() produces, so filtering, dedup,
 * citations and state treat them like tweets.
 */

const BLUESKY_API = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed';
const MAX_TEXT = 500;
// Non-news sections, matched on the article URL path
const SKIP_SECTIONS = /\/(sports?|football|film|movies|music|tv-and-radio|stage|books|food|lifeandstyle|lifestyle|fashion|games|travel|entertainment|artanddesign|culture|commentisfree|opinion)\//i;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…', pound: '£', euro: '€' };

function decodeEntities(s) {
  return s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (match, hex, dec, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? match;
    const code = parseInt(hex || dec, hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

/** Markup → single-line plain text. Decodes first, since RSS often escapes its HTML. */
function toPlainText(s) {
  const html = decodeEntities(String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** Joins headline and summary, skipping a summary that only repeats the headline. */
function joinText(headline, summary) {
  if (!summary || headline.includes(summary)) return headline.slice(0, MAX_TEXT);
  if (!headline || summary.startsWith(headline)) return summary.slice(0, MAX_TEXT);
  return `${headline}${/[.!?…]$/.test(headline) ? '' : '.'} ${summary}`.slice(0, MAX_TEXT);
}

function parseRss(xml, author) {
  return xml.split(/<item[\s>]/).slice(1).map(item => {
    const tag = name => item.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`))?.[1];
    const url = toPlainText(tag('link')) || null;
    const title = toPlainText(tag('title')).replace(/^FinancialJuice:\s*/, '');
    return {
      text: joinText(title, toPlainText(tag('description'))),
      createdAt: toPlainText(tag('pubDate')),
      author,
      id: `rss:${toPlainText(tag('guid')) || url || title}`,
      url,
    };
  });
}

function parseBluesky(json, author) {
  return (json?.feed || [])
    .filter(entry => !entry.reason && !entry.reply) // skip reposts and replies
    .map(({ post }) => {
      const link = post.embed?.external;
      return {
        text: joinText(toPlainText(post.record.text), toPlainText(link?.title)),
        createdAt: post.record.createdAt,
        author,
        id: post.uri,
        url: link?.uri ?? null,
      };
    });
}

function parseTelegram(html, author) {
  return html.split('data-post="').slice(1).map(chunk => ({
    text: toPlainText(chunk.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/)?.[1]).slice(0, MAX_TEXT),
    createdAt: chunk.match(/<time datetime="([^"]+)"/)?.[1],
    author,
    id: `tg:${chunk.slice(0, chunk.indexOf('"'))}`,
    url: null,
  }));
}

async function fetchSource({ type, author, source }) {
  const url = {
    bluesky: `${BLUESKY_API}?limit=100&filter=posts_no_replies&actor=${source}`,
    telegram: `https://t.me/s/${source}`,
    rss: source,
  }[type];
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(config.newsFeeds.timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (type === 'bluesky') return parseBluesky(await response.json(), author);
  const body = await response.text();
  return type === 'rss' ? parseRss(body, author) : parseTelegram(body, author);
}

/**
 * Fetches every news source in parallel and returns items newer than
 * sinceIso. Sources that fail are retried (usually a brief connection drop);
 * any still failing are logged and skipped.
 */
async function fetchNewsFeeds(sinceIso) {
  const since = new Date(sinceIso);
  const { sources, maxPerSource, retryDelaysMs = [] } = config.newsFeeds;

  const load = async src => {
    try {
      const fresh = (await fetchSource(src))
        .filter(item => item.text && new Date(item.createdAt) > since && !SKIP_SECTIONS.test(item.url || ''))
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      return { src, items: fresh.slice(0, maxPerSource) };
    } catch (err) {
      return { src, items: [], error: err.cause?.code || err.message };
    }
  };

  let results = await Promise.all(sources.map(load));
  for (const delay of retryDelaysMs) {
    const failed = results.filter(r => r.error).length;
    if (failed === 0) break;
    console.log(`[${new Date().toISOString()}] ${failed}/${sources.length} news feeds failed, retrying in ${delay / 1000}s`);
    await new Promise(resolve => setTimeout(resolve, delay));
    results = await Promise.all(results.map(r => (r.error ? load(r.src) : r)));
  }
  for (const { src, error } of results.filter(r => r.error)) {
    console.error(`[${new Date().toISOString()}] [feeds] ${src.author} (${src.type}) failed: ${error}`);
  }

  console.log(`[${new Date().toISOString()}] News feeds: ${results.map(r => `${r.src.author} ${r.items.length}`).join(' | ')}`);
  return results.flatMap(r => r.items);
}

module.exports = { fetchNewsFeeds, parseRss, parseBluesky, parseTelegram, toPlainText };
