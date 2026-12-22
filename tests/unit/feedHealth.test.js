'use strict';

jest.mock('../../src/telegram', () => ({ sendTelegram: jest.fn() }));
const fs = require('fs');
const path = require('path');
const { sendTelegram } = require('../../src/telegram');
const { checkFeedHealth } = require('../../src/feedHealth');

const FILE = path.join(process.env.EXEC_NEWS_DATA_DIR, 'feed-health.json');
const HOUR = 3_600_000;
const START = Date.parse('2026-12-20T12:00:00Z');
// run('ax..') is four feeds, of which the second failed
const run = (pattern, hours = 0, brief = 'INTEL BRIEF') => checkFeedHealth(brief, [...pattern].map((c, i) => ({
  src: { type: 'rss', author: `Feed${i}`, source: `https://f${i}.example` }, error: c === 'x' ? 'HTTP 500' : undefined,
})), START + hours * HOUR);
const sent = () => sendTelegram.mock.calls.map(([text]) => text);

describe('checkFeedHealth', () => {
  beforeEach(() => {
    fs.rmSync(FILE, { force: true });
    sendTelegram.mockReset().mockResolvedValue({});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  test('alerts once when more than half fail, and again after a recovery', async () => {
    await run('xx..');
    expect(sent()).toEqual([]);
    await run('xxx.', 2);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('INTEL BRIEF: 3 of 4 news feeds failed');
    expect(sent()[0]).toContain('Feed0, Feed1, Feed2');
    await run('xxx.', 4);
    expect(sent()).toHaveLength(1);
    await run('....', 6);
    await run('xxx.', 8);
    expect(sent()).toHaveLength(2);
  });

  test('each brief has its own alert', async () => {
    await run('xxx.');
    await run('xxx.', 0, 'NY / LONG ISLAND BRIEF');
    expect(sent()).toHaveLength(2);
  });

  test('alerts once when a single feed fails for more than 24 hours', async () => {
    for (const hours of [0, 12, 24]) await run('x...', hours);
    expect(sent()).toEqual([]);
    await run('x...', 25);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('Feed0 (https://f0.example): 25 hours, last error HTTP 500');
    await run('x...', 48);
    expect(sent()).toHaveLength(1);
  });

  test('one success restarts the 24 hours', async () => {
    for (const hours of [0, 10, 20]) await run('x...', hours);
    await run('....', 22);
    for (const hours of [24, 34, 44]) await run('x...', hours);
    expect(sent()).toEqual([]);
  });

  test('two failures either side of a long sleep are not enough', async () => {
    await run('x...');
    await run('x...', 40);
    expect(sent()).toEqual([]);
  });

  test('an alert that could not be sent goes out on the next run', async () => {
    sendTelegram.mockRejectedValueOnce(new Error('offline'));
    await run('xxx.');
    await run('xxx.', 2);
    expect(sent()).toHaveLength(2);
    await run('xxx.', 4);
    expect(sent()).toHaveLength(2);
  });

  test('a damaged health file does not stop the brief', async () => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, '{');
    await expect(run('xxx.')).resolves.toBeUndefined();
    expect(sent()).toHaveLength(1);
  });
});
