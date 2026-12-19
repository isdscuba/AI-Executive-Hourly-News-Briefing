'use strict';

const { fetchAllTweets, getFetchErrors, getFailedBatchCount, formatSinceTimestamp, buildQuery } = require('../../src/twitter');
const config = require('../../src/config');

// Mock config to control batch accounts and keys
jest.mock('../../src/config', () => ({
  twitter: {
    apiKey: 'test-api-key',
    apiBase: 'https://api.twitterapis.com/twitter/tweet/advanced_search',
    batches: [
      ['acc1a', 'acc1b'],
      ['acc2a', 'acc2b'],
      ['acc3a'],
      ['acc4a', 'acc4b', 'acc4c'],
      ['acc5a'],
    ],
    timeoutMs: 300_000,
  },
}));

describe('formatSinceTimestamp', () => {
  it('formats a Date as whole Unix epoch seconds', () => {
    expect(formatSinceTimestamp(new Date('2026-03-31T18:00:00.999Z'))).toBe('1774980000');
  });
});

describe('buildQuery', () => {
  it('builds a query with OR-joined from: clauses', () => {
    const q = buildQuery(['acc1', 'acc2', 'acc3'], '1774980000');
    expect(q).toBe('(from:acc1 OR from:acc2 OR from:acc3) lang:en since_time:1774980000');
  });

  it('includes lang:en', () => {
    const q = buildQuery(['acc1'], '1774980000');
    expect(q).toContain('lang:en');
  });

  it('includes the since timestamp', () => {
    const since = '1774980000';
    const q = buildQuery(['acc1'], since);
    expect(q).toContain(`since_time:${since}`);
  });

  it('wraps the from clause in parentheses', () => {
    const q = buildQuery(['acc1', 'acc2'], '1774980000');
    expect(q).toMatch(/^\(from:/);
  });
});

describe('fetchAllTweets', () => {
  beforeEach(() => {
    fetchMock.resetMocks();
    config.twitter.retryDelaysMs = [0]; // no retries/backoff unless a test opts in
  });
  afterEach(() => { delete config.twitter.retryDelaysMs; });

  it('retries a transient 503 and succeeds', async () => {
    config.twitter.retryDelaysMs = [0, 0];
    fetchMock.mockResponses(
      [JSON.stringify({ error: 'unavailable' }), { status: 503 }],
      [JSON.stringify({ tweets: [{ id: '9' }] }), { status: 200 }],
    );
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    const result = await fetchAllTweets();
    const all = [result.tweets1, result.tweets2, result.tweets3, result.tweets4, result.tweets5].flat();
    expect(all).toContainEqual({ id: '9' });
  });

  it('returns the tweets1..tweets5 shape', async () => {
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    const result = await fetchAllTweets();
    expect(result).toHaveProperty('tweets1');
    expect(result).toHaveProperty('tweets2');
    expect(result).toHaveProperty('tweets3');
    expect(result).toHaveProperty('tweets4');
    expect(result).toHaveProperty('tweets5');
  });

  it('sends the API key as a bearer token', async () => {
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    await fetchAllTweets();
    const calls = fetchMock.mock.calls;
    expect(calls.length).toBe(5);
    calls.forEach(([, options]) => {
      expect(options.headers['Authorization']).toBe('Bearer test-api-key');
    });
  });

  it('sends Accept-Encoding: gzip header', async () => {
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    await fetchAllTweets();
    fetchMock.mock.calls.forEach(([, options]) => {
      expect(options.headers['Accept-Encoding']).toBe('gzip');
    });
  });

  it('calls the correct TwitterAPIs endpoint', async () => {
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    await fetchAllTweets();
    fetchMock.mock.calls.forEach(([url]) => {
      expect(url).toContain('api.twitterapis.com/twitter/tweet/advanced_search');
    });
  });

  it('fires all 5 requests (parallelism check)', async () => {
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    await fetchAllTweets();
    expect(fetchMock.mock.calls.length).toBe(5);
  });

  it('returns tweets array from a successful response', async () => {
    const mockTweets = [{ id: '1', text: 'hello', created_at: 'Thu Jan 01 00:00:00 +0000 2026', author: { username: 'user1' } }];
    fetchMock.mockResponse(JSON.stringify({ tweets: mockTweets }));
    const result = await fetchAllTweets();
    expect(result.tweets1).toEqual(mockTweets);
  });

  it('returns [] for a batch when the API returns non-2xx', async () => {
    // First batch fails with 429, rest succeed
    fetchMock.mockResponses(
      [JSON.stringify({ error: 'rate limited' }), { status: 429 }],
      [JSON.stringify({ tweets: [{ id: '2' }] }), { status: 200 }],
      [JSON.stringify({ tweets: [] }), { status: 200 }],
      [JSON.stringify({ tweets: [] }), { status: 200 }],
      [JSON.stringify({ tweets: [] }), { status: 200 }],
    );
    const result = await fetchAllTweets();
    expect(result.tweets1).toEqual([]);
    expect(result.tweets2).toEqual([{ id: '2' }]);
  });

  it('returns [] for a batch when the response has no tweets field', async () => {
    fetchMock.mockResponse(JSON.stringify({ status: 'ok' })); // no tweets field
    const result = await fetchAllTweets();
    expect(result.tweets1).toEqual([]);
  });

  it('returns [] for a batch when a network error occurs', async () => {
    fetchMock.mockRejectOnce(new Error('Network failure'));
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    const result = await fetchAllTweets();
    expect(result.tweets1).toEqual([]);
  });

  it('returns all [] when all 5 batches fail', async () => {
    fetchMock.mockReject(new Error('All networks down'));
    const result = await fetchAllTweets();
    expect(result.tweets1).toEqual([]);
    expect(result.tweets2).toEqual([]);
    expect(result.tweets3).toEqual([]);
    expect(result.tweets4).toEqual([]);
    expect(result.tweets5).toEqual([]);
  });

  it('includes product=Latest in the request URL', async () => {
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    await fetchAllTweets();
    fetchMock.mock.calls.forEach(([url]) => {
      expect(url).toContain('product=Latest');
    });
  });

  it('includes lang:en in the query param', async () => {
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    await fetchAllTweets();
    fetchMock.mock.calls.forEach(([url]) => {
      expect(decodeURIComponent(url)).toContain('lang:en');
    });
  });

  describe('pagination', () => {
    const page = (id, extra = {}) => JSON.stringify({ tweets: [{ id }], ...extra });
    // Only batch 1 (acc1a) has tweets, so pages can be keyed off the cursor.
    const serve = pages => fetchMock.mockResponse(async req => {
      const { searchParams } = new URL(req.url);
      if (!searchParams.get('query').includes('from:acc1a')) return JSON.stringify({ tweets: [] });
      return pages(searchParams.get('cursor'));
    });

    it('follows next_cursor until has_more is false', async () => {
      serve(c => (c ? page('2', { next_cursor: 'zz', has_more: false }) : page('1', { next_cursor: 'c2', has_more: true })));
      const { tweets1 } = await fetchAllTweets();
      expect(tweets1.map(t => t.id)).toEqual(['1', '2']);
      expect(fetchMock.mock.calls).toHaveLength(6);
    });

    it('stops on an empty page even if it carries a cursor', async () => {
      serve(c => (c ? JSON.stringify({ tweets: [], next_cursor: 'more' }) : page('1', { next_cursor: 'c2' })));
      expect((await fetchAllTweets()).tweets1).toHaveLength(1);
      expect(fetchMock.mock.calls).toHaveLength(6);
    });

    it('stops at maxPages', async () => {
      config.twitter.maxPages = 3;
      serve(() => page('x', { next_cursor: 'again', has_more: true }));
      const { tweets1 } = await fetchAllTweets();
      delete config.twitter.maxPages;
      expect(tweets1).toHaveLength(3);
    });

    it('keeps earlier pages when a later page fails', async () => {
      serve(c => (c ? { status: 503, body: '{}' } : page('1', { next_cursor: 'c2', has_more: true })));
      expect((await fetchAllTweets()).tweets1.map(t => t.id)).toEqual(['1']);
      expect(getFetchErrors()).toEqual(['HTTP 503']);
    });
  });

  it('names an exhausted balance in the recorded errors', async () => {
    fetchMock.mockResponse('{}', { status: 402 });
    await fetchAllTweets();
    expect(getFetchErrors()[0]).toBe('HTTP 402 out of credits');
  });

  it('counts only batches that failed after retries', async () => {
    config.twitter.retryDelaysMs = [0, 0];
    fetchMock.mockResponse(async req => {
      const q = new URL(req.url).searchParams.get('query');
      return q.includes('from:acc1a') ? { status: 503, body: '{}' } : JSON.stringify({ tweets: [] });
    });
    await fetchAllTweets();
    expect(getFailedBatchCount()).toBe(1);
    fetchMock.mockResponse(JSON.stringify({ tweets: [] }));
    await fetchAllTweets();
    expect(getFailedBatchCount()).toBe(0);
  });
});
