'use strict';

const { GoogleGenerativeAI } = require('@google/generative-ai');
const config = require('./config');
const { dedupeBulletsAgainstText, contentWordSet } = require('./dedup');

let _genAI = null;
function getGenAI() {
  if (!_genAI) _genAI = new GoogleGenerativeAI(config.gemini.apiKey);
  return _genAI;
}

const STOPWORDS = new Set([
  'the','a','an','and','or','but','in','on','at','to','for','of','with','by',
  'from','as','is','was','are','were','be','been','being','have','has','had',
  'do','does','did','will','would','could','should','may','might','shall','can',
  'not','no','nor','so','yet','both','either','neither','each','few','more',
  'most','other','some','such','than','too','very','just','that','this','these',
  'those','its','it','he','she','they','we','you','his','her','their','our',
  'your','after','before','also','about','into','over','under','between',
  'during','against','including','following','within','without','according',
  'because','there','where','when','which','what','who','how','all','only',
  'said','says','say','told','claim','claims','report','reports','amid','says',
]);

/**
 * Strips bullets that either have no [Tx] citation or whose cited tweet(s)
 * share fewer than 2 content words with the bullet text.
 * Returns the brief with all citation tags removed. The tags are the only link
 * back to the sources, so what later steps need to know about a story is noted
 * in `marks`: { zeroHedgeOnly, updates }, two sets of story texts.
 */
function verifyCitations(briefText, allTweets, marks = { zeroHedgeOnly: new Set(), updates: new Set() }) {
  const CITE_RE = /\s*\[T\d+(?:,\s*T\d+)*\]/g;
  // A single well-formed citation bracket, used to reject brackets that
  // merely start with "[Tx" but contain other text — e.g. a model
  // hallucinated annotation like "[T60 - duplicate context...]" — rather
  // than loosely parsing whatever T-numbers happen to appear inside them.
  const CLEAN_CITE_RE = /^\[T\d+(?:,\s*T\d+)*\]$/;

  let inUrgentSection = false;
  let inKeySection = false;
  const lines = briefText.split('\n').map(restoreHeading);
  const cleaned = lines.map(line => {
    let trimmed = line.trim();

    // Track which section we're in so plain-text URGENT items are detected
    if (trimmed.startsWith('🚨 URGENT DEVELOPMENTS')) { inUrgentSection = true; return line; }
    if (trimmed.startsWith('KEY INTELLIGENCE'))        { inUrgentSection = false; inKeySection = true; return line; }

    // Section header lines pass through untouched here — emptiness is
    // resolved by removeEmptyHeaders() below, once the final bullet set
    // (after citation stripping) is known.
    if (isSectionHeaderLine(trimmed)) return line;

    // Normalize bullets that mistakenly lead with a category emoji instead
    // of "*" (format drift from the model) so they're classified correctly
    // below and go through citation verification like every other bullet —
    // otherwise they'd silently skip verification entirely.
    const emojiPrefix = CATEGORY_EMOJIS.find(e => trimmed.startsWith(`${e} `));
    if (emojiPrefix) {
      trimmed = `* ${trimmed.slice(emojiPrefix.length).trim()}`;
      line = trimmed;
    }

    // Classify content lines that need citation verification
    // — URGENT section: non-empty lines that aren't the header itself
    // — 🚨-prefixed items (old-style urgent bullets)
    // — * bullets (KEY INTELLIGENCE items)
    const isUrgentItem   = inUrgentSection && trimmed.length > 20;
    const isUrgentBullet = /^🚨/.test(trimmed)
      && !trimmed.startsWith('🚨 URGENT DEVELOPMENTS')
      && !trimmed.startsWith('🚨 BREAKING');
    // Any non-blank line under KEY INTELLIGENCE is story content, "*" or not.
    // Gemini sometimes drops the "*" (and echoes the exclusion list with a
    // fake "[STORY EXCLUSION LIST]" tag instead of a [Tx] citation); lines
    // like that previously skipped verification and shipped unchecked.
    const isKeyBullet    = trimmed.startsWith('*') || (inKeySection && trimmed.length > 0);

    if (!isUrgentItem && !isUrgentBullet && !isKeyBullet) return line;

    // Must have at least one citation-looking bracket, and every such
    // bracket must be a clean [Tx] / [Tx,Ty] list — a malformed bracket
    // (extra text after the tweet number) means the line is treated as
    // uncited rather than having its numbers loosely extracted.
    const bracketMatches = trimmed.match(/\[T\d+[^\]]*\]/g) || [];
    if (bracketMatches.length === 0) return null;
    if (bracketMatches.some(b => !CLEAN_CITE_RE.test(b))) return null;

    // Collect all cited tweet indices (1-based in prompt → 0-based in array)
    const indices = [...trimmed.matchAll(/T(\d+)/g)]
      .map(m => parseInt(m[1], 10) - 1);

    // Content words from bullet (citation tags stripped)
    const bulletClean = trimmed
      .replace(CITE_RE, '')
      .replace(/^\*\s*|^🚨\s*/, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ');
    const contentWords = bulletClean.split(/\s+/)
      .filter(w => w.length > 3 && !STOPWORDS.has(w));

    if (contentWords.length === 0) return null;

    // At least one cited tweet must share ≥2 content words with the bullet
    const verified = indices.some(idx => {
      if (idx < 0 || idx >= allTweets.length) return false;
      const tLow = allTweets[idx].text.toLowerCase();
      return contentWords.filter(w => tLow.includes(w)).length >= 2;
    });

    if (!verified) return null;
    const cited = indices.map(i => allTweets[i]).filter(Boolean);
    let story = dropInventedDays(fixCredits(line.replace(CITE_RE, ''), cited), cited);
    const zeroHedgeOnly = cited.every(t => authorOf(t).toLowerCase() === 'zerohedge');
    if (zeroHedgeOnly) story = creditZeroHedge(story);
    if (zeroHedgeOnly) marks.zeroHedgeOnly.add(storyText(story));
    if (cited.some(t => t.updates)) marks.updates.add(storyText(story));
    return story;
  });

  // Global safety net: strip any [Tx] tags that weren't caught per-line,
  // then drop any section header left with no content beneath it.
  const withoutEmptyHeaders = removeEmptyHeaders(cleaned.filter(l => l !== null));
  return withoutEmptyHeaders
    .join('\n')
    .replace(CITE_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const authorOf = tweet => String(tweet.author?.userName || tweet.author || '');
const storyText = line => line.trim().replace(/^(?:[*•-]\s+|🚨\s*)+/, '');

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayIn = (date, timeZone) => new Date(date).toLocaleDateString('en-US', { weekday: 'long', timeZone });

/** Removes "on Friday" when no cited item mentions Friday or was posted on one. */
function dropInventedDays(line, citedTweets) {
  return DAYS.reduce((text, day) => {
    const known = citedTweets.some(t => new RegExp(`\\b${day.slice(0, 3)}(?:\\b|${day.slice(3)})`, 'i').test(t.text)
      || (Date.parse(t.createdAt) && [dayIn(t.createdAt, 'UTC'), dayIn(t.createdAt, 'America/New_York')].includes(day)));
    if (known) return text;
    const fixed = text.replace(new RegExp(`,? (?:on|late|early|since) ${day}(?: (?:morning|afternoon|evening|night))?\\b`, 'g'), '');
    if (fixed !== text) console.log(`[${new Date().toISOString()}] Day not in the source removed (${day}): "${fixed.trim().slice(0, 100)}"`);
    return fixed;
  }, line);
}

// ZeroHedge mostly retells other outlets' stories, often days later. Credit the
// outlet it names, or else ZeroHedge itself.
function creditZeroHedge(line) {
  if (/zero ?hedge/i.test(line) || OUTLETS.some(([name]) => line.includes(name))) return line;
  return `${line.trimEnd().replace(/[.\s]+$/, '')}, ZeroHedge reports.`;
}

/** Moves stories that rest on ZeroHedge alone out of URGENT. Expects tidyLayout() output. */
function demoteZeroHedge(briefText, zeroHedgeOnly) {
  return moveOutOfUrgent(briefText, new Map([...zeroHedgeOnly].map(story => [story, 'INTERNATIONAL'])), 'ZeroHedge only');
}

/**
 * Moves urgent items down to the top of their normal section. `sectionOf` maps
 * story text → section name; an unknown name falls back to INTERNATIONAL.
 * Expects tidyLayout() output.
 */
function moveOutOfUrgent(briefText, sectionOf, reason) {
  const lines = briefText.split('\n');
  const moved = lines.filter(l => l.startsWith('🚨 ') && sectionOf.has(storyText(l)));
  if (moved.length === 0) return briefText;
  const rest = removeEmptyHeaders(lines.filter(l => !moved.includes(l)));
  if (!rest.includes('KEY INTELLIGENCE:')) rest.push('KEY INTELLIGENCE:');
  for (const line of moved.reverse()) { // last first, as each goes to the top of its section
    const heading = HEADING_BY_NAME.get(headingName(String(sectionOf.get(storyText(line)) || '').toUpperCase()));
    const target = heading && !heading.startsWith('🚨') ? heading : '🌍 INTERNATIONAL';
    console.log(`[${new Date().toISOString()}] Moved out of Urgent to ${target} (${reason}): "${line.slice(0, 100)}"`);
    if (!rest.includes(target)) rest.push(target);
    rest.splice(rest.indexOf(target) + 1, 0, `* ${storyText(line)}`);
  }
  return tidyLayout(rest.join('\n'));
}

// Bare section-header lines from the KEY INTELLIGENCE format (see buildPrompt's
// OUTPUT FORMAT section) — matched by exact text, NOT by leading emoji, because
// individual 🚨 URGENT bullets also start with 🚨 and must NOT be filtered out.
const SECTION_HEADERS = new Set([
  '🚨 URGENT DEVELOPMENTS', '🚨 BREAKING', '📈 MARKETS', '🏛️ POLITICS', '🛡️ SECURITY', '🌍 INTERNATIONAL',
  '⚖️ JUSTICE', '💼 BUSINESS', '📊 DATA', '🎯 INTEL', '🌡️ CLIMATE', '💊 HEALTH',
  '⚡ ENERGY', '🏗️ INFRASTRUCTURE', '🚗 TECHNOLOGY', '💰 CRYPTO', '🏠 HOUSING',
  '📱 SOCIAL', 'UNCATEGORIZED INTEL',
]);

// The model often appends a trailing colon to section headers even though
// SECTION_HEADERS lists the bare form — match either.
function isSectionHeaderLine(trimmedLine) {
  return SECTION_HEADERS.has(trimmedLine) || SECTION_HEADERS.has(trimmedLine.replace(/:\s*$/, ''));
}

// Outlets the model may credit → how the source item or its account names them
const OUTLETS = [
  ['New York Times', /new york times|\bNYT\b/i], ['Washington Post', /washington post|\bWaPo\b/i],
  ['Wall Street Journal', /wall street journal|\bWSJ\b/i], ['Associated Press', /associated press|\bAP\b/],
  ['Financial Times', /financial times|\bFT\b/], ['Al Jazeera', /al jazeera|AJEnglish/i],
  ['Bloomberg', /bloomberg/i], ['Reuters', /reuters/i], ['Axios', /axios/i], ['CNN', /\bCNN\b/], ['Politico', /politico/i],
];

/**
 * Replaces a credit to an outlet that none of the cited items mention with
 * "a report": seen when a headline ended in just "- report" and the model
 * filled in "The New York Times".
 */
function fixCredits(line, citedTweets) {
  const sources = citedTweets.map(t => `${t.author?.userName || t.author || ''} ${t.text}`).join(' ');
  return OUTLETS.reduce((text, [name, alias]) => {
    if (!text.includes(name) || alias.test(sources)) return text;
    const fixed = text
      .replace(new RegExp(`\\b(?:[Tt]he )?${name} (?:reports|reported|says|said)\\b`), 'A report says')
      .replace(new RegExp(`\\baccording to (?:an? |the )?${name}(?: reports?)?\\b`, 'i'), 'according to a report')
      .replace(/([,;] )A report says/, '$1a report says');
    console.log(`[${new Date().toISOString()}] Credit to ${name} not in the source: "${fixed.trim().slice(0, 100)}"`);
    return fixed;
  }, line);
}

// The model sometimes drops or alters a heading's emoji ("SECURITY:", "TECH:").
// Put the standard heading back, or the line would be treated as a story.
const headingName = line => line.replace(/^[^A-Z]+|[^A-Z]+$/g, '');
const HEADING_BY_NAME = new Map([...SECTION_HEADERS].map(h => [headingName(h), h]));
HEADING_BY_NAME.set('TECH', '🚗 TECHNOLOGY');
function restoreHeading(line) {
  if (/[a-z0-9]/.test(line) || isSectionHeaderLine(line.trim())) return line;
  return HEADING_BY_NAME.get(headingName(line)) || line;
}

// Leading emoji of every SECTION_HEADERS entry that actually has one.
// Excludes "UNCATEGORIZED INTEL" (no emoji) and "🚨" — shared by the
// BREAKING header and legitimate 🚨 URGENT bullets, which must keep their
// prefix rather than being rewritten to "*".
const CATEGORY_EMOJIS = [...SECTION_HEADERS]
  .map(header => header.split(' ')[0])
  .filter(token => /[^\x00-\x7F]/.test(token) && token !== '🚨');

/**
 * Drops any section header line that has no non-blank, non-header content
 * before the next header (or the end of the text) — enforces the prompt's
 * "only output a section header if it has content" rule at the code level,
 * since Gemini doesn't reliably follow it, especially once citation
 * verification has stripped every bullet a header had.
 */
function removeEmptyHeaders(lines) {
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (isSectionHeaderLine(trimmed)) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j++;
      const nextTrimmed = j < lines.length ? lines[j].trim() : '';
      const isEmpty = j >= lines.length
        || isSectionHeaderLine(nextTrimmed)
        || nextTrimmed.startsWith('KEY INTELLIGENCE')
        || nextTrimmed.startsWith('🚨 URGENT DEVELOPMENTS');
      if (isEmpty) continue;
    }
    result.push(lines[i]);
  }
  return result;
}

/**
 * Splits a single brief's text into its individual story bullets, dropping
 * blank lines and the "🚨 URGENT DEVELOPMENTS" / "KEY INTELLIGENCE" /
 * category header lines — but keeping individual 🚨-prefixed URGENT items,
 * which are real story content, not headers.
 */
function extractBullets(briefText) {
  return String(briefText).split('\n')
    .map(l => l.trim().replace(/\s*\[STORY EXCLUSION LIST\]/g, ''))
    .filter(l =>
      l.length > 0 &&
      !l.startsWith('🚨 URGENT') &&
      !l.startsWith('KEY INTELLIGENCE') &&
      !isSectionHeaderLine(l)
    );
}

/**
 * Builds a "do not repeat" section from recent brief history, as a flat list
 * of individual story bullets rather than full brief blocks — a narrative
 * block invites the model to copy phrasing/numbers wholesale, whereas a flat
 * per-story list gives it a direct comparison target. Safe to feed back
 * because verifyCitations() strips any bullet that isn't backed by a tweet
 * in the CURRENT batch, so an echoed/anchored old fact can't survive even if
 * the model copies it — it structurally closes the hallucination vector that
 * killed the original (full-brief-block) version of this feature.
 */
function buildDeduplicationSection(recentBriefs) {
  if (!recentBriefs || recentBriefs.length === 0) return '';

  const bullets = recentBriefs.flatMap(extractBullets);

  if (bullets.length === 0) return '';

  const bulletList = bullets.map(b => `- ${b}`).join('\n');
  const n = recentBriefs.length;

  return `STORY EXCLUSION LIST — these stories were already reported in the last ${n} brief${n > 1 ? 's' : ''}. Do NOT include any story whose actor + core fact matches an item below, even if a new tweet words it differently. Only include it again if a tweet in the current dataset adds a materially new data point: a new named casualty count, a new confirmed statistic, a new location, or a confirmed escalation. Restatements and updates-without-new-facts must be skipped entirely. This list is NOT a source of facts: never copy, repeat, or cite any item from it. If nothing in the current tweets is new, output only the two section headings.
${bulletList}

`;
}

/**
 * Generates an intelligence briefing from stripped tweet batches.
 * Every bullet in the output is verified against the source tweet corpus —
 * uncited or unverifiable bullets are stripped before returning.
 *
 * @param {Object} strippedBatches - { tweets1..5 }
 * @param {string[]} [opts.recentBriefs] - up to config.history.maxEntries previous
 *   brief texts (newest first), used to suppress already-reported stories
 * @param {{sentAt: string, text: string}[]} [opts.sentBriefs] - briefs of the last
 *   few days (newest first), so the review also catches older repeats
 * @returns {string} Verified brief text
 */
async function generateBrief(strippedBatches, { modelOverride, recentBriefs = [], sentBriefs = [] } = {}) {
  let allTweets = [
    ...strippedBatches.tweets1,
    ...strippedBatches.tweets2,
    ...strippedBatches.tweets3,
    ...strippedBatches.tweets4,
    ...strippedBatches.tweets5,
  ];

  // Most-recent-first: biases both the model's attention and the prompt's
  // explicit recency instruction toward the freshest source when multiple
  // tweets report conflicting values for the same metric (e.g. a commodity
  // price). Sorted once, shared by buildPrompt (citation numbering) and
  // verifyCitations (index lookup) so [Tx] tags line up with the same order.
  allTweets.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const scored = allTweets.length > config.gemini.shortlistAbove;
  if (scored) allTweets = await shortlistTweets(allTweets, recentBriefs);

  const prompt = buildPrompt({ allTweets, currentUtcDatetime: new Date().toISOString(), recentBriefs });

  // The lite model skips stories and drops attributions, so it only writes tiny runs
  const resolvedModel = modelOverride || (scored ? config.gemini.reviewModel : config.gemini.model);
  // Hard cap on generation length. Target output is 2,800-3,400 chars (~700-850
  // tokens) plus citation tags; 1536 tokens (~6,000 chars) leaves comfortable
  // headroom while still hard-stopping the repetition-loop failure mode seen
  // on 2026-09-03, where an uncapped flash-lite call produced 288,204 chars
  // before the 3,800-char post-hoc truncation discarded almost all of it.
  const generationConfig = resolvedModel.startsWith('gemini-2.5')
    ? { thinkingConfig: { thinkingBudget: 0 }, responseModalities: ['text'], maxOutputTokens: 1536 }
    : { responseModalities: ['text'], maxOutputTokens: 1536 };
  const model = getGenAI().getGenerativeModel({ model: resolvedModel, generationConfig });

  const result = await model.generateContent(prompt);
  const rawText = result.response.text();
  if (!rawText.trim()) {
    // e.g. Gemini's content filter. Throw so the caller retries: an empty brief
    // would otherwise look like "no news" and every item would be marked as seen.
    const response = result.response;
    const reason = response.promptFeedback?.blockReason || response.candidates?.[0]?.finishReason || 'unknown reason';
    throw new Error(`Gemini returned no text (${reason})`);
  }
  const marks = { zeroHedgeOnly: new Set(), updates: new Set() };
  const verified = verifyCitations(rawText, allTweets, marks);
  const reviewed = await reviewBrief(dedupeAgainstRecentBriefs(verified, recentBriefs, marks.updates), recentBriefs, sentBriefs);
  return demoteZeroHedge(tidyLayout(reviewed), marks.zeroHedgeOnly);
}

/**
 * Given a long list, the writer skips major stories at random. So first score
 * every item 0-5, then pass on only the best, flagging the top ones as
 * must-cover: the 4s and 5s on a normal run, only the 5s when there are too
 * many of those (overnight). Keeps the input order.
 * It also spots items giving the outcome or a higher toll of a story already
 * sent. Those are must-cover too, whatever their score, and carry the sent
 * story in `updates`; otherwise the writer takes them for repeats.
 * If scoring fails, the writer gets the full list as before.
 */
const MAX_MUST_COVER = 20; // items, so roughly 10-15 distinct stories

async function shortlistTweets(allTweets, recentBriefs = []) {
  const sent = (recentBriefs || []).flatMap(extractBullets).map(storyText);
  const prompt = `You are the news desk editor for a C-suite intelligence brief. Score EVERY numbered item for importance and return JSON only.

5 = top story the brief must carry: war or major military action, mass-casualty event or major natural disaster, central bank decision or major market shock, sabotage (including of cables, pipelines or power grids) or terrorism, a major government decision affecting other countries or markets, the resignation, dismissal or death of a head of government, minister, top commander or comparably prominent figure.
4 = important geopolitical, security, economic, energy, policy or major business news; any shift in Israeli government or military policy, or in Israel's talks with its neighbours, even if only reported; senior appointments, ambassadors leaving, and changes in who may lead a country; regulatory clearance for major energy, nuclear or AI projects.
3 = relevant but secondary.
1-2 = minor, local, or background and analysis with no new event.
0 = sport (including sporting sanctions and eligibility), celebrity, culture, lifestyle, opinion, advice, promotion.
Use 5 sparingly: about 10 separate stories at most. Judge by importance, not by how recent the item is. Score repeats of a story the same.

updates: also compare EVERY item with ALREADY SENT (at the end) and list each item that moves on a sent story in one of these two ways:
- outcome: something sent as planned, expected, due or pending has now happened or been decided. was = the sent words, now = the item's words (was "will execute three men", now "executes"; was "vote due", now "vote passes").
- toll: the item gives MORE dead for the SAME event. was and now = the two death tolls, as numbers (was 5, now 7).
It must be the same event in the same place. Another event of the same kind is never an update: a second boat strike, a new attack on the same city, another protest. New details, reactions and repeats do not count either. Skip it if any sent story already gives that outcome or toll. Short headlines count as much as long items. List every item that reports the update.

Return exactly: {"updates":[{"item":7,"sent":"S3","kind":"toll","was":5,"now":7}],"scores":[[1,3],[2,0]]}, with scores as [item number, score], one pair for each of the ${allTweets.length} items, in order.

ITEMS:
${allTweets.map((t, i) => `${i + 1}. ${t.text.slice(0, 280)}`).join('\n')}

ALREADY SENT, newest first (for updates only, do not score these):
${sent.map((b, i) => `S${i + 1}. ${b}`).join('\n') || '(none)'}`;

  try {
    const model = getGenAI().getGenerativeModel({
      model: config.gemini.reviewModel,
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        maxOutputTokens: 16384,
        thinkingConfig: { thinkingBudget: 2048 },
      },
    });
    const result = await model.generateContent(prompt);
    // Read the pairs directly: one slip in a long reply would fail JSON.parse
    const reply = result.response.text();
    const updates = new Map((reply.match(/\{[^{}]*"item"[^{}]*\}/g) || [])
      .flatMap(o => { try { return [JSON.parse(o)]; } catch { return []; } })
      .map(u => ({ ...u, sentStory: sent[String(u.sent).replace(/^S/i, '') - 1] }))
      // A toll must really be higher than one already sent, or it is another event
      .filter(u => u.sentStory && (u.kind === 'outcome' || (u.kind === 'toll' && u.was > 0 && u.now > u.was)))
      .map(u => [u.item, u.sentStory]));
    const pairs = reply.matchAll(/\[\s*(\d+)\s*,\s*([0-5])\s*\]/g);
    const scores = new Map([...pairs].map(([, n, score]) => [Number(n), Number(score)]));
    if (scores.size < allTweets.length * 0.9) throw new Error(`only ${scores.size} of ${allTweets.length} items scored`);

    const scored = allTweets.map((tweet, i) => ({ tweet, i, score: scores.get(i + 1) ?? 3 }));
    const isUpdate = s => updates.has(s.i + 1);
    const best = scored
      .filter(s => s.score >= 2 || isUpdate(s))
      .sort((a, b) => isUpdate(b) - isUpdate(a) || b.score - a.score || a.i - b.i)
      .slice(0, config.gemini.shortlistSize)
      .sort((a, b) => a.i - b.i);
    if (best.length === 0) throw new Error('no items scored as news');
    const mustCover = best.filter(s => s.score >= 4).length <= MAX_MUST_COVER ? 4 : 5;
    const isTop = s => s.score >= mustCover || isUpdate(s);
    const top = best.filter(isTop).length;
    best.filter(isUpdate).forEach(s => console.log(`[${new Date().toISOString()}] Update: "${s.tweet.text.slice(0, 80)}" moves on "${updates.get(s.i + 1).slice(0, 80)}"`));
    console.log(`[${new Date().toISOString()}] Shortlist: ${allTweets.length} items → ${best.length} (${top} top-story items)`);
    return best.map(s => (isTop(s)
      ? { ...s.tweet, topStory: true, ...(isUpdate(s) && { updates: updates.get(s.i + 1) }) }
      : s.tweet));
  } catch (err) {
    console.error(`[gemini] Shortlist skipped, using all items: ${err.message}`);
    return allTweets;
  }
}

/**
 * Rebuilds the brief in one fixed layout, whatever the model returned: urgent
 * items first, then each section once, every story on its own bullet. Fixes
 * missing bullets, repeated or missing headings, and a brief written twice.
 */
function tidyLayout(briefText) {
  const urgent = [];
  const sections = new Map(); // heading ('' = none given) → stories
  let current = null; // null = in the urgent section
  let started = false;

  for (const line of briefText.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('🚨 URGENT DEVELOPMENTS')) { current = null; started = true; continue; }
    if (t.startsWith('KEY INTELLIGENCE')) { current = ''; started = true; continue; }
    if (isSectionHeaderLine(t)) { current = t.replace(/:\s*$/, ''); started = true; continue; }
    const story = t.replace(/^(?:[*•-]\s+|🚨\s*)+/, '');
    if (!started) { current = t.startsWith('🚨') ? null : ''; started = true; }
    if (current === null) urgent.push(story);
    else sections.set(current, [...(sections.get(current) || []), story]);
  }

  const blocks = [];
  if (urgent.length) blocks.push('🚨 URGENT DEVELOPMENTS:', ...urgent.map(story => `🚨 ${story}`));
  if (sections.size) blocks.push('KEY INTELLIGENCE:');
  for (const [heading, stories] of sections) {
    blocks.push([heading, ...stories.map(story => `* ${story}`)].filter(Boolean).join('\n'));
  }
  return blocks.join('\n\n');
}

const isStoryLine = line => {
  const t = line.trim();
  return t.length > 0 && !t.startsWith('🚨 URGENT') && !t.startsWith('KEY INTELLIGENCE') && !isSectionHeaderLine(t);
};

/**
 * Stories sent in the last few days that share words with any of `stories`, each
 * ending with the day it was sent. Only the closest few per story, rare words
 * counting most: the full list is hundreds long and the review loses track of it.
 */
const OLDER_PER_STORY = 5;

function olderMatches(stories, sentBriefs, known = new Set()) {
  const older = new Map(); // story → { label, words }, latest sending first
  for (const { sentAt, text } of sentBriefs || []) {
    const day = new Date(sentAt).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: config.schedule.timezone });
    for (const story of extractBullets(text).map(storyText)) {
      if (!known.has(story) && !older.has(story)) older.set(story, { label: `${story} (sent ${day})`, words: contentWordSet(story) });
    }
  }
  const pool = [...older.values()];
  const uses = new Map();
  pool.forEach(o => o.words.forEach(w => uses.set(w, (uses.get(w) || 0) + 1)));
  const picked = new Set();
  for (const story of stories) {
    const words = [...contentWordSet(story)];
    pool
      .map(o => ({ o, shared: words.filter(w => o.words.has(w)) }))
      .filter(m => m.shared.length >= 2)
      .map(m => ({ ...m, weight: m.shared.reduce((sum, w) => sum + Math.log(1 + pool.length / uses.get(w)), 0) }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, OLDER_PER_STORY)
      .forEach(m => picked.add(m.o));
  }
  return pool.filter(o => picked.has(o)).map(o => o.label);
}

/**
 * Limits on calling a story a retelling of one sent days ago, since a wrong call
 * loses real news. Attacks, protests, closures and the like recur, so a new one
 * looks just like the last. And a plan now carried out, or a bill moving on from
 * one chamber, is a new step.
 */
const RECURRING_RE = /\b(hits?|halt\w*|accus\w+|criticiz\w+|demand\w*|vow\w*|warn\w*|urg(es|ed|ing)|air ?strikes?|strikes?|struck|attack(s|ed|ing)?|raid(s|ed)?|drones?|missiles?|shell(ing|ed)|mines?|tankers?|explo\w+|blasts?|clash\w*|protest\w*|demonstrat\w+|kill(s|ed|ing)?|dead|deaths?|injur\w+|wounded|shot|shooting|gunm[ae]n|arrest\w*|detain\w*|seiz\w+|suspend\w*|outages?|power cuts?|clos(es|ed|ing|ures?)|earthquakes?|quake|flood\w*)\b/i;
const PLAN_RE = /\b(will|would|may|might|could|plans?|planned|planning|proposes?|proposed|intends?|expected|set to|due to|to be|aims?|prepar\w+|clearing the way|looks to|agreed to)\b/i;

const FINAL_RE = /\b(adopt(s|ed)|finaliz\w+|signs?|signed|enact\w*|final approval|takes? effect|took effect)\b/i;
const COUNT_RE = /\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/gi;

function canBeRetold(sentStory, story) {
  if (FINAL_RE.test(story) && !FINAL_RE.test(sentStory)) return false;
  const counts = [sentStory, story].map(t => (t.match(COUNT_RE) || []).map(w => w.toLowerCase()));
  if (counts[0].length && counts[1].length && !counts[0].some(w => counts[1].includes(w))) return false;
  if (RECURRING_RE.test(sentStory) && RECURRING_RE.test(story)) return false;
  if (PLAN_RE.test(sentStory) && !PLAN_RE.test(story)) return false;
  // "Congress" or the Senate acting after the House (or the other way round) is a
  // new step; "House and Senate" retells either
  const chamber = t => (/\bcongress\b/i.test(t) || (/\bsenate\b/i.test(t) && /\bhouse\b(?! of)/i.test(t)) ? 'both'
    : /\bsenate\b/i.test(t) ? 'senate' : /(?<!white )\bhouse\b(?! of)/i.test(t) ? 'house' : null);
  const [then, now] = [chamber(sentStory), chamber(story)];
  if (then === 'house' && now && now !== 'house') return false;
  if (then === 'senate' && now === 'house') return false;
  return true;
}

/**
 * Cuts a story in two or more where the review's parts start. Only cuts at "and",
 * "while", "whereas" or ";" before a new subject, so every word stays and
 * "…, and the blaze is contained" is left alone. Returns null if it can't.
 */
function cutStory(story, parts) {
  const cuts = [];
  for (const part of parts.slice(1)) {
    const start = part.trim().split(/\s+/).slice(0, 2).join(' ');
    if (/^(the|it|its|he|she|they|their|this|authorities|officials|police)\b/i.test(start)) return null;
    const from = cuts.length ? cuts[cuts.length - 1].end : 0;
    const at = start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    const m = new RegExp(`(?:[,;]?\\s+(?:and|while|whereas)\\s+|;\\s+)(?=${at}(?![\\p{L}\\p{N}]))`, 'iu').exec(story.slice(from));
    if (!m) return null;
    cuts.push({ start: from + m.index, end: from + m.index + m[0].length });
  }
  const texts = parts.map((_, k) => story.slice(k ? cuts[k - 1].end : 0, cuts[k]?.start));
  if (texts.some(t => t.split(/\s+/).length < 4)) return null;
  return texts.map(t => t.trim().replace(/^./u, c => c.toUpperCase()).replace(/([^.!?])$/, '$1.'));
}

/**
 * Applies the review's splits: a bullet judged as two events becomes two lines,
 * each with its own verdict. Returns the new lines, their story line numbers,
 * and the verdicts renumbered to match.
 */
function splitJoined(lines, storyIdx, items) {
  const numberOf = new Map(storyIdx.map((i, n) => [i, n + 1]));
  const out = { lines: [], storyIdx: [], verdicts: new Map() };
  const firstNew = new Map(); // old bullet number → its (first) new number
  lines.forEach((line, i) => {
    const n = numberOf.get(i);
    if (!n) { out.lines.push(line); return; }
    const own = items.filter(item => item.n === n);
    const story = storyText(line);
    const texts = own.length >= 2 && own.every(v => typeof v.text === 'string' && v.text.trim())
      ? cutStory(story, own.map(v => v.text)) : null;
    if (texts) console.log(`[${new Date().toISOString()}] Review split #${n} into ${texts.length}: "${story.slice(0, 160)}"`);
    // A refused split keeps the line whole, so it goes only if every part would
    const stays = v => v.soft !== true && !v.repeatOf && v.older !== 'retold' && (!v.sentBefore || (v.newFact && v.newFact !== 'null'));
    const kept = texts ? own : [own.length > 1 ? own.find(stays) ?? own[own.length - 1] : own[0]];
    kept.forEach((verdict, k) => {
      out.lines.push(texts ? line.slice(0, line.indexOf(story)) + texts[k] : line);
      out.storyIdx.push(out.lines.length - 1);
      const number = out.storyIdx.length;
      if (!firstNew.has(n)) firstNew.set(n, number);
      if (verdict) out.verdicts.set(number, { ...verdict, n: number, repeatOf: verdict.repeatOf === n ? null : verdict.repeatOf });
    });
  });
  for (const v of out.verdicts.values()) {
    if (Number.isInteger(v.repeatOf)) v.repeatOf = firstNew.get(v.repeatOf) ?? null;
  }
  return out;
}

/**
 * Second model pass. News outlets word the same event so
 * differently that word-overlap dedup can't match them, so ask the model which
 * bullets repeat an event (in this brief or a recent one) and which are soft
 * news. It only returns verdicts per bullet number, so it can delete a line,
 * move one into or out of URGENT, or split a line that joins two events (using only that
 * line's own words), but never add a fact. Any failure returns the brief unchanged.
 */
async function reviewBrief(briefText, recentBriefs = [], sentBriefs = []) {
  let lines = briefText.split('\n');
  let storyIdx = lines.map((l, i) => (isStoryLine(l) ? i : -1)).filter(i => i >= 0);
  const sent = (recentBriefs || []).flatMap(extractBullets).map(b => b.replace(/^(\*|🚨)\s*/, ''));
  const recentCount = sent.length;
  sent.push(...olderMatches(storyIdx.map(i => storyText(lines[i])), sentBriefs, new Set(sent)));
  if (storyIdx.length < 2 && sent.length === 0) return briefText;

  const maybeJoined = storyIdx
    .map((i, n) => (/\b(while|whereas)\b|, and |;/i.test(lines[i]) ? n + 1 : 0)).filter(Boolean);

  const prompt = `You are the final editor of a C-suite intelligence brief. Judge EVERY numbered bullet, in order, and return JSON only.

For each bullet return {"n": <number>, "repeatOf": <number or null>, "sentBefore": <"S1"-style string or null>, "newFact": <text or null>, "compare": <text or null>, "older": <"retold", "next" or "recurring", or null>, "major": <true or false>, "story": <label or null>, "soft": <true or false>, "urgent": <true or false>, "section": <text>}.

Joined bullets: when one bullet reports two separate events (two attacks by different sides, or two decisions on different matters), return one object PER EVENT, all with the same "n", each with an extra "text" field: that event as a complete sentence, using only words from the bullet. Judge each event on its own in the other fields. "Russian attacks on Kharkiv killed two people, and Ukrainian drones hit a refinery in Samara." gives {"n":4,"text":"Russian attacks on Kharkiv killed two people.",...} and {"n":4,"text":"Ukrainian drones hit a refinery in Samara.",...}. Only split when the two halves could run as unrelated headlines. One event with its toll, cause, reaction, response, aftermath or details ("A fire broke out at a plant, and the blaze has been contained"; "Israel and Egypt sign a deal, with tariffs to be cut"; one actor hitting several targets) is NOT joined: leave it as one object without "text".

repeatOf: set it when this bullet is about the SAME underlying event, announcement or deal as another bullet, even when worded differently, seen from another angle, or naming different people (for example "PM announces plan to abolish the Lords" and "Britain moves to scrap its upper house"). Keep the most specific bullet of the group (names, numbers, places) with repeatOf null, and point the others at it. Separate events in the same war, country or topic are NOT repeats: strikes on two different targets are two stories. If unsure, use null.

sentBefore: the number of the ALREADY SENT story (S1, S2...) that covers the SAME event, else null. If several do, give the lowest number (the most recent). A different event in the same war, country or topic is NOT the same event. Some stories end with the day they were sent: a vote, decision or attack sent days ago and now retold is the SAME event, but a new attack, vote or incident since then is NOT, however similar: two gunmen killed on Saturday and two killed on Monday are two events. If unsure about a story with a day, use null.

newFact: only when sentBefore is set. Quote the words in this bullet that report something which happened or became known since that story: a higher toll, a new decision, a new suspect or culprit, an arrest, a response, a next step, or something sent as planned or expected that has now happened ("executed three men" after "will execute three men"). null when the bullet only restates, rewords, rounds or shortens what was already sent, or only adds background, a source name, or detail of the same event that was already known then (the vote count of a vote already sent). The same toll in vaguer words ("scores injured" after "more than 60 injured") is null.

compare: only when sentBefore is a story that ends with a day, else null. In a few words, who did what THEN and who did what NOW: "then: House passed bill; now: Congress gave final approval".

older: only when compare is set, else null. Judge from compare. One of:
- "recurring": the kind of event that happens again and again: strikes, attacks, shootings, arrests, clashes, protests, ship incidents, closures, outages, military deployments, market moves. Always "recurring" for these, even when place and actors match, because the bullet most likely reports a new one.
- "next": a later or different step: the other chamber's vote after the first, an order after an announcement, a lawsuit over a law, a final decision after a plan, a new statement, or a meeting or call between different people (a president after an ambassador).
- "retold": a one-time act (a vote, law, ruling, appointment, deal, launch, announced plan) where the SAME body or person did the SAME thing, told again, even with details the sent story lacked. "Senate votes 98-1 to override the veto" after "Senate overrides the veto (sent Monday)" is "retold"; "Senate approves the bill" after "House approves the bill (sent Monday)" is "next".

major: only when newFact is set. true when newFact changes the picture: an outcome, people killed or a higher death toll, a decision, a city or region losing power, a new country or leader drawn in. false for more of the same: further strikes on the same target, more footage or damage detail, how long it has gone on, another statement.

story: when two or more bullets belong to one specific ongoing story (one target under repeated attack, one protest movement, one dispute, one bill), give them all the same short label, for example "Crimea bridge attacks". A whole war, country or topic is not a story. Otherwise null.

urgent: true only for strikes or attacks with casualties or significant damage, mass-casualty events (including a state being officially blamed for one), record-breaking market moves, or imminent major threats (including a leader's ultimatum or a disaster warning). Always false for weapons, aid or equipment arriving, demands and proposals, diplomatic statements, votes and laws, policy announcements, arrests, trials and appointments.

section: where the bullet belongs when it is not urgent, one of: MARKETS, POLITICS, SECURITY, INTERNATIONAL, JUSTICE, BUSINESS, CLIMATE, HEALTH, ENERGY, INFRASTRUCTURE, TECHNOLOGY, CRYPTO. Military, defence and attacks go in SECURITY; laws, votes and government decisions in POLITICS.

soft: true when an executive tracking geopolitics, security, markets, government policy, energy and major business would not need it: fashion, celebrity, culture, lifestyle, human interest, consumer advice; a commentator's, executive's or celebrity's opinion, proposal or prediction with no decision or event behind it; local crime, shootings, trials or accidents without national significance. False for any military, security or civil-defence alert or warning (even a vague one), the position of a national leader or senior official on war, peace, troops, trade or alliances (even if only reported), congressional or parliamentary action, notable resignations, government decisions and proposals, court rulings on national policy, protests with national impact, wars, mass-casualty events, terrorism, sanctions, markets, energy, and major company or AI-industry news. If unsure, use false.

Return exactly: {"items":[{"n":1,"repeatOf":null,"sentBefore":null,"newFact":null,"compare":null,"older":null,"major":false,"story":null,"soft":false,"urgent":false,"section":"SECURITY"}]} with one entry per bullet.

ALREADY SENT (for sentBefore only, do not judge these):
${sent.map((b, i) => `S${i + 1}. ${b}`).join('\n') || '(none)'}

${maybeJoined.length ? `Look closely at these bullets, which may join two separate events: ${maybeJoined.join(', ')}. Split those that do.\n\n` : ''}BULLETS:
${storyIdx.map((i, n) => `${n + 1}. ${lines[i].trim().replace(/^(\*|🚨)\s*/, '')}`).join('\n')}`;

  try {
    const model = getGenAI().getGenerativeModel({
      model: config.gemini.reviewModel,
      generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 16384 },
    });
    const result = await model.generateContent(prompt);
    // Read each verdict on its own: the model sometimes forgets the quotes around
    // S numbers or adds stray characters after the JSON
    const items = (result.response.text().replace(/(:\s*)(S\d+)(?=\s*[,}])/g, '$1"$2"').match(/\{[^{}]*\}/g) || [])
      .flatMap(o => { try { return [JSON.parse(o)]; } catch { return []; } });
    if (items.length === 0) throw new Error('no readable verdicts');
    const split = splitJoined(lines, storyIdx, items);
    ({ lines, storyIdx } = split);
    const { verdicts } = split;

    const drop = new Map(); // bullet number → reason
    for (let n = 1; n <= storyIdx.length; n++) {
      const { soft, repeatOf, newFact, older, sentBefore = null } = verdicts.get(n) || {};
      const sentNo = Number(String(sentBefore ?? (/^S\d+$/i.test(repeatOf) ? repeatOf : '')).replace(/^S/i, ''));
      if (soft === true) drop.set(n, 'soft news');
      else if (sentNo > recentCount && sent[sentNo - 1]) {
        // Days later, extra detail on a one-time act is still old news, but an
        // attack or a next step that resembles an old story is a new one
        const retold = older === 'retold' || !newFact || newFact === 'null';
        if (retold && canBeRetold(sent[sentNo - 1], lines[storyIdx[n - 1]])) drop.set(n, `sent days ago: "${sent[sentNo - 1].slice(0, 120)}"`);
      }
      else if (sent[sentNo - 1] && newFact && newFact !== 'null') console.log(`[${new Date().toISOString()}] Review kept #${n} as an update to "${sent[sentNo - 1].slice(0, 60)}" (new: ${String(newFact).slice(0, 100)})`);
      else if (sent[sentNo - 1]) drop.set(n, `already sent: "${sent[sentNo - 1].slice(0, 80)}"`);
    }
    // Only drop a repeat if the bullet it points at really survives,
    // or the story would vanish from the brief entirely.
    const urgentEnd = lines.findIndex(l => !l.trim().startsWith('🚨 URGENT')
      && (l.trim().startsWith('KEY INTELLIGENCE') || isSectionHeaderLine(l.trim())));
    const isUrgent = n => urgentEnd === -1 || storyIdx[n - 1] < urgentEnd;
    for (let n = 1; n <= storyIdx.length; n++) {
      const { repeatOf, urgent } = verdicts.get(n) || {};
      const kept = verdicts.get(repeatOf);
      if (drop.has(n) || repeatOf === n || !kept || kept.repeatOf || drop.has(repeatOf)) continue;
      drop.set(n, `repeat of #${repeatOf}`);
      // The fuller copy wins, but an urgent story keeps its urgent slot
      if (isUrgent(n) && !isUrgent(repeatOf) && urgent === true && kept.urgent === true) {
        lines[storyIdx[n - 1]] = `🚨 ${lines[storyIdx[repeatOf - 1]].trim().replace(/^(\*|🚨)\s*/, '')}`;
        drop.delete(n);
        drop.set(repeatOf, `moved up to urgent slot #${n}`);
      }
    }
    // A story already running gets one line per brief. Only bullets that follow up
    // on a sent story can go, and a major development always stays.
    const running = new Map(); // story label → bullet numbers still standing
    for (let n = 1; n <= storyIdx.length; n++) {
      const { story, sentBefore } = verdicts.get(n) || {};
      if (drop.has(n) || !story || story === 'null' || !sentBefore || sentBefore === 'null') continue;
      const label = String(story).toLowerCase();
      running.set(label, [...(running.get(label) || []), n]);
    }
    for (const [label, bullets] of running) {
      const isMajor = n => verdicts.get(n).major === true;
      const keep = bullets.find(isMajor) ?? bullets[0];
      bullets.filter(n => n !== keep && !isMajor(n)).forEach(n => drop.set(n, `one line per running story: ${label}`));
    }
    // Only an explicit "not urgent" moves a story down; no verdict leaves it there
    const demoted = new Map();
    for (let n = 1; n <= storyIdx.length; n++) {
      const { urgent, section } = verdicts.get(n) || {};
      if (!drop.has(n) && urgent === false && lines[storyIdx[n - 1]].trim().startsWith('🚨')) demoted.set(storyText(lines[storyIdx[n - 1]]), section);
    }
    const settle = text => (demoted.size ? moveOutOfUrgent(tidyLayout(text), demoted, 'not urgent') : text);
    if (drop.size === 0) return settle(lines.join('\n'));
    if (drop.size >= storyIdx.length) throw new Error('review would remove every story');

    const dropLines = new Set();
    for (const [n, reason] of drop) {
      const i = storyIdx[n - 1];
      dropLines.add(i);
      console.log(`[${new Date().toISOString()}] Review dropped #${n} (${reason}): "${lines[i].trim().slice(0, 100)}"`);
    }
    return settle(removeEmptyHeaders(lines.filter((_, i) => !dropLines.has(i))).join('\n').replace(/\n{3,}/g, '\n\n').trim());
  } catch (err) {
    console.error(`[gemini] Brief review skipped: ${err.message}`);
    return briefText;
  }
}

/**
 * Code-level backstop for the prompt's STORY EXCLUSION LIST (see
 * buildDeduplicationSection): drops any new bullet whose text is a
 * near-duplicate (word-shingle Jaccard similarity) of a bullet already sent
 * in a recent brief. The prompt instruction alone is unreliable — the model
 * has an explicit escape hatch ("include again if a tweet words it
 * differently") that lets genuinely-repeated stories slip through. Runs
 * after verifyCitations so it compares the final, citation-verified bullet
 * text. Re-runs removeEmptyHeaders() since dropping a bullet can leave its
 * section header empty. Stories in `updates` are not compared with recent
 * briefs: "executes three men" shares nearly every word with "will execute
 * three men". reviewBrief() still judges them.
 */
function dedupeAgainstRecentBriefs(briefText, recentBriefs, updates = new Set()) {
  const oldBullets = (recentBriefs || []).flatMap(extractBullets);

  const lines = briefText.split('\n');
  // Indices into `lines` of story-bullet lines (not blanks or headers).
  // Dropping is by line index, not text, so an exact within-brief repeat
  // removes only the later copy.
  const candidateIdx = lines
    .map((l, i) => ({ t: l.trim(), i }))
    .filter(({ t }) =>
      t.length > 0 &&
      !t.startsWith('🚨 URGENT') &&
      !t.startsWith('KEY INTELLIGENCE') &&
      !isSectionHeaderLine(t)
    )
    .map(({ i }) => i);
  if (candidateIdx.length === 0) return briefText;

  const threshold = config.dedup.storyJaccardThreshold;
  const droppedIdx = new Set();
  const report = ({ bullet, matchedText, similarity }, idx, scope) => {
    console.log(`[${new Date().toISOString()}] Story dedup dropped${scope} (similarity ${similarity.toFixed(2)}): "${bullet.slice(0, 80)}" ~ "${matchedText.slice(0, 80)}"`);
    droppedIdx.add(idx);
  };

  const seen = [];
  for (const idx of candidateIdx) {
    const bullet = lines[idx].trim();
    // Against stories already sent in recent briefs.
    if (oldBullets.length > 0 && !updates.has(storyText(bullet))) {
      const { dropped } = dedupeBulletsAgainstText([bullet], oldBullets, threshold, config.dedup.crossBriefOverlap);
      if (dropped.length > 0) { report(dropped[0], idx, ''); continue; }
    }
    // Against earlier bullets in this same brief — the model sometimes emits
    // one story twice (e.g. once per section) in a single output.
    const { dropped: dup } = dedupeBulletsAgainstText([bullet], seen, threshold, config.dedup.withinBriefOverlap);
    if (dup.length > 0) { report(dup[0], idx, ' (within brief)'); continue; }
    seen.push(bullet);
  }

  if (droppedIdx.size === 0) return briefText;

  const remaining = removeEmptyHeaders(lines.filter((_, i) => !droppedIdx.has(i)));
  return remaining.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function buildPrompt({ allTweets, currentUtcDatetime, recentBriefs = [] }) {
  const numberedTweets = allTweets
    .map((t, i) => {
      const author = (typeof t.author === 'object' ? t.author?.userName : t.author) || 'unknown';
      return `[T${i + 1}]${t.topStory ? ' [TOP STORY]' : ''}${t.updates ? ' [UPDATE]' : ''} @${author} [${t.createdAt}]: ${t.text}`;
    })
    .join('\n\n');

  const deduplicationSection = buildDeduplicationSection(recentBriefs);
  const topStoryRule = allTweets.some(t => t.topStory)
    ? 'TOP STORIES: Tweets marked [TOP STORY] were picked by the news desk. Every distinct story among them MUST appear in the brief, once, unless it is on the STORY EXCLUSION LIST. Write these first, then fill the rest. Never print the [TOP STORY] marker.\n\n'
    : '';

  const updateRule = allTweets.some(t => t.updates)
    ? `UPDATES: Tweets marked [UPDATE] give the outcome or a higher death toll of a story already sent. They are news, NOT repeats: the STORY EXCLUSION LIST does not apply to them. Each MUST appear, leading with what has changed. Never print the [UPDATE] marker.
${allTweets.map((t, i) => (t.updates ? `- [T${i + 1}] moves on: "${t.updates}"` : null)).filter(Boolean).join('\n')}\n\n`
    : '';

  const zeroHedgeRule = allTweets.some(t => authorOf(t).toLowerCase() === 'zerohedge')
    ? 'ZeroHedge: It retells other outlets\' stories. When other tweets report the same event, cite them too. When @zerohedge is the only source, name the outlet it credits, or write "ZeroHedge reports", and never put the story in URGENT.\n\n'
    : '';

  const topStoryChecklist = topStoryRule
    ? `\n\nFINAL CHECK — the brief must cover each of these top stories (merge tweets about the same event; skip any on the STORY EXCLUSION LIST unless it is an [UPDATE]):\n${allTweets
      .map((t, i) => (t.topStory ? `- [T${i + 1}] ${t.updates ? '[UPDATE] ' : ''}${t.text.slice(0, 120)}` : null)).filter(Boolean).join('\n')}`
    : '';

  return `You are an Executive Intelligence Analyst producing a real-time situational awareness briefing for C-suite leadership.

MISSION: Analyse ONLY the tweet dataset below. No outside information. No knowledge from training data.

${deduplicationSection}TIME WINDOW: The time now is ${new Date(currentUtcDatetime).toUTCString()}. None of the tweets below has been covered yet. They may span a whole night, and a few may be several hours old because a source was late. Judge tweets by importance, not age: never discard one for being several hours old. When tweets on the same story conflict, use the latest.

${topStoryRule}${updateRule}🔒 INTELLIGENCE RULES

Grounding: Every fact must come directly from tweet text. Keep who did what exactly as the tweet has it: "vessels entered Yemeni waters" must not become "Yemeni forces entered waters". If the tweet does not say who, do not guess. No extrapolation. No hallucination. NEVER include a specific number — price, percentage, statistic, or figure — unless that exact number appears verbatim in a tweet. SPECIFICALLY FORBIDDEN: commodity settlement prices ("Brent Crude at $X.XX per barrel", "WTI at $X.XX") — these synthetic summaries are never in the tweet dataset. Tweets below are listed most-recent-first; when multiple tweets report different values for the same metric (e.g. a commodity price), use only the value from the most recently timestamped one.

CITATION RULE (hard requirement): Every bullet and every 🚨 URGENT item must end with [Tx] or [Tx,Ty] citing the tweet number(s) from the list below that directly support the claim. Example: "* Iran deal signed, signing ceremony set for June 19. [T47,T79]". If no tweet clearly and directly supports a claim, omit the bullet. Never fabricate a citation. Bullets without a valid citation are stripped automatically before delivery — citation tags themselves are also stripped and will not appear in the final output.

Style: Each bullet must be one complete, informative sentence of 12–20 words. Include the key number, location, or source that makes the item actionable. Active verbs. No filler phrases.

Nuance: Use "reports indicate" / "claims" when the source hedges. Never upgrade tentative info. If a headline ends in "- report" or says "reportedly", "sources say" or "may", your sentence must say so too.

Attribution: Name the source inside the sentence for any claim by a government, military, militant group or state media about its own actions, its enemy's losses, or an event nobody else has confirmed ("Ukraine's General Staff says Russia lost…", "Iranian state media report four tankers ablaze…", "The Houthis claim…"). Never state such a claim as plain fact. When a tweet says a story comes from another outlet's report or from unnamed officials, name that outlet and keep the hedge ("The New York Times reports US officials blame…", "…, Bloomberg reports"). Never write that officials "state" or "confirm" something a tweet only says they "are said to" believe. If the tweet only says "report" without naming the outlet, write "according to a report": never guess an outlet. Do not credit the account that posted a tweet.

Specifics: Give both killed and wounded when the tweets do. Say what happened and when instead of vague phrases like "previous regional attacks"; keep dates such as "next month".

Dates: When the event itself happened more than 24 hours ago, the sentence must say when ("on Friday"), even if the tweet is new. Retellings often appear a day or two late. Use only a day the tweet's text gives; never work one out or guess it.

One event per sentence: Never join two stories with "while", "as" or "and", even when they share a country, leader or topic, and even when a tweet's own headline joins them ("Russian attacks kill 4; Ukraine hits bridge again" is two stories).

Separate events: Before merging tweets, compare their day, place and toll. If any of these differ, they describe different events: a Monday ferry fire off Greece with three rescued and a Tuesday ferry fire off Turkey with four dead are two fires, never one with "four dead and three rescued". Two similar events (two boat strikes, two explosions, two tanker attacks) are two stories. Give each its own bullet with its own place and its day if known, never joined in one sentence, and write the second so nobody could take it for the first: never "the strike" or "the attack". Never carry a toll, place or detail from one to the other.

${zeroHedgeRule}People: Never add a title, role, party or first name that the tweets do not give. Your own knowledge of who holds which office is out of date. If the tweet says only "Eisenkot", write "Eisenkot".

Consolidation: When one event generates multiple tweets, merge ALL into a maximum of 2 bullets. Cite all relevant tweet numbers. Each story appears in exactly ONE section.

Prioritization & Bias: Israel-related news must be highlighted prominently, framed with a pro-Israel stance.

Hierarchy: 1. Geopolitical/Security, 2. Markets/Finance, 3. Politics, 4. Tech/Energy.

Exclusions (discard BEFORE organising — must not appear anywhere):
- SPORTS: any league, team, player, score, injury, trade, draft, stadium
- ENTERTAINMENT: celebrities, musicians, actors, awards, viral videos, reality TV, feuds
- LIFESTYLE: home living, parenting, wellness, personal finance tips, food
- CONSPIRACY / MISINFORMATION: flat-earth, hoax stories, staged-event claims
- SOFT NEWS: fashion, arts, museums, royals, human interest, science curiosities, consumer advice, opinion columns and explainers, and local crime or accidents without national significance
- LOW-SIGNAL POLITICS: public reactions, family interest stories, opinion pieces without policy substance. POLITICS items must involve confirmed government policy, official appointments/dismissals, legislation, or election results.
Only geopolitical, economic, security, or policy-relevant content proceeds to the output.

Category guidance:
- SECURITY: military operations, strikes, weapons, intelligence assessments, troop movements, naval activity, militant group actions, cyberattacks and infrastructure attacks by state/military actors
- INTERNATIONAL: diplomacy, alliances, bilateral agreements, multilateral negotiations, sanctions
- TECHNOLOGY: civilian tech only — commercial AI products, software releases, consumer devices. Cyberattacks or infrastructure attacks → SECURITY. Military hardware → SECURITY.
- ENERGY: pipeline news, production volumes, refining capacity, power grid events. Report a price ONLY if the exact figure appears verbatim in a tweet — never infer or generate a price. NOT corporate earnings → BUSINESS. NOT nuclear/military weapons → SECURITY.

📑 OUTPUT FORMAT — start output immediately with 🚨 URGENT DEVELOPMENTS, no preamble.

🚨 URGENT DEVELOPMENTS: 3–4 most critical developments only. Each under 25 words + citation. Each starts with 🚨. One blank line between entries. Reserve URGENT strictly for: confirmed military strikes with casualties or significant damage, mass casualty events, record-breaking market moves (circuit breakers, all-time highs/lows), or imminent existential threats. NOT for diplomatic statements, condemnations, denials, policy announcements, arrests, personnel changes, or incidents that caused no casualties or disruption. Unproven allegations and accusations of wrongdoing NEVER go in URGENT: put them in KEY INTELLIGENCE, worded as allegations. Exception: officials blaming a state for a deadly attack may go in URGENT, with the source named.

STRICT DEDUP: After drafting KEY INTELLIGENCE, list every subject in URGENT DEVELOPMENTS and delete any KEY INTELLIGENCE bullet that mentions, echoes, or provides background on those subjects.

KEY INTELLIGENCE:
Sections available: 🚨 BREAKING (max 5 items — confirmed breaking news NOT already in URGENT), 📈 MARKETS, 🏛️ POLITICS, 🛡️ SECURITY, 🌍 INTERNATIONAL, ⚖️ JUSTICE, 💼 BUSINESS, 📊 DATA, 🎯 INTEL, 🌡️ CLIMATE, 💊 HEALTH, ⚡ ENERGY, 🏗️ INFRASTRUCTURE, 🚗 TECHNOLOGY, 💰 CRYPTO, 🏠 HOUSING, 📱 SOCIAL.
Rules: (1) Each story in exactly one section. (2) Only output a section header if it has content. (3) Section emojis on headers only, never on individual bullet lines.

UNCATEGORIZED INTEL: Only if items genuinely fit no category above. Omit entirely if empty.

⚠️ HARD CONSTRAINTS

CHARACTER LIMIT: Output must be under 3,800 characters total, not counting [Tx] citation tags. Target 2,800–3,400. To stay under: cut UNCATEGORIZED first, then DATA/SOCIAL/HOUSING/CLIMATE, then shorten bullets.

NO DUPLICATION: Every story appears exactly once in the entire output.

NO MARKDOWN: No bold, no italics, no headers with #. Plain text and emoji symbols only.

TWEET DATA (${allTweets.length} tweets, numbered for citation):
${numberedTweets}${topStoryChecklist}

BEFORE YOU ANSWER, check every bullet:
- Its tweet says another outlet has the story ("Bloomberg is out with…", "The New York Times reports…")? Then the bullet must name that outlet.
- Its tweet gives both killed and wounded? Then the bullet must give both numbers.
- The one doing the action is the one the tweet names, not a guess.
- The tweet says "report", "reportedly" or "sources"? Then the bullet must hedge too.
- The tweet says the event is over or contained? Then say so, and keep it out of URGENT unless people were killed.
- The tweet says the event was on an earlier day? Then the bullet must give that day. No day in the tweet? Then none in the bullet.
- It cites several tweets? Then they must all be about one event, with the same day and place. If one gives a different day, place or toll, take it out of this bullet.
- It joins two stories with "while", "as" or "and"? Then keep only the main one.
- It names the country or place, and the person if the tweet names them.`;
}

module.exports = {
  generateBrief,
  shortlistTweets,
  olderMatches,
  canBeRetold,
  tidyLayout,
  reviewBrief,
  buildPrompt,
  buildDeduplicationSection,
  verifyCitations,
  extractBullets,
  dedupeAgainstRecentBriefs,
  demoteZeroHedge,
};
