'use strict';

/**
 * NYC / Long Island brief. Same approach as the main brief (free feeds, local
 * dedup, Gemini ranking, cited bullets, Telegram), but with its own sources,
 * rules, state and schedule, so neither brief affects the other.
 *
 * Trial run, which sends nothing and saves no state:  node src/localBrief.js
 * Trial over a longer window:                         node src/localBrief.js --hours=36
 * Send for real:                                      node src/localBrief.js --send
 */

const fs = require('fs');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const config = require('./config');
const { fetchNewsFeeds } = require('./newsFeeds');
const { dedupeTweetPool, contentWordSet } = require('./dedup');
const { sendTelegram } = require('./telegram');

const DATA_DIR = process.env.EXEC_NEWS_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'local-state.json');

const SECTIONS = {
  plainview: '🏡 PLAINVIEW',
  emergency: '🚨 EMERGENCY & ALERTS',
  longisland: '🌊 LONG ISLAND',
  nyc: '🗽 NEW YORK CITY',
  sports: '🏆 NY SPORTS RESULTS',
};
const MAX_STORIES = { plainview: 10, emergency: 6, longisland: 10, nyc: 10, sports: 8 };
const BATCH = 150; // items per scoring call; longer lists get skipped over
const PLAINVIEW_RE = /\bplainview\b/i;

function log(msg) {
  console.log(`[${new Date().toISOString()}] [local] ${msg}`);
}

const RULES = `WHAT THE READER WANTS
- "plainview": ANYTHING about Plainview, Long Island (including Plainview-Old Bethpage schools, school sports, businesses, events, obituaries of note). Plainview, Texas or any other Plainview is not this.
- "emergency": active emergencies and alerts in NYC or Long Island: severe weather, fires, water main breaks, outages, evacuations, major road or transit shutdowns, public health warnings.
- "longisland": significant Nassau and Suffolk news: crime and public safety, government, taxes, transit, roads, development, business.
- "nyc": significant New York City news: the same kinds, plus New York State government decisions that affect the city or Long Island.
- "sports": ONLY the final result of a game already played by a New York area professional team (Yankees, Mets, Knicks, Nets, Liberty, Giants, Jets, Rangers, Islanders, Devils, Red Bulls, NYCFC, Gotham FC). A result says who won or lost. Complaints, reactions, records, injuries and "what we learned" pieces about a game are not results, but any article that states who won a game just played does count as that result, whatever else it discusses. Include every team's result. The Winnipeg Jets (hockey, e.g. against the Stars) are not a New York team.

ALWAYS "drop"
- Anything about schools, students, teachers, school boards, honor societies, school events or school sports, including crimes by or against them at school, unless it is about Plainview.
- All other sports: previews, injuries, trades, signings, rumours, columns, analysis, betting, college and high school teams, teams from elsewhere.
- National and international news with no specific New York City or Long Island impact, and local news from Westchester, Rockland, New Jersey or upstate.
- Entertainment, celebrities, lifestyle, food, real estate listings, promotions, opinion, history features, routine missing-person notices, novelty or viral stories (adult websites, oddities).`;

async function askJson(prompt) {
  const model = new GoogleGenerativeAI(config.gemini.apiKey).getGenerativeModel({
    model: config.gemini.reviewModel,
    generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 16384, thinkingConfig: { thinkingBudget: 1024 } },
  });
  for (let attempt = 1; ; attempt++) {
    try {
      return JSON.parse((await model.generateContent(prompt)).response.text());
    } catch (err) {
      if (attempt === 3) throw err;
      log(`Gemini failed (attempt ${attempt}): ${err.message}`);
      await new Promise(resolve => setTimeout(resolve, attempt * 10_000));
    }
  }
}

const itemLine = (item, i) => `[${i + 1}] ${item.author} [${item.createdAt}]: ${item.text.slice(0, 300)}`;

/** Gives every item a category and a 0-5 importance score. */
async function classify(items) {
  const rated = [];
  for (let start = 0; start < items.length; start += BATCH) {
    const batch = items.slice(start, start + BATCH);
    const reply = await askJson(`You sort news for a reader who lives in Plainview, Long Island.

${RULES}

Give EVERY item a category ("plainview", "emergency", "longisland", "nyc", "sports" or "drop") and a score: 5 = must know today, 3 = worth knowing, 1 = minor.
Return JSON: {"items":[[number, category, score], ...]} with one entry for each of the ${batch.length} items.

ITEMS:
${batch.map(itemLine).join('\n')}`);
    const byNumber = new Map((reply.items || []).map(([n, category, score]) => [Number(n), { category, score }]));
    batch.forEach((item, i) => rated.push({ ...item, ...(byNumber.get(i + 1) || { category: 'unrated', score: 0 }) }));
  }
  // Anything naming Plainview stays in, whatever the model made of it, unless it
  // judged it to be another Plainview
  return rated.map(item => (PLAINVIEW_RE.test(item.text) && !/texas|\btx\b|minnesota|nebraska|arkansas/i.test(item.text)
    ? { ...item, category: 'plainview', score: 5 }
    : item));
}

/** The best items of each category, so a busy one cannot crowd out the rest. */
function shortlist(rated) {
  return Object.keys(SECTIONS).flatMap(category => rated
    .filter(item => item.category === category && (category === 'plainview' || item.score >= (category === 'sports' ? 1 : 3)))
    .sort((a, b) => b.score - a.score || new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, category === 'sports' ? 30 : 25));
}

/**
 * Writes one section per call: asked for the whole brief at once, the model
 * skipped most of the items.
 */
async function write(items, sentStories) {
  const sections = await Promise.all(Object.keys(SECTIONS).map(async section => {
    const own = items.map((item, i) => ({ item, number: i + 1 })).filter(({ item }) => item.category === section);
    if (own.length === 0) return [];
    const reply = await askJson(`Write the "${section}" section of a local news brief from the items below ONLY. No outside knowledge.

${RULES}

- Cover EVERY distinct event among the items, most important first, up to ${MAX_STORIES[section]} stories. Merge items about the same event and cite them all.
- Leave an item out only if the rules above drop it, it is minor and there are more events than room, or it is in ALREADY SENT with no real new development.
- Each story is one sentence of 12 to 25 words, with the town or neighbourhood when the item gives it.
- Every fact, name and number must be in the cited items. Keep "police say", "reportedly" and the like. Never work out a score or a day. Copy numbers exactly as the item writes them: never round or convert them.
- Sports: the result of each game in one sentence, with the score only if an item gives it.

Return JSON: {"stories":[{"text":"...","items":[3,8]}]}

ALREADY SENT:
${sentStories.map(t => `- ${t}`).join('\n') || '(none)'}

ITEMS:
${own.map(({ item, number }) => itemLine(item, number - 1)).join('\n')}`);
    return (reply.stories || []).map(story => ({ ...story, section }));
  }));
  return sections.flat();
}

/**
 * Keeps only stories their cited items really support: a known section, shared
 * words, and no number the items do not give.
 */
function verifyStories(stories, items) {
  const digits = text => (String(text).replace(/(\d),(?=\d{3})/g, '$1').match(/\d+/g) || []);
  return stories.filter(story => {
    const cited = (story.items || []).map(n => items[n - 1]).filter(Boolean);
    const source = cited.map(item => item.text).join(' ');
    const sourceWords = contentWordSet(source);
    const sourceDigits = new Set(digits(source));
    const reason = !SECTIONS[story.section] ? 'unknown section'
      : cited.length === 0 ? 'no source'
      : [...contentWordSet(story.text || '')].filter(w => sourceWords.has(w)).length < 2 ? 'not in its source'
      : digits(story.text).some(d => !sourceDigits.has(d)) ? 'number not in its source'
      : story.section !== 'plainview' && /\b(school|student|honor society)/i.test(story.text) ? 'school story'
      : null;
    if (reason) log(`Story dropped (${reason}): "${String(story.text).slice(0, 100)}"`);
    return !reason;
  });
}

function formatBrief(stories) {
  return Object.entries(SECTIONS)
    .map(([key, heading]) => {
      const own = stories.filter(s => s.section === key).slice(0, MAX_STORIES[key]);
      return own.length ? [heading, ...own.map(s => `• ${s.text.trim()}`)].join('\n') : null;
    })
    .filter(Boolean)
    .join('\n\n');
}

function readState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { lastRunAt: state.lastRunAt || null, seen: state.seen || [], sent: state.sent || [] };
  } catch (err) {
    if (err.code !== 'ENOENT') log(`State unreadable, starting fresh: ${err.message}`);
    return { lastRunAt: null, seen: [], sent: [] };
  }
}

function writeState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state), 'utf8');
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

/**
 * @param {Object} opts
 * @param {boolean} opts.send - post to Telegram and remember what was covered
 * @param {number} [opts.hours] - look back this far instead of to the last run
 * @returns {Promise<{brief: string, rated: Object[]}>}
 */
async function runLocalBrief({ send = false, hours } = {}) {
  const startedAt = new Date().toISOString();
  const { lastRunAt, seen, sent } = readState();
  const since = lastRunAt && !hours
    ? new Date(new Date(lastRunAt).getTime() - config.local.lookbackHours * 3_600_000)
    : new Date(Date.now() - (hours || config.local.windowHours) * 3_600_000);

  // Sports sections are wanted here, so nothing is skipped by URL
  const fetched = await fetchNewsFeeds(since.toISOString(), { sources: config.local.sources, skipSections: null });
  // Notify NYC sends many missing-person alerts, which are not wanted
  const wanted = fetched.filter(item => !/missing (vulnerable )?(adult|child|person)/i.test(item.text));
  const { kept } = dedupeTweetPool(wanted, { against: seen });
  log(`${fetched.length} items since ${since.toISOString()} → ${kept.length} new`);
  if (kept.length === 0) {
    if (send && fetched.length === 0) await sendTelegram('⚠️ No NY brief this run: no news came back from any source.').catch(e => log(e.message));
    return { brief: '', rated: [] };
  }

  const rated = await classify(kept);
  const items = shortlist(rated);
  const stories = items.length ? verifyStories(await write(items, sent.map(s => s.text)), items) : [];
  const brief = formatBrief(stories).slice(0, 3900);
  log(`${items.length} shortlisted → ${stories.length} stories`);

  if (send) {
    if (brief) {
      const result = await sendTelegram(brief, config.local.title);
      log(`Telegram OK (message_id: ${result?.result?.message_id})`);
    }
    // Saved only after sending, so a failed send is covered again next run
    const cutoff = Date.now() - config.local.memoryDays * 86_400_000;
    const recent = list => list.filter(entry => new Date(entry.at).getTime() > cutoff);
    writeState({
      lastRunAt: startedAt,
      seen: recent([...kept.map(({ id, url, text }) => ({ id, url, text, at: startedAt })), ...seen]),
      sent: recent([...stories.map(s => ({ text: s.text, at: startedAt })), ...sent]),
    });
  }
  return { brief, rated };
}

module.exports = { runLocalBrief, verifyStories, formatBrief, shortlist };

if (require.main === module) {
  const send = process.argv.includes('--send');
  const hours = Number(process.argv.find(a => a.startsWith('--hours='))?.split('=')[1]) || undefined;
  runLocalBrief({ send, hours }).then(({ brief, rated }) => {
    console.log(`\n${config.local.title}${send ? '' : ' (trial, not sent)'}\n\n${brief || '(nothing new)'}`);
    const out = path.join(DATA_DIR, 'local-trial.tsv');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(out, ['category\tscore\tsource\ttime\theadline', ...rated.map(r => [r.category, r.score, r.author, r.createdAt, r.text.slice(0, 200)].join('\t'))].join('\n'));
    console.log(`\nEvery item and how it was rated: ${out}`);
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
