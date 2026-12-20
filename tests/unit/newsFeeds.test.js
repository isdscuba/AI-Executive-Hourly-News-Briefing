'use strict';

jest.mock('../../src/config', () => ({
  newsFeeds: {
    timeoutMs: 1000,
    maxPerSource: 2,
    retryDelaysMs: [1, 1],
    sources: [
      { type: 'rss', author: 'BBCNews', source: 'https://rss.example/feed' },
      { type: 'bluesky', author: 'Reuters', source: 'reuters.com' },
    ],
  },
}));
const { fetchNewsFeeds, parseRss, parseBluesky, parseTelegram } = require('../../src/newsFeeds');

const rssItem = (title, date, link = `https://x.example/news/${title}`) =>
  `<item><title>${title}</title><link>${link}</link><guid isPermaLink="false">${title}</guid><pubDate>${date}</pubDate></item>`;
const bskyPost = (text, extra = {}) => ({ post: { uri: `at://${text}`, record: { text, createdAt: '2026-12-19T14:00:00Z' } }, ...extra });

describe('parsers', () => {
  it('reads RSS with CDATA, escaped HTML and entities', () => {
    const [item] = parseRss('<rss><item><title><![CDATA[FinancialJuice: Oil &amp; gas up]]></title><description>&lt;p&gt;Brent &amp;pound;5&lt;/p&gt;</description><link>https://a.example/1</link><guid>g1</guid><pubDate>Sat, 19 Dec 2026 14:00:00 GMT</pubDate></item></rss>', 'FJ');
    expect(item).toEqual({ text: 'Oil & gas up. Brent £5', createdAt: 'Sat, 19 Dec 2026 14:00:00 GMT', author: 'FJ', id: 'rss:g1', url: 'https://a.example/1' });
  });

  it('reads Bluesky posts with their link card, skipping reposts and replies', () => {
    const post = bskyPost('Strike hits port');
    post.post.embed = { external: { uri: 'https://r.example/1', title: 'Full headline' } };
    const items = parseBluesky({ feed: [post, bskyPost('repost', { reason: {} }), bskyPost('reply', { reply: {} })] }, 'Reuters');
    expect(items).toEqual([{ text: 'Strike hits port. Full headline', createdAt: '2026-12-19T14:00:00Z', author: 'Reuters', id: 'at://Strike hits port', url: 'https://r.example/1' }]);
  });

  it('reads Telegram channel pages', () => {
    const html = '<div data-post="Osint613/9"><div class="tgme_widget_message_text js">Sirens in <b>Haifa</b></div><time datetime="2026-12-19T14:00:00+00:00"></time></div>';
    expect(parseTelegram(html, 'Osint613')).toEqual([{ text: 'Sirens in Haifa', createdAt: '2026-12-19T14:00:00+00:00', author: 'Osint613', id: 'tg:Osint613/9', url: null }]);
  });
});

describe('fetchNewsFeeds', () => {
  beforeEach(() => fetchMock.resetMocks());

  it('keeps the newest items since the cutoff and skips non-news sections', async () => {
    const rss = [
      rssItem('old', 'Sat, 19 Dec 2026 11:00:00 GMT'),
      rssItem('a', 'Sat, 19 Dec 2026 12:30:00 GMT'),
      rssItem('match', 'Sat, 19 Dec 2026 13:50:00 GMT', 'https://x.example/football/match'),
      rssItem('c', 'Sat, 19 Dec 2026 13:30:00 GMT'),
      rssItem('b', 'Sat, 19 Dec 2026 13:00:00 GMT'),
    ].join('');
    fetchMock.mockResponse(async req => (req.url.includes('rss.example') ? rss : JSON.stringify({ feed: [] })));
    const items = await fetchNewsFeeds('2026-12-19T12:00:00Z');
    expect(items.map(i => i.text)).toEqual(['c', 'b']);
  });

  it('retries only the sources that failed', async () => {
    let rssCalls = 0;
    fetchMock.mockResponse(async req => {
      if (!req.url.includes('rss.example')) return JSON.stringify({ feed: [bskyPost('ok')] });
      if (++rssCalls === 1) throw new TypeError('fetch failed');
      return rssItem('back', 'Sat, 19 Dec 2026 13:00:00 GMT');
    });
    const items = await fetchNewsFeeds('2026-12-19T12:00:00Z');
    expect(items.map(i => i.text)).toEqual(['back', 'ok']);
    expect(fetchMock.mock.calls.length).toBe(3);
  });

  it('still returns the other sources when one fails', async () => {
    fetchMock.mockResponse(async req => (req.url.includes('rss.example') ? { status: 500, body: '' } : JSON.stringify({ feed: [bskyPost('ok')] })));
    const items = await fetchNewsFeeds('2026-12-19T12:00:00Z');
    expect(items.map(i => i.text)).toEqual(['ok']);
  });
});
