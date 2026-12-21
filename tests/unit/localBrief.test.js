'use strict';

const { verifyStories, formatBrief, shortlist } = require('../../src/localBrief');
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

  test('puts Plainview first', () => {
    const brief = formatBrief([{ section: 'nyc', text: 'B.' }, { section: 'plainview', text: 'A.' }]);
    expect(brief).toBe('🏡 PLAINVIEW\n• A.\n\n🗽 NEW YORK CITY\n• B.');
  });

  test('shortlist keeps every Plainview item and drops minor ones elsewhere', () => {
    const rated = [
      { category: 'plainview', score: 1 }, { category: 'nyc', score: 2 },
      { category: 'sports', score: 1 }, { category: 'drop', score: 5 },
    ];
    expect(shortlist(rated).map(i => i.category)).toEqual(['plainview', 'sports']);
  });

  test('parses NY1, Google News and English-only Notify NYC items', () => {
    const date = 'Mon, 21 Dec 2026 22:00:00 GMT';
    expect(parseNy1({ channel: { item: [{ title: 'T', description: 'D', link: 'u', pubDate: date }] } }, 'NY1')[0].text).toBe('T. D');
    expect(parseGoogleNews(`<rss><item><title>Van stolen - News12 | Long Island</title><pubDate>${date}</pubDate></item></rss>`, 'x')[0].text).toBe('Van stolen');
    const alert = lang => `<item><title>Alert ${lang}</title><author>NYCEM [${lang}]</author></item>`;
    expect(parseNotifyNyc(`<rss>${alert('Urdu')}${alert('English')}</rss>`, 'x').map(i => i.text)).toEqual(['Alert English']);
  });
});
