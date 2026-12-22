'use strict';

/**
 * Final scores of the New York area's pro teams, from ESPN's public scoreboard.
 * Taken from the scoreboard, not news articles, so no game or score is missed or
 * made up.
 */

const LEAGUES = ['football/nfl', 'basketball/nba', 'basketball/wnba', 'hockey/nhl', 'baseball/mlb', 'soccer/usa.1', 'soccer/usa.nwsl'];
const TEAMS = new Set([
  'New York Giants', 'New York Jets', 'New York Knicks', 'Brooklyn Nets', 'New York Liberty',
  'New York Rangers', 'New York Islanders', 'New Jersey Devils', 'New York Yankees', 'New York Mets',
  'New York City FC', 'Red Bull New York', 'New York Red Bulls', 'Gotham FC', 'NJ/NY Gotham FC',
]);

/** One league's scoreboard → [{ id, startedAt, text }] for finished NY games. */
function parseScoreboard(json) {
  return (json?.events || []).flatMap(event => {
    const status = event.status?.type;
    const sides = event.competitions?.[0]?.competitors || [];
    // completed is false for postponed and in-progress games
    if (!status?.completed || sides.length !== 2 || !sides.some(s => TEAMS.has(s.team.displayName))) return [];
    const [first, second] = [...sides].sort((a, b) => Number(b.score) - Number(a.score));
    const extra = status.shortDetail?.match(/\/(\d*OT|SO)\b/)?.[1];
    const note = extra ? (extra === 'SO' ? ' in a shootout' : ' in overtime') : '';
    const verb = first.winner ? 'beat' : second.winner ? 'lost to' : 'tied';
    return [{
      id: `espn:${event.id}`,
      startedAt: event.date,
      text: `${first.team.displayName} ${verb} ${second.team.displayName} ${first.score}-${second.score}${note}`,
    }];
  });
}

const etDay = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(date).replace(/-/g, '');

/** Finished NY games that started after `since`. A league that fails is logged and skipped. */
async function fetchScores(since, now = new Date()) {
  const days = [];
  for (let t = new Date(since).getTime(); t < now.getTime() + 86_400_000; t += 86_400_000) days.push(etDay(Math.min(t, now.getTime())));
  const requests = [...new Set(days)].flatMap(day => LEAGUES.map(async league => {
    try {
      const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${league}/scoreboard?dates=${day}`, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return parseScoreboard(await response.json());
    } catch (err) {
      console.error(`[${new Date().toISOString()}] [scores] ${league} ${day} failed: ${err.message}`);
      return [];
    }
  }));
  const games = (await Promise.all(requests)).flat().filter(g => new Date(g.startedAt) >= new Date(since));
  return [...new Map(games.map(g => [g.id, g])).values()].sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt));
}

module.exports = { fetchScores, parseScoreboard };
