'use strict';

const { applyPlainviewRule, coverPlainview, verifyStories, formatBrief, shortlist } = require('../../src/localBrief');
const { parseScoreboard } = require('../../src/scores');
const { parseNy1, parseGoogleNews, parseNotifyNyc } = require('../../src/newsFeeds');

describe('local brief', () => {
  const items = [{ text: 'Fire destroys a cement plant in Old Bethpage, 2 firefighters hurt' }];

  test('keeps a supported story and drops invented numbers and school stories', () => {
    const stories = [
      { section: 'longisland', text: 'Fire destroys an Old Bethpage cement plant, hurting 2 firefighters.', items: [1] },
      { section: 'longisland', text: 'Old Bethpage cement plant fire hurts 7 firefighters.', items: [1] },
      { section: 'longisland', text: 'Old Bethpage students see cement plant fire.', items: [1] },
      { section: 'nyc', text: 'Fire destroys cement plant.', items: [9] },
    ];
    expect(verifyStories(stories, items)).toEqual([stories[0]]);
  });

  test('adds a Plainview headline the model left out, but only once', () => {
    const item = text => ({ category: 'plainview', text });
    const pool = [item('Plainview library opens new wing. It cost millions.'), item('Plainview library opens new wing')];
    expect(coverPlainview([], pool).map(s => s.text)).toEqual(['Plainview library opens new wing.']);
    expect(coverPlainview([], pool, ['Plainview library opens new wing.'])).toEqual([]);
  });

  test('the Plainview section takes only stories naming Plainview, NY or Old Bethpage', () => {
    const category = (text, given) => applyPlainviewRule({ text, category: given, score: 1 }).category;
    expect(category('Plainview library opens new wing', 'drop')).toBe('plainview');
    expect(category('Plainview, Texas elects a mayor', 'drop')).toBe('drop');
    expect(category('Old Bethpage plant burns', 'plainview')).toBe('plainview');
    expect(category('Syosset store robbed', 'plainview')).toBe('longisland');
    expect(category('Subway fare rises', 'nyc')).toBe('nyc');
  });

  test('puts Plainview first', () => {
    const brief = formatBrief([{ section: 'nyc', text: 'B.' }, { section: 'plainview', text: 'A.' }]);
    expect(brief).toBe('🏡 PLAINVIEW\n• A.\n\n🗽 NEW YORK CITY\n• B.');
  });

  test('shortlist keeps every Plainview item and drops minor ones elsewhere', () => {
    const rated = [
      { category: 'plainview', score: 1 }, { category: 'nyc', score: 2 },
      { category: 'nyc', score: 3 }, { category: 'drop', score: 5 },
    ];
    expect(shortlist(rated).map(i => i.category)).toEqual(['plainview', 'nyc']);
  });

  test('trims news, not Plainview or scores, when the brief is too long', () => {
    const long = section => Array.from({ length: 10 }, () => ({ section, text: 'x'.repeat(250) }));
    const brief = formatBrief([...long('nyc'), ...long('longisland'), { section: 'plainview', text: 'A.' }, { section: 'sports', text: 'Score.' }]);
    expect(brief.length).toBeLessThanOrEqual(3800);
    expect(brief).toContain('• A.');
    expect(brief.endsWith('• Score.')).toBe(true);
  });

  test('reports only finished NY games, with the winner first', () => {
    const game = (id, home, homeScore, away, awayScore, completed, shortDetail = 'Final') => ({
      id, date: '2026-12-20T18:00Z', status: { type: { completed, shortDetail } },
      competitions: [{ competitors: [[home, homeScore], [away, awayScore]].map(([name, score], i) => ({
        team: { displayName: name }, score, winner: Number(score) > Number(i ? homeScore : awayScore),
      })) }],
    });
    expect(parseScoreboard({ events: [
      game('1', 'New York Rangers', '3', 'New York Islanders', '4', true, 'Final/OT'),
      game('2', 'New York Knicks', '0', 'Cleveland Cavaliers', '0', false),
      game('3', 'Winnipeg Jets', '3', 'Dallas Stars', '5', true),
    ] }).map(g => g.text)).toEqual(['New York Islanders beat New York Rangers 4-3 in overtime']);
  });

  test('parses NY1, Google News and English-only Notify NYC items', () => {
    const date = 'Mon, 21 Dec 2026 22:00:00 GMT';
    expect(parseNy1({ channel: { item: [{ title: 'T', description: 'D', link: 'u', pubDate: date }] } }, 'NY1')[0].text).toBe('T. D');
    expect(parseGoogleNews(`<rss><item><title>Van stolen - News12 | Long Island</title><pubDate>${date}</pubDate></item></rss>`, 'x')[0].text).toBe('Van stolen');
    const alert = lang => `<item><title>Alert ${lang}</title><author>NYCEM [${lang}]</author></item>`;
    expect(parseNotifyNyc(`<rss>${alert('Urdu')}${alert('English')}</rss>`, 'x').map(i => i.text)).toEqual(['Alert English']);
  });
});
