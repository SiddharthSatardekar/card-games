const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

// ICE servers for voice/video. STUN finds a direct path, which works on the
// same Wi-Fi and many home networks. Players on different networks (other
// countries, mobile data, strict routers) need a TURN relay:
//   - Cloudflare (free up to 1,000 GB a month): set CLOUDFLARE_TURN_KEY_ID and
//     CLOUDFLARE_TURN_API_TOKEN; short-lived credentials are fetched and cached.
//     When set, Cloudflare is used instead of Metered.
//   - Metered.ca: set METERED_API_KEY (and METERED_APP if the app isn't
//     "cardgames"); relay details are fetched from Metered and cached.
//   - Any other TURN service: set TURN_URL (comma-separated), TURN_USER, TURN_PASS.
const STUN = { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] };
let meteredCache = { at: 0, servers: null };
let cloudflareCache = { at: 0, servers: null };

async function cloudflareServers() {
  const id = process.env.CLOUDFLARE_TURN_KEY_ID;
  const token = process.env.CLOUDFLARE_TURN_API_TOKEN;
  if (!id || !token) return null;
  // credentials live 24 hours; refresh after 12 so nobody gets a stale one
  if (cloudflareCache.servers && Date.now() - cloudflareCache.at < 12 * 60 * 60 * 1000) return cloudflareCache.servers;
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id.trim())}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 }),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const body = await r.json();
    const list = Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers].filter(Boolean);
    // keep only the TURN relays, and drop port 53, which browsers block
    const servers = list
      .map((x) => ({ ...x, urls: [].concat(x.urls).filter((u) => !u.startsWith('stun:') && !/:53(\?|$)/.test(u)) }))
      .filter((x) => x.urls.length);
    if (!servers.length) throw new Error('empty answer');
    cloudflareCache = { at: Date.now(), servers };
    return servers;
  } catch (e) {
    console.error('Could not get TURN servers from Cloudflare:', e.message);
    return cloudflareCache.servers; // last good answer, if any
  }
}

async function meteredServers() {
  const key = process.env.METERED_API_KEY;
  if (!key) return null;
  if (meteredCache.servers && Date.now() - meteredCache.at < 60 * 60 * 1000) return meteredCache.servers;
  const app = (process.env.METERED_APP || 'cardgames').trim();
  try {
    const r = await fetch(`https://${app}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const servers = await r.json();
    if (!Array.isArray(servers) || !servers.length) throw new Error('empty answer');
    meteredCache = { at: Date.now(), servers };
    return servers;
  } catch (e) {
    console.error('Could not get TURN servers from Metered:', e.message);
    return meteredCache.servers; // last good answer, if any
  }
}

app.get('/config', async (req, res) => {
  const iceServers = [STUN];
  const cloudflare = await cloudflareServers();
  if (cloudflare) iceServers.push(...cloudflare);
  const metered = cloudflare ? null : await meteredServers();
  if (metered) iceServers.push(...metered.filter((x) => !String(x.urls).startsWith('stun:')));
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(',').map((u) => u.trim()),
      username: process.env.TURN_USER,
      credential: process.env.TURN_PASS,
    });
  }
  res.json({ iceServers, relay: iceServers.length > 1 });
});

app.get('/health', (req, res) => res.send('ok'));

// ---------- Cards ----------
const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
// A is highest, then K, Q, J, 10 … 2
const RANK_VALUE = { 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, J: 11, Q: 12, K: 13, A: 14 };
const SUIT_NAME = { S: 'Spades ♠', H: 'Hearts ♥', D: 'Diamonds ♦', C: 'Clubs ♣' };

function buildDeck(decks = 1) {
  const cards = [];
  for (let d = 0; d < decks; d++) {
    for (const s of SUITS) for (const r of RANKS) cards.push({ id: `${r}${s}-${d}`, rank: r, suit: s });
  }
  return cards;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function label(c) {
  const s = { S: '♠', H: '♥', D: '♦', C: '♣' }[c.suit];
  return `${c.rank}${s}`;
}

// ---------- Game types ----------
// Each game is a small set of rules. A round always works the same way:
// starting with the leader, each player in seat order plays exactly one card;
// when everyone has played, the winner scores and starts the next round.
//   mustFollow: players holding the opening suit must play it
//   draw: 'noSuit' = may draw only when you can't follow the opening suit
//         'any'    = may draw on your turn as often as you like
//   win:  'highLead' = highest card of the opening suit
//         'lowLead'  = lowest card of the opening suit
//         'highAny'  = highest card of any suit (first played wins a tie)
const GAMES = {
  default: {
    name: 'Default',
    mustFollow: true,
    draw: 'noSuit',
    win: 'highLead',
    rules: [
      'Players take turns in seat order. The round winner starts the next round.',
      'On your turn, play <b>one card</b> to the table. Your turn ends when you play.',
      'The first card of the round is the <b>opening card</b>. Its suit must be followed.',
      'If you have that suit, you must play it. If not, you may draw from the deck (as many as you like), then play any card.',
      'When everyone has played, the <b>highest card of the opening suit</b> wins. A is highest, then K, Q, J, 10 … 2. Other suits can\'t win, even an Ace.',
    ],
  },
  lowest: {
    name: 'Lowest wins',
    mustFollow: true,
    draw: 'noSuit',
    win: 'lowLead',
    rules: [
      'Players take turns in seat order. The round winner starts the next round.',
      'On your turn, play <b>one card</b>. The first card of the round sets the suit.',
      'If you have that suit, you must play it. If not, you may draw from the deck (as many as you like), then play any card.',
      'When everyone has played, the <b>lowest card of the opening suit</b> wins. 2 is lowest, A is highest. Other suits can\'t win.',
    ],
  },
  mendicot: {
    name: 'Mendi Coat',
    mustFollow: true,
    draw: 'noSuit',
    win: 'highLead',
    teams: true,
    hukum: true, // first off-suit card played sets the trump suit for the game
    rules: [
      'Played in <b>two teams</b> by alternate seats: seats 1, 3, 5… against seats 2, 4, 6…. It needs an even number of players; with an odd number the host picks someone to sit out (🪑 on their seat).',
      'The host deals <b>all the cards</b> (📚 Deal all).',
      'Players take turns in seat order. Play <b>one card</b>; the first card sets the suit and you must follow it if you can.',
      'If you have no card of the opening suit, play any card. The <b>first time</b> anyone does this, that card\'s suit becomes <b>Hukum</b> (trump) for the rest of the game.',
      'A <b>Hukum</b> card beats every other suit, even an Ace. If several Hukum cards are played, the highest Hukum wins (A high).',
      'Otherwise the <b>highest card of the opening suit</b> wins the hand. The winner takes the cards for their team and starts the next hand.',
      'When all cards are played, the team that captured the <b>most 10s</b> wins: 3 or 4 tens wins, 2 each is a tie.',
    ],
  },
  highest: {
    name: 'Highest card (any suit)',
    mustFollow: false,
    draw: 'any',
    win: 'highAny',
    rules: [
      'Players take turns in seat order. The round winner starts the next round.',
      'On your turn you may draw from the deck as many times as you like, then play <b>one card</b>. Any suit is allowed.',
      'When everyone has played, the <b>highest card</b> wins, whatever its suit. A is highest, then K, Q, J, 10 … 2.',
      'If two cards tie (e.g. two Kings), the one played first wins.',
    ],
  },
};
const GAME_LIST = Object.entries(GAMES).map(([id, g]) => ({ id, name: g.name }));

function game(room) {
  return GAMES[room.settings.game] || GAMES.default;
}

function leadSuit(room) {
  return room.round.played[0]?.card.suit || null;
}

// Index into round.played of the card currently winning, or -1.
function winningIndex(room) {
  const g = game(room);
  const trump = g.hukum ? room.trump : null;
  // A Hukum (trump) card beats every other suit: compare Hukum cards only.
  const suit = trump && room.round.played.some((p) => p.card.suit === trump) ? trump : leadSuit(room);
  const v = (i) => RANK_VALUE[room.round.played[i].card.rank];
  let best = -1;
  room.round.played.forEach((p, i) => {
    if (g.win !== 'highAny' && p.card.suit !== suit) return;
    if (best < 0) best = i;
    else if (g.win === 'lowLead' ? v(i) < v(best) : v(i) > v(best)) best = i;
  });
  return best;
}

// Short description of why the winning card wins, e.g. "highest Hearts ♥".
function winReason(room) {
  const g = game(room);
  const wi = winningIndex(room);
  if (g.hukum && room.trump && wi >= 0 && room.round.played[wi].card.suit === room.trump && leadSuit(room) !== room.trump) {
    return `highest Hukum ${SUIT_NAME[room.trump]}`;
  }
  const suit = leadSuit(room);
  if (g.win === 'highAny') return 'highest card';
  return `${g.win === 'lowLead' ? 'lowest' : 'highest'} ${SUIT_NAME[suit]}`;
}

function canDraw(room, p) {
  if (room.deck.length === 0) return false;
  if (p.hand.length === 0) return true;
  if (game(room).draw === 'any') return true;
  const suit = leadSuit(room);
  if (!suit) return false; // the leader plays from their hand
  return !p.hand.some((c) => c.suit === suit);
}

function cardAllowed(room, p, card) {
  if (!game(room).mustFollow) return true;
  const suit = leadSuit(room);
  if (!suit) return true;
  if (card.suit === suit) return true;
  return !p.hand.some((c) => c.suit === suit);
}

// ---------- Rooms ----------
const rooms = new Map();

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 5 }, () => letters[crypto.randomInt(letters.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function freshRound(n) {
  return { n, played: [], done: new Set() }; // played: [{ playerId, name, card }]
}

function createRoom() {
  const code = makeCode();
  const room = {
    code,
    hostId: null,
    players: new Map(), // playerId -> player
    order: [], // playerIds in seat order
    deck: shuffle(buildDeck(1)),
    discard: [], // cards from finished rounds
    settings: { decks: 1, game: 'default' },
    turnIndex: 0,
    log: [],
    emptySince: null,
    round: freshRound(1),
    teamTens: [0, 0], // team games: 10s captured by team A and team B
    trump: null, // Mendi Coat: Hukum suit, set by the first off-suit card
    lastRound: null, // { n, played, winnerIdx, winnerName, suit }
    history: [], // finished rounds: [{ n, winner, card, played, winnerIdx, suit }]
  };
  rooms.set(code, room);
  return room;
}

function addLog(room, text) {
  room.log.push({ t: Date.now(), text });
  if (room.log.length > 60) room.log.shift();
}

// A player who just dropped (page refresh, network blip) keeps their place
// for a short grace period before the game moves on without them.
const GRACE_MS = 20 * 1000;
function present(p) {
  return !!p && (p.connected || Date.now() - (p.leftAt || 0) < GRACE_MS);
}

// In the game right now: connected (or briefly dropped) and not sitting out.
function active(p) {
  return present(p) && !p.sittingOut;
}

function connectedOrder(room) {
  return room.order.filter((id) => active(room.players.get(id)));
}

// Team games: seats alternate between team 0 and team 1, counting only
// players who aren't sitting out. Returns Map playerId -> 0|1.
function teamsOf(room) {
  const m = new Map();
  if (!game(room).teams) return m;
  room.order.filter((id) => !room.players.get(id)?.sittingOut).forEach((id, i) => m.set(id, i % 2));
  return m;
}

function currentTurnId(room) {
  if (room.order.length === 0) return null;
  return room.order[room.turnIndex % room.order.length];
}

function firstSeatIndex(room) {
  return Math.max(0, room.order.findIndex((id) => active(room.players.get(id))));
}

// Players still to act this round: connected and not done yet.
function pending(room) {
  return connectedOrder(room).filter((id) => !room.round.done.has(id));
}

// Move the turn on to the next player who still has to play this round.
// Players who can't play (no cards and empty deck) are skipped. When nobody
// is left, the round is scored.
function nextTurn(room) {
  const len = room.order.length;
  if (!len) return;
  for (let step = 1; step <= len; step++) {
    const idx = (room.turnIndex + step) % len;
    const id = room.order[idx];
    const p = room.players.get(id);
    if (!active(p) || room.round.done.has(id)) continue;
    if (p.hand.length === 0 && room.deck.length === 0) {
      room.round.done.add(id);
      addLog(room, `${p.name} has no cards left and is skipped`);
      continue;
    }
    room.turnIndex = idx;
    return;
  }
  // nobody left to play
  if (room.round.played.length > 0) finishRound(room);
}

function finishRound(room) {
  const r = room.round;
  const wi = winningIndex(room);
  const win = r.played[wi];
  const winner = room.players.get(win.playerId);
  if (winner) winner.wins = (winner.wins || 0) + 1;
  room.lastRound = { n: r.n, played: r.played, winnerIdx: wi, winnerName: win.name, suit: leadSuit(room) };
  const reason = winReason(room);
  room.history.push({ n: r.n, winner: win.name, card: label(win.card), played: r.played, winnerIdx: wi, suit: leadSuit(room), reason, suitMatters: game(room).win !== 'highAny', trump: room.trump || null });
  if (room.history.length > 100) room.history.shift();
  room.discard.push(...r.played.map((x) => x.card));
  addLog(room, `🏆 ${win.name} won round ${r.n} with ${label(win.card)}`);
  if (game(room).teams) {
    const team = teamsOf(room).get(win.playerId);
    const tens = r.played.filter((x) => x.card.rank === '10').length;
    if (team !== undefined && tens) {
      room.teamTens[team] += tens;
      room.history[room.history.length - 1].tens = tens;
      addLog(room, `🔟 Team ${'AB'[team]} captured ${tens} ten${tens > 1 ? 's' : ''} (now ${room.teamTens[team]})`);
    }
  }
  io.to(room.code).emit('round-result', { n: r.n, winner: win.name, winnerId: win.playerId, card: label(win.card), played: r.played, winnerIdx: wi, suit: leadSuit(room), reason, suitMatters: game(room).win !== 'highAny', trump: room.trump || null });

  room.round = freshRound(r.n + 1);
  if (game(room).teams) checkTeamGameOver(room);
  // The winner starts the next round (or the next connected seat after them).
  const wIdx = room.order.indexOf(win.playerId);
  if (wIdx >= 0 && active(winner)) room.turnIndex = wIdx;
  else {
    room.turnIndex = wIdx >= 0 ? wIdx : 0;
    nextTurn(room);
  }
}

// Team game ends when every card has been played: most 10s wins.
function checkTeamGameOver(room) {
  if (room.deck.length) return;
  for (const id of room.order) if (room.players.get(id).hand.length) return;
  const [a, b] = room.teamTens;
  const winner = a > b ? 0 : b > a ? 1 : -1;
  const t = teamsOf(room);
  const names = [0, 1].map((k) => room.order.filter((id) => t.get(id) === k).map((id) => room.players.get(id).name));
  addLog(room, winner < 0 ? `🤝 All cards played: it's a tie, ${a} tens each` : `🏆 Team ${'AB'[winner]} (${names[winner].join(', ')}) wins the game with ${room.teamTens[winner]} tens!`);
  io.to(room.code).emit('team-result', { tens: [a, b], winner, names });
}

// After someone disconnects or reconnects: if the round was waiting only on
// players who are gone, score it; if the turn sits with someone offline, move on.
function recheck(room) {
  if (!room.order.length) return;
  room.turnIndex %= room.order.length;
  if (room.round.played.length > 0 && pending(room).length === 0) return finishRound(room);
  if (!active(room.players.get(currentTurnId(room)))) nextTurn(room);
}

function publicState(room, viewerId) {
  const me = room.players.get(viewerId);
  const teams = teamsOf(room);
  return {
    code: room.code,
    hostId: room.hostId,
    you: viewerId,
    turnId: currentTurnId(room),
    settings: room.settings,
    game: { id: room.settings.game, ...game(room) },
    games: GAME_LIST,
    deckCount: room.deck.length,
    discardCount: room.discard.length,
    round: {
      n: room.round.n,
      played: room.round.played,
      done: [...room.round.done],
      leadSuit: leadSuit(room),
      winningIdx: winningIndex(room),
    },
    lastRound: room.lastRound,
    teamTens: room.teamTens,
    trump: game(room).hukum ? room.trump : null,
    canDraw: me ? currentTurnId(room) === me.id && canDraw(room, me) : false,
    history: room.history.slice(-40),
    log: room.log.slice(-25),
    hand: me ? me.hand : [],
    players: room.order.map((id) => {
      const p = room.players.get(id);
      return {
        id: p.id,
        name: p.name,
        socketId: p.socketId,
        connected: p.connected,
        cardCount: p.hand.length,
        wins: p.wins || 0,
        sittingOut: !!p.sittingOut,
        team: teams.has(p.id) ? teams.get(p.id) : null,
        revealed: p.revealed ? p.hand : null,
        media: p.media,
      };
    }),
  };
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', publicState(room, p.id));
  }
}

function collectAll(room) {
  room.deck = shuffle(buildDeck(room.settings.decks));
  room.discard = [];
  room.round = freshRound(room.round.n);
  room.lastRound = null;
  room.teamTens = [0, 0];
  room.trump = null;
  for (const p of room.players.values()) {
    p.hand = [];
    p.revealed = false;
  }
  room.turnIndex = firstSeatIndex(room);
}

// Clean up rooms nobody has been in for 30 minutes
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.emptySince && now - room.emptySince > 30 * 60 * 1000) rooms.delete(code);
  }
}, 60 * 1000);

// ---------- Sockets ----------
io.on('connection', (socket) => {
  let room = null;
  let player = null;

  const fail = (msg) => socket.emit('error-msg', msg);
  const isHost = () => room && player && room.hostId === player.id;

  socket.on('join', ({ code, name, playerId }, ack) => {
    name = String(name || '').trim().slice(0, 20);
    if (!name) return ack?.({ error: 'Enter your name' });

    if (code) {
      room = rooms.get(String(code).trim().toUpperCase());
      if (!room) return ack?.({ error: 'Room not found. Check the code.' });
    } else {
      room = createRoom();
    }

    let existing = playerId && room.players.get(playerId);
    if (existing) {
      player = existing;
      player.name = name;
      player.socketId = socket.id;
      player.connected = true;
      addLog(room, `${name} reconnected`);
    } else {
      if (room.order.length >= 12) return ack?.({ error: 'Room is full (12 players max)' });
      player = {
        id: crypto.randomUUID(),
        name,
        socketId: socket.id,
        connected: true,
        hand: [],
        revealed: false,
        media: { mic: false, cam: false },
      };
      room.players.set(player.id, player);
      room.order.push(player.id);
      addLog(room, `${name} joined`);
    }
    if (!room.hostId || !room.players.get(room.hostId)) room.hostId = player.id;
    room.emptySince = null;
    recheck(room); // e.g. the turn was sitting with someone offline

    socket.join(room.code);
    ack?.({ ok: true, code: room.code, playerId: player.id });
    broadcast(room);
  });

  // ---- Host controls ----
  // End the match: announce the final standings, collect every card (hands,
  // table, played rounds) into a fresh shuffled deck and reset all scores.
  // End the match: collect every card (hands, table, played rounds) into a
  // fresh shuffled deck and reset all scores.
  socket.on('end-match', ({ decks } = {}) => {
    if (!isHost()) return fail('Only the host can end the game');
    room.settings.decks = Math.min(Math.max(parseInt(decks) || room.settings.decks || 1, 1), 4);
    collectAll(room);
    for (const p of room.players.values()) p.wins = 0;
    room.history = [];
    room.round = freshRound(1);
    addLog(room, `🏁 ${player.name} ended the game. All cards are back in a fresh shuffled deck (${room.deck.length} cards) and scores are reset.`);
    io.to(room.code).emit('match-over', {});
    broadcast(room);
  });

  // Change how many packs are used, between games (nobody holds cards).
  socket.on('set-decks', ({ decks } = {}) => {
    if (!isHost()) return fail('Only the host can change the packs');
    const busy = [...room.players.values()].some((p) => p.hand.length) || room.round.played.length;
    if (busy) return fail('End the game first to change the packs');
    room.settings.decks = Math.min(Math.max(parseInt(decks) || 1, 1), 4);
    collectAll(room);
    addLog(room, `${player.name} set up a fresh deck with ${room.settings.decks} pack${room.settings.decks > 1 ? 's' : ''} (${room.deck.length} cards)`);
    broadcast(room);
  });

  socket.on('set-game', ({ game: id } = {}) => {
    if (!isHost()) return fail('Only the host can choose the game');
    if (!GAMES[id] || id === room.settings.game) return;
    room.settings.game = id;
    if (!GAMES[id].teams) for (const p of room.players.values()) p.sittingOut = false;
    collectAll(room);
    for (const p of room.players.values()) p.wins = 0;
    room.history = [];
    room.round = freshRound(1);
    addLog(room, `🎴 ${player.name} switched the game to "${GAMES[id].name}". Cards collected and scores reset.`);
    io.to(room.code).emit('game-changed', { name: GAMES[id].name });
    broadcast(room);
  });

  socket.on('reshuffle-deck', () => {
    if (!isHost()) return fail('Only the host can shuffle');
    shuffle(room.deck);
    addLog(room, `${player.name} mixed the deck`);
    broadcast(room);
  });

  socket.on('refill-deck', () => {
    if (!isHost()) return fail('Only the host can do that');
    if (!room.discard.length) return fail('No played cards to put back yet');
    const n = room.discard.length;
    room.deck.push(...room.discard);
    room.discard = [];
    shuffle(room.deck);
    if (game(room).teams) room.teamTens = [0, 0];
    room.trump = null;
    addLog(room, `${player.name} shuffled ${n} played cards back into the deck`);
    broadcast(room);
  });

  socket.on('deal', ({ count }) => {
    if (!isHost()) return fail('Only the host can deal');
    const seats = connectedOrder(room);
    if (seats.length === 0) return;
    if (game(room).teams && seats.length % 2) {
      return fail(`${game(room).name} needs an even number of players (${seats.length} playing now). Pick someone to sit out with 🪑 on their seat.`);
    }
    count = parseInt(count);
    if (!count || count < 1) count = Math.floor(room.deck.length / seats.length);
    if (count * seats.length > room.deck.length) {
      return fail(`Not enough cards: need ${count * seats.length}, deck has ${room.deck.length}`);
    }
    for (let i = 0; i < count; i++) {
      for (const id of seats) room.players.get(id).hand.push(room.deck.pop());
    }
    addLog(room, `${player.name} dealt ${count} card${count > 1 ? 's' : ''} to each of ${seats.length} players`);
    broadcast(room);
  });

  socket.on('set-turn', ({ playerId }) => {
    if (!isHost()) return fail('Only the host can set the turn');
    if (room.round.played.length) return fail('You can only choose who starts before the first card of a round');
    const idx = room.order.indexOf(playerId);
    if (idx >= 0 && room.players.get(playerId).connected && !room.players.get(playerId).sittingOut) {
      room.turnIndex = idx;
      addLog(room, `${room.players.get(playerId).name} will start round ${room.round.n}`);
    }
    broadcast(room);
  });

  socket.on('skip-turn', () => {
    if (!isHost()) return fail('Only the host can skip a turn');
    const id = currentTurnId(room);
    const p = room.players.get(id);
    if (!p) return;
    room.round.done.add(id);
    addLog(room, `${player.name} skipped ${p.name}'s turn`);
    nextTurn(room);
    broadcast(room);
  });

  socket.on('move-seat', ({ playerId, dir }) => {
    if (!isHost()) return;
    const i = room.order.indexOf(playerId);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= room.order.length) return;
    const turnId = currentTurnId(room);
    [room.order[i], room.order[j]] = [room.order[j], room.order[i]];
    if (turnId) room.turnIndex = room.order.indexOf(turnId);
    broadcast(room);
  });

  socket.on('sit-out', ({ playerId }) => {
    if (!isHost()) return fail('Only the host can choose who sits out');
    const p = room.players.get(playerId);
    if (!p) return;
    const inPlay = room.round.played.length || [...room.players.values()].some((x) => x.hand.length);
    if (inPlay) return fail('Change who sits out between games: end the game first (🏁) so nobody holds cards');
    p.sittingOut = !p.sittingOut;
    room.round.done.delete(p.id);
    addLog(room, p.sittingOut ? `🪑 ${p.name} sits out this game` : `${p.name} is back in the game`);
    if (p.sittingOut && currentTurnId(room) === p.id) nextTurn(room);
    broadcast(room);
  });

  socket.on('make-host', ({ playerId }) => {
    if (!isHost() || !room.players.get(playerId)) return;
    room.hostId = playerId;
    addLog(room, `${room.players.get(playerId).name} is now the host`);
    broadcast(room);
  });

  function removePlayer(p) {
    const turnId = currentTurnId(room);
    const oldIdx = room.turnIndex;
    room.deck.unshift(...p.hand); // cards go to the bottom of the deck
    room.players.delete(p.id);
    room.order = room.order.filter((id) => id !== p.id);
    room.round.done.delete(p.id);
    if (room.order.length === 0) return;
    const idx = room.order.indexOf(turnId);
    if (idx >= 0) {
      room.turnIndex = idx;
      if (room.round.played.length > 0 && pending(room).length === 0) finishRound(room);
    } else {
      // it was the removed player's turn: hand it to the next one
      room.turnIndex = (oldIdx - 1 + room.order.length) % room.order.length;
      nextTurn(room);
    }
  }

  socket.on('kick', ({ playerId }) => {
    if (!isHost() || playerId === player.id) return;
    const p = room.players.get(playerId);
    if (!p) return;
    if (p.socketId) {
      io.to(p.socketId).emit('kicked');
      io.sockets.sockets.get(p.socketId)?.leave(room.code);
    }
    io.to(room.code).emit('rtc-leave', { socketId: p.socketId });
    removePlayer(p);
    addLog(room, `${p.name} was removed`);
    broadcast(room);
  });

  // ---- Player actions ----
  const myTurnOk = () => {
    if (currentTurnId(room) !== player.id) {
      fail("It's not your turn");
      return false;
    }
    return true;
  };

  socket.on('draw', () => {
    if (!room || !player) return;
    if (!myTurnOk()) return;
    if (room.deck.length === 0) return fail('The deck is empty');
    if (!canDraw(room, player)) {
      const suit = leadSuit(room);
      return fail(suit ? `You have ${SUIT_NAME[suit]} cards, so you must play one. Drawing is only for when you have none.` : 'You start this round: play any card from your hand.');
    }
    player.hand.push(room.deck.pop());
    addLog(room, `${player.name} drew a card from the deck`);
    broadcast(room);
  });

  socket.on('play', ({ cardIds }) => {
    if (!room || !player) return;
    if (!myTurnOk()) return;
    const id = Array.isArray(cardIds) ? cardIds[0] : cardIds;
    const i = player.hand.findIndex((c) => c.id === id);
    if (i < 0) return;
    const card = player.hand[i];
    if (!cardAllowed(room, player, card)) {
      return fail(`You must follow the opening suit: play a ${SUIT_NAME[leadSuit(room)]} card.`);
    }
    player.hand.splice(i, 1);
    const opening = room.round.played.length === 0;
    const lead = leadSuit(room);
    if (game(room).hukum && !room.trump && lead && card.suit !== lead) {
      room.trump = card.suit;
      addLog(room, `👑 ${player.name} had no ${SUIT_NAME[lead]} and played ${label(card)}: ${SUIT_NAME[card.suit]} is now HUKUM for this game`);
      io.to(room.code).emit('hukum-set', { suit: card.suit, by: player.name });
    }
    room.round.played.push({ playerId: player.id, name: player.name, card });
    room.round.done.add(player.id);
    addLog(room, opening ? `${player.name} opened round ${room.round.n} with ${label(card)}` : `${player.name} played ${label(card)}`);
    nextTurn(room);
    broadcast(room);
  });

  socket.on('give', ({ cardIds, to }) => {
    if (!room || !player) return;
    const target = room.players.get(to);
    if (!target || target.id === player.id) return;
    const ids = Array.isArray(cardIds) ? cardIds : [cardIds];
    let n = 0;
    for (const id of ids) {
      const i = player.hand.findIndex((c) => c.id === id);
      if (i >= 0) {
        target.hand.push(player.hand.splice(i, 1)[0]);
        n++;
      }
    }
    if (!n) return;
    addLog(room, `${player.name} passed ${n} card${n > 1 ? 's' : ''} to ${target.name}`);
    broadcast(room);
  });

  socket.on('reorder-hand', ({ cardIds }) => {
    if (!room || !player || !Array.isArray(cardIds)) return;
    const byId = new Map(player.hand.map((c) => [c.id, c]));
    const next = cardIds.map((id) => byId.get(id)).filter(Boolean);
    if (next.length !== player.hand.length) return;
    player.hand = next;
    broadcast(room);
  });

  socket.on('reveal', ({ on }) => {
    if (!room || !player) return;
    player.revealed = !!on;
    addLog(room, `${player.name} ${on ? 'revealed' : 'hid'} their hand`);
    broadcast(room);
  });

  socket.on('media', ({ mic, cam }) => {
    if (!room || !player) return;
    player.media = { mic: !!mic, cam: !!cam };
    broadcast(room);
  });

  // ---- WebRTC signalling (voice / video) ----
  socket.on('rtc-hello', () => {
    if (!room) return;
    const others = [...room.players.values()]
      .filter((p) => p.connected && p.socketId && p.socketId !== socket.id)
      .map((p) => p.socketId);
    socket.emit('rtc-peers', { peers: others });
  });

  socket.on('rtc-signal', ({ to, data }) => {
    if (!room) return;
    const target = [...room.players.values()].find((p) => p.socketId === to);
    if (!target) return;
    io.to(to).emit('rtc-signal', { from: socket.id, data });
  });

  socket.on('leave', () => {
    if (!room || !player) return;
    socket.to(room.code).emit('rtc-leave', { socketId: socket.id });
    socket.leave(room.code);
    removePlayer(player);
    addLog(room, `${player.name} left`);
    if (room.hostId === player.id) room.hostId = connectedOrder(room)[0] || room.order[0] || null;
    if (room.order.length === 0) rooms.delete(room.code);
    else broadcast(room);
    room = null;
    player = null;
  });

  socket.on('disconnect', () => {
    if (!room || !player || player.socketId !== socket.id) return;
    player.connected = false;
    player.leftAt = Date.now();
    player.media = { mic: false, cam: false };
    socket.to(room.code).emit('rtc-leave', { socketId: socket.id });
    addLog(room, `${player.name} disconnected`);
    const r = room;
    const p = player;
    // Hand host to someone else if the host doesn't come back in 30s
    if (r.hostId === p.id) {
      setTimeout(() => {
        if (!p.connected && r.hostId === p.id) {
          const next = connectedOrder(r)[0];
          if (next) {
            r.hostId = next;
            addLog(r, `${r.players.get(next).name} is now the host`);
            broadcast(r);
          }
        }
      }, 30 * 1000);
    }
    // After the grace period, carry on without them if they haven't returned.
    setTimeout(() => {
      if (p.connected || !r.players.has(p.id)) return;
      recheck(r);
      broadcast(r);
    }, GRACE_MS + 500);
    if (!r.order.some((id) => r.players.get(id).connected)) r.emptySince = Date.now();
    broadcast(r);
  });
});

server.listen(PORT, () => console.log(`Card table running on http://localhost:${PORT}`));
