'use strict';

const { fetchScores } = require('../../src/scores');

const game = (id, date, home, away, completed = true) => ({
  id, date, status: { type: { completed, shortDetail: 'Final' } },
  competitions: [{ competitors: [{ team: { displayName: home }, score: '5', winner: true }, { team: { displayName: away }, score: '3', winner: false }] }],
});

describe('fetchScores', () => {
  const since = '2026-12-20T18:00:00Z';
  const now = new Date('2026-12-21T12:00:00Z');
  beforeEach(() => fetchMock.resetMocks());

  test('returns each NY game once, oldest first, and leaves out the Winnipeg Jets and earlier games', async () => {
    fetchMock.mockResponse(async req => JSON.stringify({ events: !req.url.includes('hockey/nhl') ? [] : [
      game('2', '2026-12-21T00:00Z', 'New York Islanders', 'Boston Bruins'),
      game('1', '2026-12-20T20:00Z', 'New York Rangers', 'Dallas Stars'),
      game('3', '2026-12-20T20:00Z', 'Winnipeg Jets', 'Dallas Stars'),
      game('4', '2026-12-20T17:00Z', 'New Jersey Devils', 'Dallas Stars'),
      game('5', '2026-12-21T00:00Z', 'New Jersey Devils', 'Ottawa Senators', false),
    ] }));
    expect((await fetchScores(since, now)).map(g => g.text)).toEqual([
      'New York Rangers beat Dallas Stars 5-3', 'New York Islanders beat Boston Bruins 5-3',
    ]);
    // Asks for both Eastern days the window covers
    const days = new Set(fetchMock.mock.calls.map(([url]) => String(url.url || url).split('dates=')[1]));
    expect([...days].sort()).toEqual(['20261220', '20261221']);
  });

  test('a league that fails does not lose the others', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResponse(async req => {
      if (req.url.includes('basketball/nba')) throw new TypeError('fetch failed');
      if (req.url.includes('football/nfl')) return JSON.stringify({ events: [game('1', '2026-12-20T18:00Z', 'New York Jets', 'Miami Dolphins')] });
      return { status: 500, body: '' };
    });
    expect((await fetchScores(since, now)).map(g => g.text)).toEqual(['New York Jets beat Miami Dolphins 5-3']);
  });
});
