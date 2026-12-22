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
const { fetchScores } = require('./scores');

const DATA_DIR = process.env.EXEC_NEWS_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'local-state.json');

const SECTIONS = {
  plainview: '🏡 PLAINVIEW',
  emergency: '🚨 EMERGENCY & ALERTS',
  longisland: '🌊 LONG ISLAND',
  nyc: '🗽 NEW YORK CITY',
  sports: '🏆 NY SPORTS RESULTS',
};
const MAX_STORIES = { plainview: 10, emergency: 6, longisland: 10, nyc: 10, sports: 12 };
const MAX_CHARS = 3800; // Telegram cuts a message off at about 4,000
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

ALWAYS "drop"
- Anything about schools, students, teachers, school boards, honor societies, school events or school sports, including crimes by or against them at school, unless it is about Plainview.
- All sports, unless about Plainview. (Scores are added separately.)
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

/**
 * Anything naming Plainview stays in, whatever the model made of it, unless it
 * is a Plainview in another state. Nothing that does not name it (or Old
 * Bethpage) gets in.
 */
function applyPlainviewRule(item) {
  if (PLAINVIEW_RE.test(item.text) && !/texas|\btx\b|minnesota|nebraska|arkansas/i.test(item.text)) return { ...item, category: 'plainview', score: 5 };
  if (item.category === 'plainview' && !/old bethpage/i.test(item.text)) return { ...item, category: 'longisland' };
  return item;
}

/** Gives every item a category and a 0-5 importance score. */
async function classify(items) {
  const rated = [];
  for (let start = 0; start < items.length; start += BATCH) {
    const batch = items.slice(start, start + BATCH);
    const reply = await askJson(`You sort news for a reader who lives in Plainview, Long Island.

${RULES}

Give EVERY item a category ("plainview", "emergency", "longisland", "nyc" or "drop") and a score: 5 = must know today, 3 = worth knowing, 1 = minor.
Return JSON: {"items":[[number, category, score], ...]} with one entry for each of the ${batch.length} items.

ITEMS:
${batch.map(itemLine).join('\n')}`);
    const byNumber = new Map((reply.items || []).map(([n, category, score]) => [Number(n), { category, score }]));
    batch.forEach((item, i) => rated.push({ ...item, ...(byNumber.get(i + 1) || { category: 'unrated', score: 0 }) }));
  }
  return rated.map(applyPlainviewRule);
}

/** The best items of each category, so a busy one cannot crowd out the rest. */
function shortlist(rated) {
  return Object.keys(SECTIONS).flatMap(category => rated
    .filter(item => item.category === category && (category === 'plainview' || item.score >= 3))
    .sort((a, b) => b.score - a.score || new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 25));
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
- Never name the news outlet that reported it, and never add "according to reports". Do say who claims what ("police say").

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
  // "$96K", "$96,000" and "96000" are the same number
  const digits = text => (String(text).replace(/(\d),(?=\d{3})/g, '$1').replace(/(\d)[Kk]\b/g, '$1000').match(/\d+/g) || []);
  return stories.filter(story => {
    const cited = (story.items || []).map(n => items[n - 1]).filter(Boolean);
    const source = cited.map(item => item.text).join(' ');
    const sourceWords = contentWordSet(source);
    const sourceDigits = new Set(digits(source));
    const reason = !SECTIONS[story.section] ? 'unknown section'
      : cited.length === 0 ? 'no source'
      : [...contentWordSet(story.text || '')].filter(w => sourceWords.has(w)).length < 2 ? 'not in its source'
      : digits(String(story.text).replace(/News ?12( Long Island|LI)?/gi, '')).some(d => !sourceDigits.has(d)) ? 'number not in its source'
      : story.section !== 'plainview' && /\b(school|student|honor society)/i.test(story.text) ? 'school story'
      : null;
    if (reason) log(`Story dropped (${reason}): "${String(story.text).slice(0, 100)}"`);
    return !reason;
  });
}

/**
 * The model has left a Plainview item out before, so add the headline of any
 * the brief does not cover. Skips one that only repeats a story already there.
 */
function coverPlainview(stories, items, sentStories = []) {
  const overlaps = (a, b) => {
    const [x, y] = [contentWordSet(a), contentWordSet(b)];
    return [...x].filter(w => y.has(w)).length >= 0.6 * Math.min(x.size, y.size);
  };
  const cited = new Set(stories.flatMap(s => s.items || []));
  const all = [...stories];
  items.forEach((item, i) => {
    if (item.category !== 'plainview' || cited.has(i + 1)) return;
    const headline = item.text.split(/(?<=[a-z0-9][.!?]) /)[0].slice(0, 200);
    const covered = [...sentStories, ...all.filter(s => s.section === 'plainview').map(s => s.text)];
    if (!covered.some(text => overlaps(headline, text))) all.push({ section: 'plainview', text: headline, items: [i + 1] });
  });
  return all;
}

function formatBrief(stories) {
  const bySection = Object.keys(SECTIONS).map(key => stories.filter(s => s.section === key).slice(0, MAX_STORIES[key]));
  const render = () => Object.values(SECTIONS)
    .map((heading, i) => (bySection[i].length ? [heading, ...bySection[i].map(s => `• ${s.text.trim()}`)].join('\n') : null))
    .filter(Boolean)
    .join('\n\n');
  // Too long: trim the least important story of the longest news section, so
  // Plainview and the scores at the end are never cut off
  const trimmable = ['nyc', 'longisland', 'emergency'].map(key => bySection[Object.keys(SECTIONS).indexOf(key)]);
  while (render().length > MAX_CHARS) {
    const longest = trimmable.reduce((a, b) => (b.length > a.length ? b : a));
    if (longest.length === 0) break;
    longest.pop();
  }
  return render();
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

  // Nothing is skipped by URL: Plainview school sports are wanted
  const [fetched, games] = await Promise.all([
    fetchNewsFeeds(since.toISOString(), { sources: config.local.sources, skipSections: null, brief: send ? config.local.title : undefined }),
    // A few hours further back, for games that began before the last run ended
    fetchScores(new Date(since.getTime() - 4 * 3_600_000)),
  ]);
  const reported = new Set(seen.map(entry => entry.id));
  const scores = games.filter(game => !reported.has(game.id));
  // Notify NYC sends many missing-person alerts, which are not wanted
  const wanted = fetched.filter(item => !/missing (vulnerable )?(adult|child|person)/i.test(item.text));
  const { kept } = dedupeTweetPool(wanted, { against: seen });
  log(`${fetched.length} items since ${since.toISOString()} → ${kept.length} new`);
  if (kept.length === 0 && scores.length === 0) {
    if (send && fetched.length === 0) await sendTelegram('⚠️ No NY brief this run: no news came back from any source.').catch(e => log(e.message));
    return { brief: '', rated: [] };
  }

  const rated = kept.length ? await classify(kept) : [];
  const items = shortlist(rated);
  const sentStories = sent.map(s => s.text);
  const written = items.length ? verifyStories(await write(items, sentStories), items) : [];
  const stories = coverPlainview(written, items, sentStories);
  const brief = formatBrief([...stories, ...scores.map(game => ({ section: 'sports', text: game.text }))]);
  log(`${items.length} shortlisted → ${stories.length} stories, ${scores.length} scores`);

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
      seen: recent([...[...kept, ...scores.map(({ id }) => ({ id }))].map(({ id, url, text }) => ({ id, url, text, at: startedAt })), ...seen]),
      sent: recent([...stories.map(s => ({ text: s.text, at: startedAt })), ...sent]),
    });
  }
  return { brief, rated };
}

module.exports = { runLocalBrief, applyPlainviewRule, coverPlainview, verifyStories, formatBrief, shortlist };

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
