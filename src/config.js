'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const config = {
  twitter: {
    // Off since twitterapi.io shut down (Dec 2026). When on, tweets are added to the news feeds.
    enabled: process.env.TWITTER_ENABLED === 'true',
    apiKey: process.env.TWITTER_API_KEY,
    apiBase: process.env.TWITTER_API_BASE || 'https://api.twitterapis.com/twitter/tweet/advanced_search',
    // 5 account batches executed in parallel
    batches: [
      ['nexta_tv', 'lookner', 'ariehkovler', 'RonFilipkowski', 'maggieNYT', 'TreyYingst'],
      ['Osint613', 'sentdefender', 'IntelCrab', 'bellingcat', 'ELINTNews', 'AuroraIntel', 'IntelPointAlert', 'JakeTapper'],
      ['IntelDoge', 'IntelSky', 'AircraftSpots', 'air_intel', 'Global_MIL_Info', 'Osinttechnical', 'WarSpotting', 'MT_Anderson'],
      ['EretzIsrael', 'gaza_report', 'Israel_Alma_org', 'IsraelRadar_com', 'rawsalerts', 'DanWilliams', 'Tendar', 'FinancialJuice', 'AvivaKlompas', 'BBCBreaking'],
      ['CNNBrk', 'Reuters', 'AP', 'WSJbreakingnews', 'AJEnglish'],
    ],
    maxPages: 5, // per batch per run; ~20 tweets and $0.0008 per page
    timeoutMs: 300_000, // 300 seconds per request
  },

  // Primary news sources: free, no API keys (see src/newsFeeds.js)
  newsFeeds: {
    timeoutMs: 20_000,
    retryDelaysMs: [10_000, 30_000], // waits before retrying the sources that failed
    // Look this far behind the last run, so stories missed by a failed source or
    // published late are still picked up. Items already seen are dropped by id, so
    // keep this well inside what history.maxEntries covers (8 runs, about 16 hours).
    lookbackMs: 8 * 3_600_000,
    maxPerSource: 100, // newest items kept per source per run; high enough for a full night of Reuters
    sources: [
      // Accounts from the Twitter batches that also publish elsewhere
      { type: 'rss', author: 'FinancialJuice', source: 'https://www.financialjuice.com/feed.ashx?xy=rss' },
      { type: 'bluesky', author: 'Reuters', source: 'reuters.com' },
      { type: 'bluesky', author: 'AP', source: 'apnews.com' },
      { type: 'bluesky', author: 'AJEnglish', source: 'aljazeera.com' },
      { type: 'bluesky', author: 'WSJ', source: 'wsj.com' },
      { type: 'bluesky', author: 'RonFilipkowski', source: 'ronfilipkowski.bsky.social' },
      { type: 'bluesky', author: 'Tendar', source: 'tendar.bsky.social' },
      // Unofficial mirror of @sentdefender's tweets; may lag or stop
      { type: 'bluesky', author: 'sentdefender', source: 'sentdefenderx.bsky.social' },
      { type: 'telegram', author: 'Osint613', source: 'Osint613' },
      { type: 'rss', author: 'BBCNews', source: 'https://feeds.bbci.co.uk/news/rss.xml' },
      { type: 'rss', author: 'BBCNews', source: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
      // Wider news coverage
      { type: 'bluesky', author: 'CNN', source: 'cnn.com' },
      { type: 'rss', author: 'SkyNews', source: 'https://feeds.skynews.com/feeds/rss/home.xml' },
      { type: 'rss', author: 'SkyNews', source: 'https://feeds.skynews.com/feeds/rss/world.xml' },
      { type: 'rss', author: 'FoxNews', source: 'https://moxie.foxnews.com/google-publisher/world.xml' },
      { type: 'rss', author: 'FoxNews', source: 'https://moxie.foxnews.com/google-publisher/politics.xml' },
      { type: 'bluesky', author: 'Guardian', source: 'theguardian.com' }, // UK + International
      { type: 'bluesky', author: 'GuardianUS', source: 'us.theguardian.com' },
      { type: 'bluesky', author: 'Politico', source: 'politico.com' },
      { type: 'bluesky', author: 'PoliticoEurope', source: 'politico.eu' },
      { type: 'bluesky', author: 'Bloomberg', source: 'bloomberg.com' },
      { type: 'bluesky', author: 'CNBC', source: 'cnbc.com' },
      { type: 'bluesky', author: 'KyivIndependent', source: 'kyivindependent.com' },
      { type: 'rss', author: 'SCMP', source: 'https://www.scmp.com/rss/91/feed' },
      { type: 'rss', author: 'JPost', source: 'https://www.jpost.com/rss/rssfeedsfrontpage.aspx' },
      { type: 'telegram', author: 'manniefabian', source: 'manniefabian' }, // Times of Israel military correspondent
    ],
  },

  // NYC / Long Island brief (src/localBrief.js): its own sources, state and schedule
  local: {
    enabled: process.env.LOCAL_BRIEF_ENABLED === 'true', // off until the trial is approved
    cron: '15 7,19 * * *', // 7:15 AM and 7:15 PM, in schedule.timezone
    title: 'NY / LONG ISLAND BRIEF',
    windowHours: 13, // first run; later runs go back to the last run
    lookbackHours: 3, // extra, for late items; ones already seen are dropped
    memoryDays: 3, // how long seen items and sent stories are remembered
    sources: [
      ...['', '?paged=2', '?paged=3'].flatMap(page => [
        { type: 'rss', author: 'NYPost', source: `https://nypost.com/metro/feed/${page}` },
        { type: 'rss', author: 'NYPostSports', source: `https://nypost.com/sports/feed/${page}` },
      ]),
      { type: 'rss', author: 'LIPress', source: 'https://www.longislandpress.com/feed/' },
      { type: 'rss', author: 'LIPress', source: 'https://www.longislandpress.com/feed/?paged=2' },
      { type: 'rss', author: 'NBCNewYork', source: 'https://www.nbcnewyork.com/news/local/?rss=y' },
      { type: 'rss', author: 'NBCNewYorkSports', source: 'https://www.nbcnewyork.com/news/sports/?rss=y' },
      { type: 'rss', author: 'Gothamist', source: 'https://gothamist.com/feed' },
      { type: 'ny1', author: 'NY1', source: 'https://ny1.com/services/contentfeed.nyc%7Call-boroughs%7Cnews.landing.json' },
      // No public feeds of their own
      { type: 'googlenews', author: 'Newsday', source: 'site:newsday.com when:1d' },
      { type: 'googlenews', author: 'News12LI', source: 'site:longisland.news12.com when:1d' },
      // NYC Emergency Management: Notify NYC alerts and its Bluesky account
      { type: 'notify', author: 'NotifyNYC', source: 'https://feeds.everbridge.net/feeds/453003085617722/rss/rss.xml' },
      { type: 'bluesky', author: 'NYCEM', source: 'nycemergencymgt.bsky.social' },
      // Plainview
      { type: 'rss', author: 'PlainviewPatch', source: 'https://patch.com/feeds/aol/new-york/plainview' },
      { type: 'googlenews', author: 'PlainviewSearch', source: '("Plainview" "Long Island") OR "Plainview, NY" OR "Plainview-Old Bethpage" when:1d' },
    ],
  },

  gemini: {
    apiKey: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite',
    shortlistAbove: 10, // runs with more items than this are scored for importance first
    shortlistSize: 60,
    reviewModel: 'gemini-2.5-flash', // scores the items, writes the brief, and reviews it
  },

  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_CHAT_ID,
  },

  schedule: {
    timezone: process.env.TIMEZONE || 'America/New_York',
    // Every day: every 2 hours, 7 AM–11 PM ET (7 AM brief covers midnight→7 AM)
    daily: { start: 7, end: 23, intervalHours: 2, openingHour: 7 },
  },

  history: {
    maxEntries: 8, // recentBriefs / recentTweets rolling window in state.json
    reviewDays: 5, // the AI review also checks for repeats this far back, in the sent-brief log
  },

  dedup: {
    shingleSize: 3, // word-shingle size for near-dup detection
    // Strict on purpose: bias toward under-collapsing (a few near-dupes
    // slip through) rather than over-collapsing (a real story update
    // gets mistaken for a duplicate of the earlier tweet).
    jaccardThreshold: 0.85,
    // Looser than jaccardThreshold on purpose: this compares condensed,
    // paraphrased one-sentence brief bullets across runs, not near-identical
    // raw tweet text — the same story reworded by the model has much lower
    // shingle overlap than two near-duplicate tweets ever would.
    storyJaccardThreshold: 0.5,
    // Content-word overlap (share of the shorter bullet's content words found
    // in the other), for reworded copies that shingle-Jaccard misses. Stricter
    // across briefs so genuine updates to a running story still get through.
    withinBriefOverlap: 0.6,
    crossBriefOverlap: 0.8,
  },
};

module.exports = config;
