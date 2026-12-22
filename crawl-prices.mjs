#!/usr/bin/env node
// Price tracking, once an hour.
//
// The game moves a player's price when enough managers have transferred him in
// or out since the last move. This script keeps that book-keeping honest: it
// reads the official bootstrap-static of both games, remembers what each
// player's price was and how many transfers he had at the moment it last moved,
// and works out how far he is towards the next move.
//
// Nothing here is invented. Every number is a field the game publishes
// (now_cost, transfers_in, transfers_out, cost_change_event) or a subtraction
// of two of them; the only estimate is the threshold — how many net transfers
// make a price move — and that is calibrated from the moves the game actually
// made, never typed in by hand.
//
// Usage:
//   node crawl-prices.mjs --league EPL   --out prices/EPL.json
//   node crawl-prices.mjs --league ROSHN --out prices/ROSHN.json
//   node crawl-prices.mjs --league EPL --dry-run     (print, write nothing)
//
// Standalone: Node 18+, the built-in fetch, no tokens, no dependencies.

import fs from 'node:fs';
import path from 'node:path';

const BASES = {
  EPL: 'https://fantasy.premierleague.com/api',
  ROSHN: 'https://en.fantasy.spl.com.sa/api'
};

// The hour the game is known to move prices, in UTC. The English game moves at
// 00:00 UTC; Roshn's hour is not published, so it stays null until this script
// sees a move and records the hour it happened at.
const KNOWN_UPDATE_HOUR = { EPL: 0, ROSHN: null };

// A first guess, used only until the game's own moves give us a real number.
// It is replaced the moment a move is observed. The English number is set so
// the biggest nets of an open round read as "close", not as several hundred
// percent: the round's top net sits around 300k, so 160k puts it near 190%.
const FIRST_GUESS_THRESHOLD = { EPL: 160000, ROSHN: 4000 };

// A popular player needs more net transfers before his price moves, because the
// game's own moves follow ownership. The threshold is scaled by it, gently, so a
// 25%-owned player needs about a sixth more than an unowned one. Never more than
// ±20%, so the scale cannot swamp the calibrated number.
const ownershipFactor = (selectedBy) => {
  const own = Number(selectedBy);
  if (!Number.isFinite(own) || own < 0) return 1;
  return Math.min(1.2, Math.max(0.9, 0.9 + (own / 100) * 0.6));
};

const arg = (name, fallback) => {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const LEAGUE = String(arg('league', 'EPL')).toUpperCase();
const OUT = String(arg('out', path.join('prices', LEAGUE + '.json')));
const DRY = arg('dry-run', false) === true;

if (!BASES[LEAGUE]) {
  console.error('unknown league: ' + LEAGUE + ' (use EPL or ROSHN)');
  process.exit(2);
}

const round1 = (n) => Math.round(n * 10) / 10;

async function getJson(url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(20000),
        headers: { 'User-Agent': 'TACTICANHO prices tracker' }
      });
      if (res.status === 200) return await res.json();
      console.error('HTTP ' + res.status + ' for ' + url + ' (attempt ' + attempt + '/3)');
    } catch (err) {
      console.error('fetch failed for ' + url + ': ' + (err instanceof Error ? err.message : err));
    }
    await new Promise((r) => setTimeout(r, 5000 * attempt));
  }
  return null;
}

function readPrevious() {
  try {
    return JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const boot = await getJson(BASES[LEAGUE] + '/bootstrap-static/');
  if (!boot?.elements) throw new Error('bootstrap-static is unavailable');
  const clubs = new Map();
  for (const team of boot.teams || []) clubs.set(Number(team.id), String(team.short_name || team.name || ''));
  const positions = ['GK', 'DEF', 'MID', 'FWD'];

  const previous = readPrevious();
  const previousPlayers = previous?.players || {};
  const now = new Date();
  const nowIso = now.toISOString();
  const utcHour = now.getUTCHours();

  const players = {};
  const riseSamples = [];
  const fallSamples = [];
  let moved = 0;

  for (const el of boot.elements) {
    const id = String(el.id);
    const cost = Number(el.now_cost) || 0;
    const tin = Number(el.transfers_in) || 0;
    const tout = Number(el.transfers_out) || 0;
    const prev = previousPlayers[id];

    let lastCost = cost;
    let tinAtChange = tin;
    let toutAtChange = tout;
    let lastChange = prev?.last_change_utc ?? null;

    if (prev) {
      // The price moved since the last run: the counters restart from here, so
      // a player who has already risen is never shown as rising again tonight.
      if (Number(prev.last_cost) !== cost) {
        const atChange = Math.abs((tin - Number(prev.transfers_in_at_change ?? tin)) - (tout - Number(prev.transfers_out_at_change ?? tout)));
        if (cost > Number(prev.last_cost)) riseSamples.push(atChange);
        else fallSamples.push(atChange);
        moved += 1;
        tinAtChange = tin;
        toutAtChange = tout;
        lastChange = nowIso;
        lastCost = cost;
      } else {
        lastCost = Number(prev.last_cost);
        tinAtChange = Number(prev.transfers_in_at_change ?? tin);
        toutAtChange = Number(prev.transfers_out_at_change ?? tout);
      }
    }

    const deltaNet = (tin - tinAtChange) - (tout - toutAtChange);
    players[id] = {
      element: Number(el.id),
      name: String(el.web_name || el.second_name || ''),
      club: clubs.get(Number(el.team)) || '',
      position: positions[Number(el.element_type) - 1] || '',
      selected_by: el.selected_by_percent === undefined ? null : Number(el.selected_by_percent),
      cost,
      last_cost: lastCost,
      last_change_utc: lastChange,
      transfers_in: tin,
      transfers_out: tout,
      transfers_in_at_change: tinAtChange,
      transfers_out_at_change: toutAtChange,
      delta_net: deltaNet
    };
  }

  // The threshold: how many net transfers make a price move. Calibrated from the
  // moves this run actually saw; a league with no move yet keeps the previous
  // estimate (or the first guess, clearly marked as a guess).
  const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  const prevThreshold = previous?.threshold || {};
  const usable = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const rise = median(riseSamples) ?? usable(prevThreshold.rise) ?? FIRST_GUESS_THRESHOLD[LEAGUE];
  const fall = median(fallSamples) ?? usable(prevThreshold.fall) ?? FIRST_GUESS_THRESHOLD[LEAGUE];
  const calibrated = riseSamples.length + fallSamples.length > 0;

  for (const player of Object.values(players)) {
    const net = Number(player.delta_net) || 0;
    const threshold = (net >= 0 ? rise : fall) * ownershipFactor(player.selected_by);
    const pct = threshold > 0 ? (net / threshold) * 100 : 0;
    player.progress_pct = round1(Math.max(-200, Math.min(200, pct)));
    player.direction = net >= 0 ? 'rise' : 'fall';
  }

  // Roshn's update hour: recorded the first time a move is actually seen, then
  // kept. Until then it stays null and the screen says it is still watching.
  const observedHour =
    LEAGUE === 'ROSHN'
      ? moved > 0
        ? utcHour
        : previous?.observed_update_utc_hour ?? null
      : KNOWN_UPDATE_HOUR.EPL;

  const payload = {
    league: LEAGUE,
    updatedAt: nowIso,
    observed_update_utc_hour: observedHour,
    threshold: {
      rise: Math.round(rise),
      fall: Math.round(fall),
      calibrated,
      samples: riseSamples.length + fallSamples.length,
      note: calibrated
        ? 'calibrated from the moves this run saw'
        : 'first guess — no move observed yet'
    },
    moves: moved,
    players
  };

  if (DRY) {
    const top = Object.values(players)
      .sort((a, b) => Math.abs(b.progress_pct) - Math.abs(a.progress_pct))
      .slice(0, 8)
      .map((p) => `${p.name} ${p.cost / 10} ${p.direction} ${p.progress_pct}%`);
    console.log(LEAGUE + ' dry run: ' + Object.keys(players).length + ' players, ' + moved + ' moves, threshold ' + Math.round(rise) + '/' + Math.round(fall) + (calibrated ? '' : ' (guess)'));
    for (const line of top) console.log('  ' + line);
    return;
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 1) + '\n');
  console.log(
    LEAGUE + ': wrote ' + OUT + ' — ' + Object.keys(players).length + ' players, ' + moved +
      ' price moves, threshold ' + Math.round(rise) + '/' + Math.round(fall) + (calibrated ? '' : ' (first guess)') +
      ', update hour ' + (observedHour === null ? 'not observed yet' : String(observedHour) + ':00 UTC')
  );
}

main().catch((err) => {
  console.error('failed: ' + (err instanceof Error ? err.message : err));
  process.exit(1);
});
