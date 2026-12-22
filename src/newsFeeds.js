'use strict';

const config = require('./config');
const { checkFeedHealth } = require('./feedHealth');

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

/** Spectrum News NY1's JSON headline feed. */
function parseNy1(json, author) {
  return (json?.channel?.item || []).map(item => ({
    text: joinText(toPlainText(item.title), toPlainText(item.description)),
    createdAt: item.pubDate,
    author,
    id: `ny1:${item.link}`,
    url: item.link || null,
  }));
}

/**
 * Google News search results, for sites with no feed of their own. The title
 * ends in " - Publisher" and the description only repeats it, so keep the title.
 */
function parseGoogleNews(xml, author) {
  return parseRss(xml, author).map((item, i) => {
    const block = xml.split(/<item[\s>]/)[i + 1];
    const title = toPlainText(block.match(/<title>([\s\S]*?)<\/title>/)?.[1]).replace(/ - [^-]+$/, '');
    return { ...item, text: title };
  });
}

/** Notify NYC sends every alert once per language; keep the English one. */
function parseNotifyNyc(xml, author) {
  const english = xml.split(/(?=<item[\s>])/).filter(part => part.includes('[English]')).join('');
  return parseRss(english, author).map(item => ({ ...item, url: null }));
}

async function fetchSource({ type, author, source }) {
  const url = {
    bluesky: `${BLUESKY_API}?limit=100&filter=posts_no_replies&actor=${source}`,
    telegram: `https://t.me/s/${source}`,
    rss: source,
    ny1: source,
    notify: source,
    googlenews: `https://news.google.com/rss/search?q=${encodeURIComponent(source)}&hl=en-US&gl=US&ceid=US:en`,
  }[type];
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(config.newsFeeds.timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  if (type === 'bluesky') return parseBluesky(await response.json(), author);
  if (type === 'ny1') return parseNy1(await response.json(), author);
  const body = await response.text();
  const parse = { rss: parseRss, telegram: parseTelegram, googlenews: parseGoogleNews, notify: parseNotifyNyc }[type];
  return parse(body, author);
}

/**
 * Fetches every news source in parallel and returns items newer than
 * sinceIso. Sources that fail are retried (usually a brief connection drop);
 * any still failing are logged and skipped. With `brief` (the brief's name),
 * lasting or widespread failures are also reported on Telegram.
 */
async function fetchNewsFeeds(sinceIso, { sources = config.newsFeeds.sources, skipSections = SKIP_SECTIONS, brief } = {}) {
  const since = new Date(sinceIso);
  const { maxPerSource, retryDelaysMs = [] } = config.newsFeeds;

  const load = async src => {
    try {
      const fresh = (await fetchSource(src))
        .filter(item => item.text && new Date(item.createdAt) > since && !skipSections?.test(item.url || ''))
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
  if (brief) await checkFeedHealth(brief, results);
  return results.flatMap(r => r.items);
}

module.exports = { fetchNewsFeeds, parseNy1, parseGoogleNews, parseNotifyNyc, parseRss, parseBluesky, parseTelegram, toPlainText };
