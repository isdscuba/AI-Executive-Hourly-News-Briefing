'use strict';

const { GoogleGenerativeAI } = require('@google/generative-ai');
const config = require('./config');
const { dedupeBulletsAgainstText } = require('./dedup');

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
 * Returns the brief with all citation tags removed.
 */
function verifyCitations(briefText, allTweets) {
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

    return verified ? fixCredits(line.replace(CITE_RE, ''), indices.map(i => allTweets[i]).filter(Boolean)) : null;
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
 * @returns {string} Verified brief text
 */
async function generateBrief(strippedBatches, { modelOverride, recentBriefs = [] } = {}) {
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
  if (scored) allTweets = await shortlistTweets(allTweets);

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
  const verified = verifyCitations(rawText, allTweets);
  return tidyLayout(await reviewBrief(dedupeAgainstRecentBriefs(verified, recentBriefs), recentBriefs));
}

/**
 * Given a long list, the writer skips major stories at random. So first score
 * every item 0-5, then pass on only the best, flagging the top ones as
 * must-cover: the 4s and 5s on a normal run, only the 5s when there are too
 * many of those (overnight). Keeps the input order.
 * If scoring fails, the writer gets the full list as before.
 */
const MAX_MUST_COVER = 20; // items, so roughly 10-15 distinct stories

async function shortlistTweets(allTweets) {
  const prompt = `You are the news desk editor for a C-suite intelligence brief. Score EVERY numbered item for importance and return JSON only.

5 = top story the brief must carry: war or major military action, mass-casualty event or major natural disaster, central bank decision or major market shock, sabotage (including of cables, pipelines or power grids) or terrorism, a major government decision affecting other countries or markets, the resignation, dismissal or death of a head of government, minister, top commander or comparably prominent figure.
4 = important geopolitical, security, economic, energy, policy or major business news; any shift in Israeli government or military policy, or in Israel's talks with its neighbours, even if only reported; senior appointments, ambassadors leaving, and changes in who may lead a country; regulatory clearance for major energy, nuclear or AI projects.
3 = relevant but secondary.
1-2 = minor, local, or background and analysis with no new event.
0 = sport (including sporting sanctions and eligibility), celebrity, culture, lifestyle, opinion, advice, promotion.
Use 5 sparingly: about 10 separate stories at most. Judge by importance, not by how recent the item is. Score repeats of a story the same.

Return exactly: {"scores":[[1,3],[2,0]]} as [item number, score], one pair for each of the ${allTweets.length} items, in order.

ITEMS:
${allTweets.map((t, i) => `${i + 1}. ${t.text.slice(0, 280)}`).join('\n')}`;

  try {
    const model = getGenAI().getGenerativeModel({
      model: config.gemini.reviewModel,
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        maxOutputTokens: 16384,
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
    const result = await model.generateContent(prompt);
    // Read the pairs directly: one slip in a long reply would fail JSON.parse
    const pairs = result.response.text().matchAll(/\[\s*(\d+)\s*,\s*([0-5])\s*\]/g);
    const scores = new Map([...pairs].map(([, n, score]) => [Number(n), Number(score)]));
    if (scores.size < allTweets.length * 0.9) throw new Error(`only ${scores.size} of ${allTweets.length} items scored`);

    const scored = allTweets.map((tweet, i) => ({ tweet, i, score: scores.get(i + 1) ?? 3 }));
    const best = scored
      .filter(s => s.score >= 2)
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .slice(0, config.gemini.shortlistSize)
      .sort((a, b) => a.i - b.i);
    if (best.length === 0) throw new Error('no items scored as news');
    const mustCover = best.filter(s => s.score >= 4).length <= MAX_MUST_COVER ? 4 : 5;
    const top = best.filter(s => s.score >= mustCover).length;
    console.log(`[${new Date().toISOString()}] Shortlist: ${allTweets.length} items → ${best.length} (${top} top-story items)`);
    return best.map(s => (s.score >= mustCover ? { ...s.tweet, topStory: true } : s.tweet));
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
 * Second model pass. News outlets word the same event so
 * differently that word-overlap dedup can't match them, so ask the model which
 * bullets repeat an event (in this brief or a recent one) and which are soft
 * news. It only returns verdicts per bullet number, so it can delete a line or
 * move one up to URGENT but never change or add a fact. Any failure returns
 * the brief unchanged.
 */
async function reviewBrief(briefText, recentBriefs = []) {
  const lines = briefText.split('\n');
  const storyIdx = lines.map((l, i) => (isStoryLine(l) ? i : -1)).filter(i => i >= 0);
  const sent = (recentBriefs || []).flatMap(extractBullets).map(b => b.replace(/^(\*|🚨)\s*/, ''));
  if (storyIdx.length < 2 && sent.length === 0) return briefText;

  const prompt = `You are the final editor of a C-suite intelligence brief. Judge EVERY numbered bullet, in order, and return JSON only.

For each bullet return {"n": <number>, "repeatOf": <number or null>, "sentBefore": <"S1"-style string or null>, "newFact": <text or null>, "soft": <true or false>, "urgent": <true or false>}.

repeatOf: set it when this bullet is about the SAME underlying event, announcement or deal as another bullet, even when worded differently, seen from another angle, or naming different people (for example "PM announces plan to abolish the Lords" and "Britain moves to scrap its upper house"). Keep the most specific bullet of the group (names, numbers, places) with repeatOf null, and point the others at it. Separate events in the same war, country or topic are NOT repeats: strikes on two different targets are two stories. If unsure, use null.

sentBefore: the number of the ALREADY SENT story (S1, S2...) that covers the SAME event, else null. A different event in the same war, country or topic is NOT the same event.

newFact: only when sentBefore is set. Quote the words in this bullet that report something which happened or became known since that story: a higher toll, a new decision, a new suspect or culprit, an arrest, a response, a next step. null when the bullet only restates, rewords, rounds or shortens what was already sent, or only adds background or a source name. The same toll in vaguer words ("scores injured" after "more than 60 injured") is null.

urgent: true only for strikes or attacks with casualties or significant damage, mass-casualty events (including a state being officially blamed for one), record-breaking market moves, or imminent major threats.

soft: true when an executive tracking geopolitics, security, markets, government policy, energy and major business would not need it: fashion, celebrity, culture, lifestyle, human interest, consumer advice; a commentator's, executive's or celebrity's opinion, proposal or prediction with no decision or event behind it; local crime, shootings, trials or accidents without national significance. False for any military, security or civil-defence alert or warning (even a vague one), the position of a national leader or senior official on war, peace, troops, trade or alliances (even if only reported), congressional or parliamentary action, notable resignations, government decisions and proposals, court rulings on national policy, protests with national impact, wars, mass-casualty events, terrorism, sanctions, markets, energy, and major company or AI-industry news. If unsure, use false.

Return exactly: {"items":[{"n":1,"repeatOf":null,"sentBefore":null,"newFact":null,"soft":false,"urgent":false}]} with one entry per bullet.

ALREADY SENT (for sentBefore only, do not judge these):
${sent.map((b, i) => `S${i + 1}. ${b}`).join('\n') || '(none)'}

BULLETS:
${storyIdx.map((i, n) => `${n + 1}. ${lines[i].trim().replace(/^(\*|🚨)\s*/, '')}`).join('\n')}`;

  try {
    const model = getGenAI().getGenerativeModel({
      model: config.gemini.reviewModel,
      generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 8192 },
    });
    const result = await model.generateContent(prompt);
    // Read each verdict on its own: the model sometimes forgets the quotes around
    // S numbers or adds stray characters after the JSON
    const items = (result.response.text().replace(/(:\s*)(S\d+)(?=\s*[,}])/g, '$1"$2"').match(/\{[^{}]*\}/g) || [])
      .flatMap(o => { try { return [JSON.parse(o)]; } catch { return []; } });
    if (items.length === 0) throw new Error('no readable verdicts');
    const verdicts = new Map(items.map(item => [item.n, item]));

    const drop = new Map(); // bullet number → reason
    for (let n = 1; n <= storyIdx.length; n++) {
      const { soft, repeatOf, newFact, sentBefore = null } = verdicts.get(n) || {};
      const sentNo = Number(String(sentBefore ?? (/^S\d+$/i.test(repeatOf) ? repeatOf : '')).replace(/^S/i, ''));
      if (soft === true) drop.set(n, 'soft news');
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
    if (drop.size === 0) return briefText;
    if (drop.size >= storyIdx.length) throw new Error('review would remove every story');

    const dropLines = new Set();
    for (const [n, reason] of drop) {
      const i = storyIdx[n - 1];
      dropLines.add(i);
      console.log(`[${new Date().toISOString()}] Review dropped #${n} (${reason}): "${lines[i].trim().slice(0, 100)}"`);
    }
    return removeEmptyHeaders(lines.filter((_, i) => !dropLines.has(i))).join('\n').replace(/\n{3,}/g, '\n\n').trim();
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
 * section header empty.
 */
function dedupeAgainstRecentBriefs(briefText, recentBriefs) {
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
    if (oldBullets.length > 0) {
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
      return `[T${i + 1}]${t.topStory ? ' [TOP STORY]' : ''} @${author} [${t.createdAt}]: ${t.text}`;
    })
    .join('\n\n');

  const deduplicationSection = buildDeduplicationSection(recentBriefs);
  const topStoryRule = allTweets.some(t => t.topStory)
    ? 'TOP STORIES: Tweets marked [TOP STORY] were picked by the news desk. Every distinct story among them MUST appear in the brief, once, unless it is on the STORY EXCLUSION LIST. Write these first, then fill the rest. Never print the [TOP STORY] marker.\n\n'
    : '';

  const topStoryChecklist = topStoryRule
    ? `\n\nFINAL CHECK — the brief must cover each of these top stories (merge tweets about the same event; skip any on the STORY EXCLUSION LIST):\n${allTweets
      .map((t, i) => (t.topStory ? `- [T${i + 1}] ${t.text.slice(0, 120)}` : null)).filter(Boolean).join('\n')}`
    : '';

  return `You are an Executive Intelligence Analyst producing a real-time situational awareness briefing for C-suite leadership.

MISSION: Analyse ONLY the tweet dataset below. No outside information. No knowledge from training data.

${deduplicationSection}TIME WINDOW: The time now is ${currentUtcDatetime} (UTC). None of the tweets below has been covered yet. They may span a whole night, and a few may be several hours old because a source was late. Judge tweets by importance, not age: never discard one for being several hours old. When tweets on the same story conflict, use the latest.

${topStoryRule}🔒 INTELLIGENCE RULES

Grounding: Every fact must come directly from tweet text. Keep who did what exactly as the tweet has it: "vessels entered Yemeni waters" must not become "Yemeni forces entered waters". If the tweet does not say who, do not guess. No extrapolation. No hallucination. NEVER include a specific number — price, percentage, statistic, or figure — unless that exact number appears verbatim in a tweet. SPECIFICALLY FORBIDDEN: commodity settlement prices ("Brent Crude at $X.XX per barrel", "WTI at $X.XX") — these synthetic summaries are never in the tweet dataset. Tweets below are listed most-recent-first; when multiple tweets report different values for the same metric (e.g. a commodity price), use only the value from the most recently timestamped one.

CITATION RULE (hard requirement): Every bullet and every 🚨 URGENT item must end with [Tx] or [Tx,Ty] citing the tweet number(s) from the list below that directly support the claim. Example: "* Iran deal signed, signing ceremony set for June 19. [T47,T79]". If no tweet clearly and directly supports a claim, omit the bullet. Never fabricate a citation. Bullets without a valid citation are stripped automatically before delivery — citation tags themselves are also stripped and will not appear in the final output.

Style: Each bullet must be one complete, informative sentence of 12–20 words. Include the key number, location, or source that makes the item actionable. Active verbs. No filler phrases.

Nuance: Use "reports indicate" / "claims" when the source hedges. Never upgrade tentative info. If a headline ends in "- report" or says "reportedly", "sources say" or "may", your sentence must say so too.

Attribution: Name the source inside the sentence for any claim by a government, military, militant group or state media about its own actions, its enemy's losses, or an event nobody else has confirmed ("Ukraine's General Staff says Russia lost…", "Iranian state media report four tankers ablaze…", "The Houthis claim…"). Never state such a claim as plain fact. When a tweet says a story comes from another outlet's report or from unnamed officials, name that outlet and keep the hedge ("The New York Times reports US officials blame…", "…, Bloomberg reports"). Never write that officials "state" or "confirm" something a tweet only says they "are said to" believe. If the tweet only says "report" without naming the outlet, write "according to a report": never guess an outlet. Do not credit the account that posted a tweet.

Specifics: Give both killed and wounded when the tweets do. Say what happened and when instead of vague phrases like "previous regional attacks"; keep dates such as "next month".

People: Never add a title, role, party or first name that the tweets do not give. Your own knowledge of who holds which office is out of date. If the tweet says only "Eisenkot", write "Eisenkot".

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
- It names the country or place, and the person if the tweet names them.`;
}

module.exports = {
  generateBrief,
  shortlistTweets,
  tidyLayout,
  reviewBrief,
  buildPrompt,
  buildDeduplicationSection,
  verifyCitations,
  extractBullets,
  dedupeAgainstRecentBriefs,
};
