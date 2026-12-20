'use strict';

const mockGenerateContent = jest.fn();
const mockGetGenerativeModel = jest.fn(() => ({ generateContent: mockGenerateContent }));

jest.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn(() => ({ getGenerativeModel: mockGetGenerativeModel })),
}));

jest.mock('../../src/config', () => ({
  schedule: { timezone: 'America/New_York' },
  gemini: { apiKey: 'test-gemini-key', model: 'gemini-2.5-flash-lite' },
  dedup: { shingleSize: 3, jaccardThreshold: 0.85, storyJaccardThreshold: 0.5, withinBriefOverlap: 0.6, crossBriefOverlap: 0.8 },
}));

const { generateBrief, buildPrompt, buildDeduplicationSection, verifyCitations, extractBullets, dedupeAgainstRecentBriefs } = require('../../src/gemini');

const BATCHES = {
  tweets1: [{ text: 'Tweet A', createdAt: 'Thu Apr 02 18:00:00 +0000 2026', author: 'userA' }],
  tweets2: [{ text: 'Tweet B', createdAt: 'Thu Apr 02 18:05:00 +0000 2026', author: 'userB' }],
  tweets3: [], tweets4: [],
  tweets5: [{ text: 'Tweet C', createdAt: 'Thu Apr 02 18:10:00 +0000 2026', author: 'userC' }],
};

const PREV_BRIEF = '🚨 URGENT DEVELOPMENTS\n🚨 Iran strikes UAE. [T1]\n\nKEY INTELLIGENCE:\n📈 MARKETS\n* S&P down 1% on open. [T2]';

describe('generateBrief — model configuration', () => {
  beforeEach(() => {
    mockGenerateContent.mockResolvedValue({ response: { text: () => 'Generated' } });
  });

  it('uses gemini-2.5-flash-lite', async () => {
    await generateBrief(BATCHES);
    expect(mockGetGenerativeModel.mock.calls[0][0].model).toBe('gemini-2.5-flash-lite');
  });

  it('sets thinkingBudget to 0', async () => {
    await generateBrief(BATCHES);
    expect(mockGetGenerativeModel.mock.calls[0][0].generationConfig.thinkingConfig.thinkingBudget).toBe(0);
  });

  it('sets responseModalities to ["text"]', async () => {
    await generateBrief(BATCHES);
    expect(mockGetGenerativeModel.mock.calls[0][0].generationConfig.responseModalities).toEqual(['text']);
  });

  it('caps maxOutputTokens to guard against repetition-loop runaways', async () => {
    await generateBrief(BATCHES);
    expect(mockGetGenerativeModel.mock.calls[0][0].generationConfig.maxOutputTokens).toBe(1536);
  });
});

describe('generateBrief — prompt construction', () => {
  beforeEach(() => {
    mockGenerateContent.mockResolvedValue({ response: { text: () => 'Generated' } });
  });

  it('includes the story exclusion section when recentBriefs has entries', async () => {
    await generateBrief(BATCHES, { recentBriefs: [PREV_BRIEF] });
    const [prompt] = mockGenerateContent.mock.calls[0];
    expect(prompt).toContain('STORY EXCLUSION LIST');
    expect(prompt).toContain('Iran strikes UAE');
    expect(prompt).toContain('S&P down 1% on open');
  });

  it('omits the story exclusion section on first run (no recentBriefs)', async () => {
    await generateBrief(BATCHES);
    const [prompt] = mockGenerateContent.mock.calls[0];
    expect(prompt).not.toContain('STORY EXCLUSION LIST');
  });

  it('includes current UTC datetime', async () => {
    await generateBrief(BATCHES);
    const [prompt] = mockGenerateContent.mock.calls[0];
    expect(prompt).toMatch(/\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT/);
  });
});

describe('generateBrief — response handling', () => {
  it('returns extracted text string', async () => {
    mockGenerateContent.mockResolvedValue({ response: { text: () => 'The brief' } });
    expect(await generateBrief(BATCHES)).toBe('KEY INTELLIGENCE:\n\n* The brief');
  });

  it('throws when Gemini API fails', async () => {
    mockGenerateContent.mockRejectedValue(new Error('Quota exceeded'));
    await expect(generateBrief(BATCHES)).rejects.toThrow('Quota exceeded');
  });
});

describe('buildDeduplicationSection', () => {
  it('returns empty string for empty array', () => {
    expect(buildDeduplicationSection([])).toBe('');
  });

  it('returns empty string for null/undefined', () => {
    expect(buildDeduplicationSection(null)).toBe('');
    expect(buildDeduplicationSection(undefined)).toBe('');
  });

  it('returns empty string when briefs contain only headers (no bullets)', () => {
    expect(buildDeduplicationSection(['🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n📈 MARKETS'])).toBe('');
  });

  it('flattens a single brief into a per-story bullet list, referencing count as "last 1 brief"', () => {
    const section = buildDeduplicationSection([PREV_BRIEF]);
    expect(section).toContain('STORY EXCLUSION LIST');
    expect(section).toContain('last 1 brief');
    expect(section).not.toContain('last 1 briefs');
    expect(section).toContain('- 🚨 Iran strikes UAE. [T1]');
    expect(section).toContain('- * S&P down 1% on open. [T2]');
  });

  it('strips section headers but keeps story bullets across multiple briefs', () => {
    const briefs = [
      '🚨 URGENT DEVELOPMENTS\n🚨 Story one. [T1]\n\nKEY INTELLIGENCE:\n📈 MARKETS\n* Story two. [T2]',
      '🚨 URGENT DEVELOPMENTS\n🚨 Story three. [T3]',
    ];
    const section = buildDeduplicationSection(briefs);
    expect(section).toContain('last 2 briefs');
    expect(section).toContain('- 🚨 Story one. [T1]');
    expect(section).toContain('- * Story two. [T2]');
    expect(section).toContain('- 🚨 Story three. [T3]');
    expect(section).not.toContain('URGENT DEVELOPMENTS\n');
    expect(section).not.toContain('- 🚨 URGENT DEVELOPMENTS');
    expect(section).not.toContain('- KEY INTELLIGENCE');
  });
});

describe('buildPrompt', () => {
  const base = { allTweets: [], currentUtcDatetime: '2026-03-31T18:00:00.000Z' };

  it('includes story exclusion block when recentBriefs has entries', () => {
    const prompt = buildPrompt({ ...base, recentBriefs: [PREV_BRIEF] });
    expect(prompt).toContain('STORY EXCLUSION LIST');
    expect(prompt).toContain('Iran strikes UAE');
  });

  it('omits story exclusion block when recentBriefs is empty', () => {
    const prompt = buildPrompt({ ...base, recentBriefs: [] });
    expect(prompt).not.toContain('STORY EXCLUSION LIST');
  });

  it('omits story exclusion block when recentBriefs is omitted entirely', () => {
    const prompt = buildPrompt(base);
    expect(prompt).not.toContain('STORY EXCLUSION LIST');
  });

  it('injects current UTC datetime', () => {
    const prompt = buildPrompt({ ...base, recentBriefs: [] });
    expect(prompt).toContain('Tue, 31 Mar 2026 18:00:00 GMT');
  });

  it('contains hard character limit constraint', () => {
    const prompt = buildPrompt({ ...base, recentBriefs: [] });
    expect(prompt).toContain('3,800 characters');
  });

  it('numbers tweets in the order given (caller is responsible for sorting)', () => {
    const allTweets = [
      { text: 'Older tweet', createdAt: '2026-03-31T16:00:00.000Z', author: 'a' },
      { text: 'Newer tweet', createdAt: '2026-03-31T17:00:00.000Z', author: 'b' },
    ];
    const prompt = buildPrompt({ ...base, allTweets });
    const olderIdx = prompt.indexOf('[T1]');
    const newerIdx = prompt.indexOf('[T2]');
    expect(prompt.slice(olderIdx, olderIdx + 60)).toContain('Older tweet');
    expect(prompt.slice(newerIdx, newerIdx + 60)).toContain('Newer tweet');
  });
});

describe('generateBrief — recency sort (issue 4)', () => {
  it('sorts tweets most-recent-first before numbering, so [T1] is the newest tweet', async () => {
    mockGenerateContent.mockResolvedValue({ response: { text: () => 'Generated' } });
    const batches = {
      tweets1: [{ text: 'Oldest tweet here', createdAt: '2026-03-31T15:00:00.000Z', author: 'a' }],
      tweets2: [{ text: 'Newest tweet here', createdAt: '2026-03-31T17:00:00.000Z', author: 'b' }],
      tweets3: [{ text: 'Middle tweet here', createdAt: '2026-03-31T16:00:00.000Z', author: 'c' }],
      tweets4: [], tweets5: [],
    };
    await generateBrief(batches);
    const [prompt] = mockGenerateContent.mock.calls[0];
    const t1Idx = prompt.indexOf('[T1]');
    const t2Idx = prompt.indexOf('[T2]');
    const t3Idx = prompt.indexOf('[T3]');
    expect(prompt.slice(t1Idx, t1Idx + 60)).toContain('Newest tweet here');
    expect(prompt.slice(t2Idx, t2Idx + 60)).toContain('Middle tweet here');
    expect(prompt.slice(t3Idx, t3Idx + 60)).toContain('Oldest tweet here');
  });
});

describe('verifyCitations', () => {
  it('verifies un-starred lines under KEY INTELLIGENCE and drops echoed exclusion-list lines', () => {
    const brief = '🚨 URGENT DEVELOPMENTS:\n\nKEY INTELLIGENCE:\n\n🛡️ SECURITY:\n\nThe IDF is on high alert across all sectors today. [STORY EXCLUSION LIST]\n\nSomething happened here today. [T1]';
    const tweets = [{ text: 'Something happened here today confirmed by officials' }];
    const result = verifyCitations(brief, tweets);
    expect(result).not.toContain('IDF');
    expect(result).not.toContain('STORY EXCLUSION LIST');
    expect(result).toContain('Something happened here today.');
  });

  it('normalizes an emoji-prefixed bullet to "*" and still verifies its citation', () => {
    const brief = '🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n📈 MARKETS\n📈 Brent crude prices surged sharply overnight. [T1]';
    const tweets = [{ text: 'Brent crude prices surged sharply overnight amid supply fears' }];
    const result = verifyCitations(brief, tweets);
    expect(result).toContain('* Brent crude prices surged sharply overnight.');
    expect(result).not.toContain('📈 Brent crude');
    expect(result).not.toContain('[T1]');
    expect(result).toContain('📈 MARKETS');
  });

  it('drops a bullet with a malformed citation bracket entirely, even if the referenced tweets exist', () => {
    const tweets = Array.from({ length: 61 }, (_, i) => ({ text: `filler tweet number ${i}` }));
    tweets[23] = { text: 'Oil tankers seized near the strait by naval forces' };
    tweets[59] = { text: 'Oil tankers seized near the strait confirmed by officials' };
    const brief = '🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n📈 MARKETS\n* Oil tankers seized near strait. [T60 - duplicate context with T24 context, but specific locations mentioned]';
    const result = verifyCitations(brief, tweets);
    expect(result).not.toContain('Oil tankers seized near strait');
    expect(result).not.toContain('T60');
    expect(result).not.toContain('T24');
  });

  it('drops a section header immediately followed by another header, keeps one with content', () => {
    const brief = '🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n🚨 BREAKING\n📈 MARKETS\n* Something happened here today. [T1]';
    const tweets = [{ text: 'Something happened here today confirmed by officials' }];
    const result = verifyCitations(brief, tweets);
    expect(result).not.toContain('BREAKING');
    expect(result).toContain('📈 MARKETS');
    expect(result).toContain('Something happened here today.');
  });

  it('drops a header that becomes empty only after its sole bullet fails citation verification', () => {
    const brief = '🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n🛡️ SECURITY\n* Uncited claim about something happening.\n📈 MARKETS\n* Verified market fact happened today. [T1]';
    const tweets = [{ text: 'Verified market fact happened today confirmed by officials' }];
    const result = verifyCitations(brief, tweets);
    expect(result).not.toContain('SECURITY');
    expect(result).not.toContain('Uncited claim');
    expect(result).toContain('📈 MARKETS');
    expect(result).toContain('Verified market fact happened today.');
  });

  it('keeps a header that has surviving content', () => {
    const brief = '🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n📈 MARKETS\n* Verified market fact happened today. [T1]';
    const tweets = [{ text: 'Verified market fact happened today confirmed by officials' }];
    const result = verifyCitations(brief, tweets);
    expect(result).toContain('📈 MARKETS');
    expect(result).toContain('Verified market fact happened today.');
  });
});

describe('extractBullets', () => {
  it('excludes header lines (with or without a trailing colon) but keeps urgent and key bullets', () => {
    const brief = '🚨 URGENT DEVELOPMENTS\n🚨 Story one. [T1]\n\nKEY INTELLIGENCE:\n📈 MARKETS:\n* Story two. [T2]';
    expect(extractBullets(brief)).toEqual(['🚨 Story one. [T1]', '* Story two. [T2]']);
  });
});

describe('dedupeAgainstRecentBriefs (issue 3)', () => {
  it('drops a new bullet that paraphrases a story from a recent brief', () => {
    const recentBriefs = ['🚨 URGENT DEVELOPMENTS\n🚨 Houthi forces seized the strategic port city of Mocha in Yemen. [T1]'];
    const newBrief = '🚨 URGENT DEVELOPMENTS\n🚨 Houthi forces have seized the strategic port city of Mocha in Yemen.\n\nKEY INTELLIGENCE:\n📈 MARKETS\n* Brent crude rose above one hundred seven dollars a barrel.';
    const result = dedupeAgainstRecentBriefs(newBrief, recentBriefs);
    expect(result).not.toContain('Houthi');
    expect(result).toContain('Brent crude rose above one hundred seven dollars a barrel.');
  });

  it('keeps everything when there are no recent briefs', () => {
    const newBrief = '🚨 URGENT DEVELOPMENTS\n🚨 A brand new story just broke.';
    expect(dedupeAgainstRecentBriefs(newBrief, [])).toBe(newBrief);
  });

  it('removes a header left empty by a dropped bullet', () => {
    const recentBriefs = ['🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n🛡️ SECURITY\n* Houthi forces seized the strategic port city of Mocha in Yemen.'];
    const newBrief = '🚨 URGENT DEVELOPMENTS\n\nKEY INTELLIGENCE:\n🛡️ SECURITY\n* Houthi forces have seized the strategic port city of Mocha in Yemen.\n📈 MARKETS\n* Brent crude rose above one hundred seven dollars a barrel.';
    const result = dedupeAgainstRecentBriefs(newBrief, recentBriefs);
    expect(result).not.toContain('SECURITY');
    expect(result).toContain('📈 MARKETS');
  });
});

describe('dedupeAgainstRecentBriefs — within-brief duplicates', () => {
  it('drops the second copy of a story repeated inside one brief, even with no history', () => {
    const brief = '🚨 URGENT DEVELOPMENTS:\n\nHouthi rebels struck a government military camp in southern Yemen today.\n\nKEY INTELLIGENCE:\n\n🛡️ SECURITY:\n\nHouthi rebels struck a government military camp in southern Yemen today.\n\nRussia launched drones at Kyiv overnight.';
    const out = dedupeAgainstRecentBriefs(brief, []);
    expect(out.match(/Houthi rebels struck/g)).toHaveLength(1);
    expect(out).toContain('Russia launched drones');
  });
});

describe('reworded duplicates and empty URGENT header (2026-10-20 review)', () => {
  test('within-brief: drops a reworded copy of the same story', () => {
    const brief = [
      '🚨 URGENT DEVELOPMENTS:',
      '🚨 Revolut outage disrupts payments and transfers for users globally across 38 countries.',
      '',
      'KEY INTELLIGENCE:',
      '',
      '🚨 BREAKING:',
      '* Revolut experienced a global outage affecting payments and transfers in 38 countries.',
      '* A suspect arrested in France for arson at Limoges City Hall is linked to far-left movements.',
      '',
      '⚖️ JUSTICE:',
      '* A suspect was arrested in France over the arson of Limoges City Hall, linked to far-left movements.',
    ].join('\n');
    const out = dedupeAgainstRecentBriefs(brief, []);
    expect(out.match(/Revolut/g)).toHaveLength(1);
    expect(out.match(/Limoges/g)).toHaveLength(1);
    expect(out).not.toContain('JUSTICE');
  });

  test('within-brief: keeps same-template bullets with different numbers', () => {
    const brief = [
      'KEY INTELLIGENCE:',
      '⚡ ENERGY:',
      '* US API crude stock changes reported a decrease of 4.93 million barrels.',
      '* US API distillate stock changes reported a decrease of 2.6 million barrels.',
      '* US API gasoline stock changes reported a decrease of 2.577 million barrels.',
    ].join('\n');
    expect(dedupeAgainstRecentBriefs(brief, [])).toBe(brief);
  });

  test('cross-brief: drops a reworded repeat but keeps a genuine escalation', () => {
    const prior = ['* The UK will fly defensive missions to protect Saudi Arabia from Houthi attacks.',
      '* Two oil tankers struck mines south of the Strait of Hormuz, halting operations.'];
    const brief = [
      'KEY INTELLIGENCE:',
      '🛡️ SECURITY:',
      '* UK Typhoon jets will provide defensive missions to protect Saudi Arabia from Houthi attacks.',
      '* IRGC Navy reports a supertanker carrying 2 million barrels exploded after hitting a sea mine.',
    ].join('\n');
    const out = dedupeAgainstRecentBriefs(brief, prior);
    expect(out).not.toContain('Typhoon');
    expect(out).toContain('supertanker');
  });

  test('verifyCitations: drops an URGENT header with no urgent items under it', () => {
    const raw = ['🚨 URGENT DEVELOPMENTS:', '', 'KEY INTELLIGENCE:', '', '📈 MARKETS:',
      '* Brent crude rose past one hundred dollars today in Asian trading. [T1]'].join('\n');
    const tweets = [{ text: 'Brent crude rose past one hundred dollars today in Asian trading', createdAt: new Date().toISOString(), author: 'x' }];
    const out = verifyCitations(raw, tweets);
    expect(out).not.toContain('URGENT');
    expect(out).toContain('KEY INTELLIGENCE');
    expect(out).toContain('Brent');
  });

  test('verifyCitations: keeps URGENT header when it has items', () => {
    const raw = ['🚨 URGENT DEVELOPMENTS:', '🚨 Strike killed twenty people at a market in the northern region. [T1]'].join('\n');
    const tweets = [{ text: 'Strike killed twenty people at a market in the northern region', createdAt: new Date().toISOString(), author: 'x' }];
    expect(verifyCitations(raw, tweets)).toContain('🚨 URGENT DEVELOPMENTS:');
  });
});

test('verifyCitations: removes a credit to an outlet the source does not name', () => {
  const at = new Date().toISOString();
  const tweets = [
    { text: 'Israeli intel fed US assessment of dirty bomb threat - report', createdAt: at, author: 'JPost' },
    { text: 'Russian spies behind blasts at Serbian plant, sources tell NYT', createdAt: at, author: 'KyivIndependent' },
  ];
  const out = verifyCitations(['KEY INTELLIGENCE:',
    '* The New York Times reports that Israeli intel fed a US assessment of a dirty bomb. [T1]',
    '* Israeli intel fed a US dirty bomb assessment, the New York Times reports. [T1]',
    '* Israeli intel fed a US dirty bomb assessment, according to the Wall Street Journal. [T1]',
    '* The New York Times reports Russian spies caused the Serbian plant blasts. [T2]'].join('\n'), tweets);
  expect(out).toContain('* A report says that Israeli intel');
  expect(out).toContain('assessment, a report says.');
  expect(out).toContain('assessment, according to a report.');
  expect(out).toContain('* The New York Times reports Russian spies');
});

test('verifyCitations: restores headings that lost their emoji', () => {
  const raw = '🚨 URGENT DEVELOPMENTS:\n\nKEY INTELLIGENCE:\n\nSECURITY:\n* Strike killed twenty people at a northern market. [T1]\n\n**TECH:**\n* Strike killed twenty people near a northern school. [T1]';
  const tweets = [{ text: 'Strike killed twenty people at a northern market near a school', createdAt: new Date().toISOString(), author: 'x' }];
  const out = verifyCitations(raw, tweets);
  expect(out).toContain('🛡️ SECURITY\n* Strike');
  expect(out).toContain('🚗 TECHNOLOGY\n* Strike');
});

describe('reviewBrief', () => {
  const { reviewBrief, buildPrompt, generateBrief } = require('../../src/gemini');
  const BRIEF = [
    '🚨 URGENT DEVELOPMENTS:', '', '🚨 Ships hit by drones off Romania.', '',
    '🏛️ POLITICS:', '* PM Burnham plans to abolish the House of Lords.', '* Britain moves to scrap its upper house.', '',
    '🚗 TECHNOLOGY:', '* Fashion brands urged to disclose AI models.',
  ].join('\n');
  const reply = items => mockGenerateContent.mockResolvedValueOnce({ response: { text: () => JSON.stringify({ items }) } });
  const ok = n => ({ n, repeatOf: null, soft: false });

  beforeEach(() => {
    mockGenerateContent.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('drops repeats and soft news, and any header left empty', async () => {
    reply([ok(1), ok(2), { n: 3, repeatOf: 2, soft: false }, { n: 4, repeatOf: null, soft: true }]);
    const out = await reviewBrief(BRIEF);
    expect(out).toContain('Burnham');
    expect(out).not.toContain('upper house');
    expect(out).not.toContain('TECHNOLOGY');
    expect(out).toContain('🚨 Ships hit by drones off Romania.');
  });

  it('never removes a story whose kept copy would not survive', async () => {
    reply([ok(1), { n: 2, repeatOf: 3, soft: false }, { n: 3, repeatOf: 2, soft: false }, { n: 4, repeatOf: 99, soft: false }]);
    expect(await reviewBrief(BRIEF)).toBe(BRIEF);
  });

  it('returns the brief unchanged if the review fails or would remove everything', async () => {
    mockGenerateContent.mockRejectedValueOnce(new Error('503'));
    expect(await reviewBrief(BRIEF)).toBe(BRIEF);
    mockGenerateContent.mockResolvedValueOnce({ response: { text: () => 'not json' } });
    expect(await reviewBrief(BRIEF)).toBe(BRIEF);
    reply([1, 2, 3, 4].map(n => ({ n, repeatOf: null, soft: true })));
    expect(await reviewBrief(BRIEF)).toBe(BRIEF);
  });

  it('drops a story already sent in a recent brief unless it has a new fact', async () => {
    const sent = ['KEY INTELLIGENCE:\n* Drones struck three ships near Romania.'];
    reply([{ ...ok(1), sentBefore: 'S1', newFact: null }, ok(2), ok(3), ok(4)]);
    expect(await reviewBrief(BRIEF, sent)).not.toContain('Ships hit');
    expect(mockGenerateContent.mock.calls[0][0]).toContain('S1. Drones struck three ships near Romania.');
    reply([{ ...ok(1), sentBefore: 1, newFact: 'a fourth ship sank' }, ok(2), ok(3), ok(4)]);
    expect(await reviewBrief(BRIEF, sent)).toBe(BRIEF);
    mockGenerateContent.mockResolvedValueOnce({ response: { text: () => '{"items":[{"n":1,"repeatOf":S1,"newFact":null},{"n":2},{"n":3},{"n":4}]}]}' } });
    expect(await reviewBrief(BRIEF, sent)).not.toContain('Ships hit'); // unquoted S1
    reply([{ ...ok(1), sentBefore: 9, newFact: null }, ok(2), ok(3), ok(4)]); // no such story
    expect(await reviewBrief(BRIEF, sent)).toBe(BRIEF);
  });

  it('keeps an urgent story in the urgent slot, using the fuller copy', async () => {
    const brief = '🚨 URGENT DEVELOPMENTS:\n\n🚨 Blast in Serbia.\n\n🛡️ SECURITY\n* Blast at Serbian TNT plant killed 14.\n* Other story.';
    reply([{ ...ok(1), repeatOf: 2, urgent: true }, { ...ok(2), urgent: true }, ok(3)]);
    expect(await reviewBrief(brief)).toBe('🚨 URGENT DEVELOPMENTS:\n\n🚨 Blast at Serbian TNT plant killed 14.\n\n🛡️ SECURITY\n* Other story.');
    reply([{ ...ok(1), repeatOf: 2, urgent: false }, ok(2), ok(3)]); // not really urgent: stays in its section
    expect(await reviewBrief(brief)).toContain('SECURITY\n* Blast at Serbian');
  });

  it('does not tell the model to discard older (overnight) items', () => {
    const prompt = buildPrompt({ allTweets: [], currentUtcDatetime: 'now' });
    expect(prompt).not.toMatch(/past 2 hours/i);
    expect(prompt).toContain('never discard one for being several hours old');
  });

  it('tells the main prompt to skip soft news', () => {
    expect(buildPrompt({ allTweets: [], currentUtcDatetime: 'now' })).toContain('- SOFT NEWS:');
  });
});

describe('shortlistTweets (busy runs)', () => {
  const config = require('../../src/config');
  const { shortlistTweets, buildPrompt, generateBrief } = require('../../src/gemini');
  const tweets = ['quake', 'cup final', 'rate hike', 'local fair'].map(text => ({ text, author: 'a', createdAt: '2026-12-19T06:00:00Z' }));
  const reply = text => mockGenerateContent.mockResolvedValueOnce({ response: { text: () => text } });
  const saved = { ...config.gemini };

  beforeEach(() => {
    mockGenerateContent.mockReset();
    Object.assign(config.gemini, { shortlistAbove: 3, shortlistSize: 2, reviewModel: 'gemini-2.5-flash' });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { Object.assign(config.gemini, saved); jest.restoreAllMocks(); });

  it('keeps the highest-scored items in order, flags top stories, and tolerates broken JSON', async () => {
    reply('{"scores":[[1,5],[2,0] [3,4],[4,2]');
    const out = await shortlistTweets(tweets);
    expect(out.map(t => t.text)).toEqual(['quake', 'rate hike']);
    expect(out.map(t => !!t.topStory)).toEqual([true, true]); // 4s count too when there are few of them
  });

  it('falls back to every item when scoring fails or is incomplete', async () => {
    mockGenerateContent.mockRejectedValueOnce(new Error('503'));
    expect(await shortlistTweets(tweets)).toBe(tweets);
    reply('{"scores":[[1,5]]}');
    expect(await shortlistTweets(tweets)).toBe(tweets);
  });

  it('only mentions top stories in the prompt when there are some', () => {
    expect(buildPrompt({ allTweets: tweets, currentUtcDatetime: 'now' })).not.toContain('TOP STOR');
    const prompt = buildPrompt({ allTweets: [{ ...tweets[0], topStory: true }], currentUtcDatetime: 'now' });
    expect(prompt).toContain('[T1] [TOP STORY] @a');
    expect(prompt).toContain('- [T1] quake');
  });

  it('never makes more than three model calls, and skips scoring on normal runs', async () => {
    const empty = { tweets2: [], tweets3: [], tweets4: [], tweets5: [] };
    mockGenerateContent.mockImplementation(async p => ({ response: { text: () => (p.includes('news desk editor')
      ? '[[1,5],[2,5],[3,5],[4,5]]'
      : 'KEY INTELLIGENCE:\n🛡️ SECURITY\n* Quake rate hike. [T1]\n* Local fair news. [T2]') } }));
    await generateBrief({ tweets1: [...tweets], ...empty });
    expect(mockGenerateContent.mock.calls.length).toBeLessThanOrEqual(3);
    mockGenerateContent.mockClear();
    await generateBrief({ tweets1: tweets.slice(0, 2), ...empty });
    expect(mockGenerateContent.mock.calls.some(([p]) => p.includes('news desk editor'))).toBe(false);
  });

  it('throws on a blocked reply, so the run is retried instead of marking the news as seen', async () => {
    mockGenerateContent.mockResolvedValueOnce({ response: { text: () => '', candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] } });
    await expect(generateBrief({ tweets1: [], tweets2: [], tweets3: [], tweets4: [], tweets5: [] })).rejects.toThrow('PROHIBITED_CONTENT');
  });
});

describe('tidyLayout', () => {
  const { tidyLayout } = require('../../src/gemini');

  it('adds missing bullets and headings, and merges repeated sections', () => {
    const messy = '🚨 URGENT DEVELOPMENTS:\nShips hit by drones.\n\n🚨 URGENT DEVELOPMENTS:\n* Tankers ablaze.\n\n🌍 INTERNATIONAL:\nTax bill passes.\n\n🛡️ SECURITY\n*   Letter bomb seized.\n\n🌍 INTERNATIONAL\nProbe requested.';
    expect(tidyLayout(messy)).toBe('🚨 URGENT DEVELOPMENTS:\n\n🚨 Ships hit by drones.\n\n🚨 Tankers ablaze.\n\nKEY INTELLIGENCE:\n\n🌍 INTERNATIONAL\n* Tax bill passes.\n* Probe requested.\n\n🛡️ SECURITY\n* Letter bomb seized.');
  });

  it('leaves a tidy brief unchanged and drops empty headings', () => {
    const tidy = 'KEY INTELLIGENCE:\n\n🚨 BREAKING\n* Story one.';
    expect(tidyLayout(tidy)).toBe(tidy);
    expect(tidyLayout(`${tidy}\n\nKEY INTELLIGENCE:\n`)).toBe(tidy);
    expect(tidyLayout('🚨 URGENT DEVELOPMENTS:\n\nKEY INTELLIGENCE:')).toBe('');
  });
});

describe('follow-ups, ZeroHedge, separate events and running stories (2026-12-20)', () => {
  const config = require('../../src/config');
  const { shortlistTweets, demoteZeroHedge, reviewBrief } = require('../../src/gemini');
  const saved = { ...config.gemini };
  const reply = text => mockGenerateContent.mockResolvedValueOnce({ response: { text: () => text } });
  const sent = ['KEY INTELLIGENCE:\n* Jordan will execute three men over a church attack.\n* Five killed in Bangladesh clashes.'];
  const item = (text, author = 'Reuters', createdAt = '2026-12-20T03:10:00Z') => ({ text, author, createdAt });

  beforeEach(() => {
    mockGenerateContent.mockReset();
    Object.assign(config.gemini, { shortlistAbove: 3, shortlistSize: 2, reviewModel: 'gemini-2.5-flash' });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { Object.assign(config.gemini, saved); jest.restoreAllMocks(); });

  const items = ['Jordan executes three men over church attack', 'Seven killed in Bangladesh', 'rate hike', 'boat strike kills four'].map(t => item(t));
  const scores = '"scores":[[1,1],[2,3],[3,5],[4,5]]';

  it('makes an outcome or a higher toll must-cover, whatever its score', async () => {
    reply(`{"updates":[{"item":1,"sent":"S1","kind":"outcome","was":"will execute","now":"executes"},{"item":2,"sent":"S2","kind":"toll","was":5,"now":7}],${scores}}`);
    const out = await shortlistTweets(items, sent);
    expect(out.map(t => t.text)).toEqual([items[0].text, items[1].text]);
    expect(out[0]).toMatchObject({ topStory: true, updates: 'Jordan will execute three men over a church attack.' });
    const prompt = buildPrompt({ allTweets: out, currentUtcDatetime: 'now', recentBriefs: sent });
    expect(prompt).toContain('[T1] [TOP STORY] [UPDATE] @Reuters');
    expect(prompt).toContain('- [T1] moves on: "Jordan will execute');
  });

  it('ignores updates with no higher toll or no matching sent story', async () => {
    reply(`{"updates":[{"item":2,"sent":"S2","kind":"toll","was":5,"now":5},{"item":4,"sent":"S2","kind":"toll","was":0,"now":4},{"item":1,"sent":"S9","kind":"outcome"}],${scores}}`);
    const out = await shortlistTweets(items, sent);
    expect(out.map(t => t.text)).toEqual(['rate hike', 'boat strike kills four']);
    expect(out.some(t => t.updates)).toBe(false);
  });

  it('does not let the word-overlap check drop an update', () => {
    const brief = 'KEY INTELLIGENCE:\n\n* Jordan has executed three men over a church attack.';
    const old = ['* Jordan to execute three men over a church attack.'];
    expect(dedupeAgainstRecentBriefs(brief, old)).not.toContain('Jordan');
    expect(dedupeAgainstRecentBriefs(brief, old, new Set(['Jordan has executed three men over a church attack.']))).toContain('Jordan');
  });

  it('credits ZeroHedge-only stories, unless the outlet it retells is named', () => {
    const zh = [item('Japan megaquake warning after Hokkaido earthquake', 'zerohedge'), item('Marines to Guantanamo, Wall Street Journal reported', 'zerohedge'), item('Japan megaquake warning', 'Reuters')];
    const marks = { zeroHedgeOnly: new Set(), updates: new Set() };
    const out = verifyCitations('KEY INTELLIGENCE:\n* Japan issued a megaquake warning. [T1]\n* Marines go to Guantanamo, the Wall Street Journal reports. [T2]\n* Japan megaquake warning issued. [T1,T3]', zh, marks);
    expect(out).toContain('* Japan issued a megaquake warning, ZeroHedge reports.');
    expect(out).toContain('* Marines go to Guantanamo, the Wall Street Journal reports.');
    expect(out).toContain('* Japan megaquake warning issued.');
    expect([...marks.zeroHedgeOnly]).toHaveLength(2);
  });

  it('moves ZeroHedge-only stories out of Urgent', () => {
    const only = new Set(['Quake warning, ZeroHedge reports.']);
    expect(demoteZeroHedge('🚨 URGENT DEVELOPMENTS:\n\n🚨 Quake warning, ZeroHedge reports.\n\n🚨 Strike kills 7.\n\nKEY INTELLIGENCE:\n\n🌍 INTERNATIONAL\n* Other.', only))
      .toBe('🚨 URGENT DEVELOPMENTS:\n\n🚨 Strike kills 7.\n\nKEY INTELLIGENCE:\n\n🌍 INTERNATIONAL\n* Quake warning, ZeroHedge reports.\n* Other.');
    expect(demoteZeroHedge('🚨 URGENT DEVELOPMENTS:\n\n🚨 Quake warning, ZeroHedge reports.', only))
      .toBe('KEY INTELLIGENCE:\n\n🌍 INTERNATIONAL\n* Quake warning, ZeroHedge reports.');
  });

  it('removes a day the source does not give', () => {
    const src = [item('Bangladesh security forces clashed with supporters', 'AP', '2026-12-20T04:39:00Z'), item('Boat strike on Friday evening off South America', 'WSJ', '2026-12-20T04:39:00Z')];
    const out = verifyCitations('KEY INTELLIGENCE:\n* Bangladesh security forces clashed with supporters on Friday. [T1]\n* Bangladesh supporters clashed on Saturday. [T1]\n* Boat strike off South America on Friday. [T2]', src);
    expect(out).toContain('clashed with supporters.');
    expect(out).toContain('clashed on Saturday.');
    expect(out).toContain('South America on Friday.');
  });

  it('gives a running story one line, but keeps major developments and new events', async () => {
    const brief = 'KEY INTELLIGENCE:\n* Bridge hit again.\n* Crimea loses power.\n* More bridge damage seen.\n* Separate new event.';
    const v = (n, major, sentBefore = 'S1') => ({ n, repeatOf: null, sentBefore, newFact: sentBefore && 'x', major, story: 'Bridge attacks', soft: false });
    reply(JSON.stringify({ items: [v(1, false), v(2, true), v(3, false), v(4, false, null)] }));
    const out = await reviewBrief(brief, ['* Bridge attacked.']);
    expect(out).toContain('Crimea loses power');
    expect(out).toContain('Separate new event');
    expect(out).not.toMatch(/Bridge hit again|More bridge damage/);
    reply(JSON.stringify({ items: [v(1, false), v(2, false), v(3, false), v(4, false, null)] }));
    expect(await reviewBrief(brief, ['* Bridge attacked.'])).toContain('Bridge hit again');
  });
});

describe('repeats from earlier days and joined stories (2026-12-20)', () => {
  const { reviewBrief, olderMatches, canBeRetold } = require('../../src/gemini');
  const reply = items => mockGenerateContent.mockResolvedValueOnce({ response: { text: () => JSON.stringify({ items }) } });
  const ok = (n, extra) => ({ n, repeatOf: null, sentBefore: null, newFact: null, soft: false, ...extra });
  const VETO = "The US Senate voted to override President Trump's veto of the Epstein Files Transparency Act II, making it law.";
  const days = [{ sentAt: '2026-12-17T20:00:00Z', text: `KEY INTELLIGENCE:\n\n🏛️ POLITICS\n* ${VETO}\n* Chile suspends a copper mine.` }];

  beforeEach(() => {
    mockGenerateContent.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('finds related stories from earlier days, with the day sent', () => {
    const story = "Lawmakers voted 98-1 to override Trump's veto of the Epstein Files Transparency Act II.";
    expect(olderMatches([story], days)).toEqual([`${VETO} (sent Thursday, Dec 17)`]);
    expect(olderMatches([story], days, new Set([VETO]))).toEqual([]); // already in the recent list
    expect(olderMatches(['Quake hits Japan.'], days)).toEqual([]);
  });

  it('drops a one-time act retold days later, whatever detail it adds', async () => {
    const brief = "KEY INTELLIGENCE:\n\n🏛️ POLITICS\n* Lawmakers voted 98-1 to override Trump's veto of the Epstein Files Transparency Act II.\n* Other news.";
    reply([ok(1, { sentBefore: 'S1', newFact: '98-1', older: 'retold' }), ok(2)]);
    expect(await reviewBrief(brief, [], days)).not.toContain('veto');
    reply([ok(1, { sentBefore: 'S1', newFact: 'lawsuit', older: 'next' }), ok(2)]);
    expect(await reviewBrief(brief, [], days)).toContain('veto');
  });

  it('keeps a new attack the model matches to one from days ago', async () => {
    const old = [{ sentAt: '2026-12-17T20:00:00Z', text: '* Israeli troops killed two gunmen who crossed into southern Gaza.' }];
    const brief = 'KEY INTELLIGENCE:\n* Israeli troops killed two gunmen near the ceasefire line in southern Gaza.\n* Other news.';
    reply([ok(1, { sentBefore: 'S1', older: 'retold' }), ok(2)]);
    expect(await reviewBrief(brief, [], old)).toBe(brief);
  });

  it('never calls a new attack, a later step or a different count a retelling', () => {
    expect(canBeRetold('Russia kills one in attacks on Zaporizhzhia.', 'Russian attacks on Zaporizhzhia killed four.')).toBe(false);
    expect(canBeRetold('The House passed the College Sports Act.', 'Congress approved a college sports overhaul.')).toBe(false);
    expect(canBeRetold('The House approved the extension.', 'The Senate approved the extension.')).toBe(false);
    expect(canBeRetold('Eisenkot will approve an inquiry.', "Eisenkot's government approved an inquiry.")).toBe(false);
    expect(canBeRetold('Putin agreed on two ceasefires.', 'Russia agreed on three ceasefires.')).toBe(false);
    expect(canBeRetold('The EU approved its sanctions package.', 'The EU adopted its sanctions package.')).toBe(false);
    expect(canBeRetold(VETO, "Lawmakers voted 98-1 in the Senate to override Trump's veto.")).toBe(true);
    expect(canBeRetold('Burnham announced a plan to replace the House of Lords.', 'Burnham announces plans to abolish the House of Lords.')).toBe(true);
  });

  const JOINED = '🚨 URGENT DEVELOPMENTS:\n\n🚨 Russian attacks on Zaporizhzhia killed four people, and fresh Ukrainian strikes halted trains on the Crimean Bridge.\n\nKEY INTELLIGENCE:\n\n🛡️ SECURITY\n* Other news.';
  const ZAP = 'Russian attacks on Zaporizhzhia killed four people.';
  const BRIDGE = 'Fresh Ukrainian strikes halted trains on the Crimean Bridge.';

  it('splits a joined story and checks each half for repeats', async () => {
    reply([ok(1, { text: ZAP }), ok(1, { text: BRIDGE }), ok(2)]);
    expect(await reviewBrief(JOINED)).toContain(`🚨 ${ZAP}\n🚨 ${BRIDGE}`);
    reply([ok(1, { text: ZAP }), ok(1, { text: BRIDGE, sentBefore: 'S1' }), ok(2)]);
    const out = await reviewBrief(JOINED, ['* Ukraine struck the Crimean Bridge.']);
    expect(out).toContain(`🚨 ${ZAP}`);
    expect(out).not.toContain('Crimean');
    expect(out).toContain('Other news');
  });

  it('cuts the original words, whatever text the model returns', async () => {
    const whole = JOINED.split('\n')[2].slice(3);
    reply([ok(1, { text: whole }), ok(1, { text: 'Fresh Ukrainian strikes killed nine.' }), ok(2)]);
    expect(await reviewBrief(JOINED)).toContain(`🚨 ${ZAP}\n🚨 ${BRIDGE}`);
    reply([ok(1, { text: ZAP }), ok(1, { text: 'NATO jets struck the bridge.' }), ok(2)]);
    expect(await reviewBrief(JOINED)).toBe(JOINED);
  });

  it('leaves one event whole', async () => {
    const fire = 'KEY INTELLIGENCE:\n* A fire broke out at a Safran plant in France, and the blaze has been contained.\n* Other news.';
    reply([ok(1, { text: 'A fire broke out at a Safran plant in France.' }), ok(1, { text: 'The blaze has been contained.' }), ok(2)]);
    expect(await reviewBrief(fire)).toBe(fire);
  });
});

describe('urgent items the review marks as not urgent', () => {
  const { reviewBrief } = require('../../src/gemini');
  const BRIEF = '🚨 URGENT DEVELOPMENTS:\n\n🚨 Strike kills 7.\n\n🚨 New air defense system arrives.\n\n🚨 Minister demands reforms.\n\nKEY INTELLIGENCE:\n\n🛡️ SECURITY\n* Other news.';
  const review = async (...verdicts) => {
    const items = verdicts.map((v, i) => ({ n: i + 1, repeatOf: null, sentBefore: null, soft: false, ...v }));
    mockGenerateContent.mockResolvedValueOnce({ response: { text: () => JSON.stringify({ items }) } });
    return reviewBrief(BRIEF, ['* Something sent earlier.']);
  };

  beforeEach(() => {
    mockGenerateContent.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('moves them to their normal section, adding it if needed', async () => {
    expect(await review({ urgent: true }, { urgent: false, section: 'SECURITY' }, { urgent: false, section: 'POLITICS' }, { urgent: false }))
      .toBe('🚨 URGENT DEVELOPMENTS:\n\n🚨 Strike kills 7.\n\nKEY INTELLIGENCE:\n\n🛡️ SECURITY\n* New air defense system arrives.\n* Other news.\n\n🏛️ POLITICS\n* Minister demands reforms.');
  });

  it('drops the Urgent heading when nothing urgent is left, and falls back to INTERNATIONAL', async () => {
    const out = await review({ urgent: false, section: 'URGENT' }, { urgent: false, section: 'SECURITY' }, { urgent: false, section: 'made up' }, { urgent: false });
    expect(out).not.toContain('🚨');
    expect(out).toContain('🌍 INTERNATIONAL\n* Strike kills 7.\n* Minister demands reforms.');
  });

  it('leaves items in Urgent when the review gives no verdict on urgency', async () => {
    expect(await review({}, {}, {}, {})).toBe(BRIEF);
  });
});
