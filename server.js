const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
// Updates are packed before sending: far less mobile data, as most of it repeats.
const io = new Server(server, { perMessageDeflate: { threshold: 512 } });

const PORT = process.env.PORT || 3000;

// Invite links (/?room=CODE) carry a preview for chat apps: whose table it is
// and how many friends are there.
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const escapeAttr = (t) => String(t).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
app.get('/', (req, res) => {
  const t = tableInfo(req.query.room);
  const title = t ? `Join ${t.name || `${t.host}’s card table`}` : 'Card Table';
  const text = t
    ? t.count ? `${t.count} ${t.count === 1 ? 'friend is' : 'friends are'} already ${t.playing ? 'playing' : 'here'}. Tap to join.` : 'Tap to sit down. This link always works.'
    : 'Play cards with friends online, with voice and video.';
  res.set('Cache-Control', 'no-cache').type('html').send(
    INDEX.replace('<!--preview-->', () => `<meta property="og:title" content="${escapeAttr(title)}" />
  <meta property="og:description" content="${escapeAttr(text)}" />`)
  );
});
app.get('/table/:code', (req, res) => {
  const t = tableInfo(req.params.code);
  if (!t) return res.status(404).json({ error: 'not found' });
  res.json(t);
});
function tableInfo(link) {
  const { code, name } = parseLink(link);
  const room = rooms.get(code);
  if (!room) return isPermanentCode(code) ? { code, name: name || 'Card table', count: 0, playing: false, permanent: true } : null;
  const count = [...room.players.values()].filter((p) => p.connected && !p.bot).length;
  return { code, name: room.name, host: room.players.get(room.hostId)?.name || 'a friend', count, playing: room.phase === 'playing', permanent: !!room.name };
}

// Table pictures never change; everything else is checked for a newer version.
app.use('/img', express.static(path.join(__dirname, 'public', 'img'), { maxAge: '30d' }));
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
// Players holding the opening suit must follow it, and the highest card of that
// suit wins. Someone who can't follow may draw while there is a deck.
// The host picks singles or teams for any game (room.settings.teams). In teams,
// alternate seats play together.
//   teams: start with teams chosen
//   all: every card is dealt, whatever the "cards each" setting says
//   goal: what is counted at the end: 'round', 'ten' or 'point'
//   hukum: how the trump suit is set: 'offsuit' by the first off-suit card,
//          'pick' by one player who has seen their first cards
//   bid: everyone first says how many rounds they will win; the highest picks Hukum
//   deals: cards each, deal after deal, over and over. Points add up from deal to
//          deal until the host finishes the game. Cards not dealt are left out.
//   half: the game is over once someone has won more than half of the rounds
const GAMES = {
  default: {
    name: 'Default',
    short: 'Default',
    goal: 'round',
    rules: [
      'Players take turns in seat order. The round winner starts the next round.',
      'On your turn, play <b>one card</b> to the table. Your turn ends when you play.',
      'The first card of the round is the <b>opening card</b>. Its suit must be followed.',
      'If you have that suit, you must play it. If not, you may draw from the deck (as many as you like), then play any card.',
      'When everyone has played, the <b>highest card of the opening suit</b> wins. A is highest, then K, Q, J, 10 … 2. Other suits can\'t win, even an Ace.',
      'The game ends when the cards run out. <b>Most rounds won</b> wins; in teams, partners\' rounds are added together.',
    ],
  },
  mendicot: {
    name: 'Mendi Coat',
    short: 'Mendi Coat',
    teams: true,
    all: true,
    goal: 'ten',
    hukum: 'offsuit',
    rules: [
      '<b>All the cards</b> are dealt. If they can\'t be shared equally, a few of the lowest cards are left out.',
      'Players take turns in seat order. Play <b>one card</b>; the first card sets the suit and you must follow it if you can.',
      'If you have no card of the opening suit, play any card. The <b>first time</b> anyone does this, that card\'s suit becomes <b>Hukum</b> (trump) for the rest of the game.',
      'A <b>Hukum</b> card beats every other suit, even an Ace. If several Hukum cards are played, the highest Hukum wins (A high).',
      'Otherwise the <b>highest card of the opening suit</b> wins the round. The winner takes the cards and starts the next round.',
      'When all cards are played, whoever captured the <b>most 10s</b> wins. In teams, partners\' 10s are added together and 2 each is a tie. In singles, equal 10s are decided by rounds won.',
    ],
  },
  rang: {
    name: 'Rang',
    short: 'Rang',
    teams: true,
    all: true,
    goal: 'round',
    hukum: 'pick',
    half: true,
    rules: [
      'Everyone first gets <b>5 cards</b>. One player looks at theirs and picks <b>Hukum</b> (trump) from the suits they hold. A different player picks each game.',
      'Then <b>all the other cards</b> are dealt, and the player who picked Hukum starts.',
      'Play <b>one card</b> each. The first card sets the suit and you must follow it if you can. If you can\'t, play any card.',
      'The <b>highest Hukum</b> wins the round. With no Hukum on the table, the highest card of the opening suit wins (A high).',
      'The first to win <b>more than half of the rounds</b> wins the game: 7 of 13 with four players in teams. In singles, if nobody gets that far, most rounds wins.',
    ],
  },
  bolbachan: {
    name: 'Bol Bachan',
    short: 'Bol Bachan',
    goal: 'point',
    hukum: 'pick',
    bid: true,
    deals: [5, 6, 7, 6],
    rules: [
      'Say your number, then keep your word. The first deal is <b>5 cards</b> each, then 6, then 7, then 6, 5, 6, 7 and so on. The number of cards is also the number of rounds.',
      'Look at your cards. In turn, everyone says <b>how many rounds they will win</b>, from 0 up to the number of cards. The host says first in the first deal, then the next player in the next deal, and so on.',
      'All the numbers added together <b>can\'t equal the number of cards</b>. So the last player can\'t say the number that would make them equal.',
      'Whoever says the <b>highest number</b> picks <b>Hukum</b> (trump) from their cards and starts. If two say the same, the first one picks.',
      'Play <b>one card</b> each. The first card sets the suit and you must follow it if you can. If you can\'t, play any card.',
      'The <b>highest Hukum</b> wins the round. With no Hukum on the table, the highest card of the opening suit wins (A high).',
      'Win <b>exactly</b> what you said: <b>10 points for each round</b>. Say 2, win 2 = 20.',
      'Win more or fewer: <b>lose 2 points for each round</b> you are away from your number. Say 2, win 1 = −2. Say 2, win 4 = −4.',
      'Say <b>0</b> and win none: <b>5 points</b>. Say 0 and win some: 1 point for each, so 0 never loses points.',
      'Points add up from deal to deal until the host finishes the game. <b>Most points</b> wins; in teams, partners\' points are added together.',
    ],
  },
};
const GAME_LIST = Object.entries(GAMES).map(([id, g]) => ({ id, name: g.name, short: g.short }));
const FIRST_CARDS = 5; // seen before Hukum is picked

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
    if (p.card.suit !== suit) return;
    if (best < 0 || v(i) > v(best)) best = i;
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
  return `highest ${SUIT_NAME[leadSuit(room)]}`;
}

function canDraw(room, p) {
  if (room.step !== 'play' || room.deck.length === 0) return false;
  if (p.hand.length === 0) return true;
  const suit = leadSuit(room);
  if (!suit) return false; // the leader plays from their hand
  return !p.hand.some((c) => c.suit === suit);
}

function cardAllowed(room, p, card) {
  const suit = leadSuit(room);
  if (!suit) return true;
  if (card.suit === suit) return true;
  return !p.hand.some((c) => c.suit === suit);
}

const TURN_TIMERS = [0, 30, 60, 90, 120]; // seconds; 0 = no limit
const THEMES = ['green', 'blue', 'wood'];
const REACTIONS = ['laugh', 'clap', 'shock', 'fire', 'cry', 'hurry', 'nice', 'ohno'];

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

// ---------- Permanent tables ----------
// Their link works for ever, even after this server restarts, without a database:
// the code is worked out from a secret key that only the owner's browser keeps. So
// whoever opens the link brings the table back, and the key proves who owns it. The
// last two characters are a check, so a mistyped code isn't taken for an empty table.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const hashChars = (text, n) => [...crypto.createHash('sha256').update(text).digest().subarray(0, n)].map((b) => CODE_CHARS[b % 32]).join('');
function permanentCode(key) {
  const id = hashChars(`table:${key}`, 8);
  return id + hashChars(`check:${id}`, 2);
}
const isPermanentCode = (code) => /^[A-HJ-NP-Z2-9]{10}$/.test(code) && code.slice(8) === hashChars(`check:${code.slice(0, 8)}`, 2);
const cleanTableName = (t) => (typeof t === 'string' ? [...t.replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 24).join('').trim() : '');

// Links read "Sids-Adda-K7QM2XWPA": a name for people, then the code.
function parseLink(text) {
  const parts = (typeof text === 'string' ? text : '').trim().slice(0, 120).split('-');
  const code = parts.pop().toUpperCase();
  return { code, name: cleanTableName(parts.join(' ')) };
}

function freshRound(n) {
  return { n, played: [], done: new Set() }; // played: [{ playerId, name, card }]
}

function createRoom(code = makeCode(), name = null) {
  const room = {
    code,
    name, // permanent tables only
    hostId: null,
    players: new Map(), // playerId -> player
    order: [], // playerIds in seat order
    deck: shuffle(buildDeck(1)),
    discard: [], // cards from finished rounds
    phase: 'waiting', // 'waiting' -> 'playing' -> 'over' -> 'playing' ... or 'evening'
    gameNo: 0, // games finished tonight
    result: null, // scoreboard of the game that just finished
    evening: null, // final standings once the host ends the evening
    turnKey: '', // whose turn it is; the turn clock restarts when this changes
    turnSince: Date.now(),
    settings: { decks: 1, game: 'default', teams: false, cards: 7, theme: 'green', timer: 0 }, // cards: 0 = deal them all; timer: seconds per turn, 0 = off
    turnIndex: 0,
    log: [],
    emptySince: null,
    round: freshRound(1),
    step: 'play', // while playing: 'bid' -> 'hukum' -> 'play'
    count: 0, // cards each once all are dealt, so also the number of rounds
    bidOrder: [],
    dealNo: 0, // deals finished in this game, where a game has several
    firstId: null, // who said their number first in the latest deal
    teamWins: [0, 0], // rounds and 10s of team A and team B
    teamTens: [0, 0],
    teamTenCards: [[], []],
    trump: null, // Hukum suit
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
// for a short grace period before the game moves on without them. When fewer
// than two players are still connected, the game waits instead of playing on.
const GRACE_MS = 20 * 1000;
const humanHere = (room) => [...room.players.values()].some((p) => p.connected && !p.bot);
function present(p) {
  if (!p) return false;
  if (p.connected || Date.now() - (p.leftAt || 0) < GRACE_MS) return true;
  const { room } = p;
  if (room.phase !== 'playing') return false;
  if (!humanHere(room)) return true; // computer players don't play on by themselves
  return [...room.players.values()].filter((x) => x.connected && !x.waiting && !x.sittingOut).length < 2;
}

// In the game right now: connected (or briefly dropped), not sitting out and
// not waiting for the next deal (people who joined while a game was running).
function active(p) {
  return present(p) && !p.sittingOut && !p.waiting;
}

function connectedOrder(room) {
  return room.order.filter((id) => active(room.players.get(id)));
}

function nextHost(room) {
  return room.order.find((id) => room.players.get(id).connected && !room.players.get(id).bot) || null;
}

// Team games: seats alternate between team 0 and team 1. Teams are fixed when
// the cards are dealt, so nobody changes side if someone leaves mid-game.
// Returns Map playerId -> 0|1.
function teamsOf(room) {
  const m = new Map();
  if (!room.settings.teams) return m;
  if (room.phase === 'playing' || room.phase === 'over') {
    for (const p of room.players.values()) if (p.team === 0 || p.team === 1) m.set(p.id, p.team);
  } else connectedOrder(room).forEach((id, i) => m.set(id, i % 2));
  return m;
}

// Has a card to play, or can draw one. After a skipped turn hands are uneven, so
// someone can run out before the others: the turn must never stop with them.
function canAct(room, p) {
  return p.hand.length > 0 || room.deck.length > 0;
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
  if (room.phase !== 'playing') return;
  if (room.step !== 'play') return nextSetup(room);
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
  if (room.round.played.length > 0) return finishRound(room);
  // everyone was skipped before a card was played: start the round again
  const can = connectedOrder(room).filter((id) => room.players.get(id).hand.length || room.deck.length);
  if (!can.length) return finishGame(room);
  room.round.done.clear();
  for (let step = 1; step <= len; step++) {
    const idx = (room.turnIndex + step) % len;
    if (can.includes(room.order[idx])) {
      room.turnIndex = idx;
      return;
    }
  }
}

// Before the first round: whose turn is it to say a number, or to pick Hukum?
function nextSetup(room) {
  const seats = connectedOrder(room);
  if (!seats.length) return;
  const len = room.order.length;
  const seatAfter = (ok) => {
    for (let k = 1; k <= len; k++) {
      const idx = (room.turnIndex + k) % len;
      if (seats.includes(room.order[idx]) && ok(room.players.get(room.order[idx]))) return idx;
    }
    return -1;
  };
  if (room.step === 'bid') {
    const idx = seatAfter((p) => p.bid === null);
    if (idx >= 0) {
      room.turnIndex = idx;
      return;
    }
    room.step = 'hukum';
  }
  const bids = room.bidOrder.filter((id) => seats.includes(id)).map((id) => room.players.get(id));
  const top = bids.length ? bids.reduce((a, b) => (b.bid > a.bid ? b : a)) : null; // the first to say it wins a draw
  room.turnIndex = top ? room.order.indexOf(top.id) : Math.max(0, seatAfter(() => true));
}

// The numbers said may not add up to the number of rounds, so there is one number
// the last player can't say. Returns it, or null when any number is fine.
const saidSoFar = (room) => [...room.players.values()].reduce((n, p) => n + (p.bid || 0), 0);
function blockedNumber(room, p) {
  if (room.step !== 'bid') return null;
  if (connectedOrder(room).some((id) => id !== p.id && room.players.get(id).bid === null)) return null;
  const left = room.count - saidSoFar(room);
  return left >= 0 ? left : null;
}

// Cards each in the next deal, and who says their number first: the host in the
// first deal, then the next seat every time.
const dealSize = (room) => game(room).deals[room.dealNo % game(room).deals.length];
function firstToSay(room) {
  const from = room.firstId ? room.order.indexOf(room.firstId) + 1 : room.order.indexOf(room.hostId);
  const turns = room.order.map((_, k) => room.order[(Math.max(0, from) + k) % room.order.length]);
  return turns.find((id) => active(room.players.get(id))) || null;
}

function sayRounds(room, p, n) {
  p.bid = n;
  room.bidOrder.push(p.id);
  addLog(room, `${p.name} says ${n} round${n === 1 ? '' : 's'}`);
  nextTurn(room);
}

// Hukum is picked from the first cards; then everyone gets the rest.
function pickHukum(room, p, suit) {
  room.trump = suit;
  room.step = 'play';
  addLog(room, `👑 ${p.name} picked ${SUIT_NAME[suit]} as HUKUM`);
  io.to(room.code).emit('hukum-set', { suit, by: p.name });
  dealUpTo(room, room.count);
  room.turnIndex = room.order.indexOf(p.id);
}

function dealUpTo(room, count) {
  const players = room.order.map((id) => room.players.get(id)).filter((p) => !p.waiting && !p.sittingOut);
  for (let n = 1; n <= count; n++) {
    for (const p of players) if (p.hand.length < n && room.deck.length) p.hand.push(room.deck.pop());
  }
}

// The suit someone would choose as Hukum: the longest, then the strongest.
function bestSuit(p) {
  const worth = (suit) => p.hand.filter((c) => c.suit === suit).reduce((n, c) => n + 20 + RANK_VALUE[c.rank], 0);
  return SUITS.reduce((a, b) => (worth(b) > worth(a) ? b : a));
}

// Out of time, or skipped by the host, before the first round.
const autoNumber = (room, p) => (blockedNumber(room, p) === 1 ? 0 : 1);
function autoSetup(room, p) {
  if (room.step === 'bid') sayRounds(room, p, autoNumber(room, p));
  else pickHukum(room, p, bestSuit(p));
}

function finishRound(room) {
  const r = room.round;
  const wi = winningIndex(room);
  const win = r.played[wi];
  const winner = room.players.get(win.playerId);
  if (winner) winner.wins = (winner.wins || 0) + 1;
  room.lastRound = { n: r.n, played: r.played, winnerIdx: wi, winnerName: win.name, suit: leadSuit(room) };
  const reason = winReason(room);
  room.history.push({ n: r.n, winner: win.name, winnerId: win.playerId, card: label(win.card), played: r.played, winnerIdx: wi, suit: leadSuit(room), reason, trump: room.trump || null });
  if (room.history.length > 100) room.history.shift();
  room.discard.push(...r.played.map((x) => x.card));
  addLog(room, `🏆 ${win.name} won round ${r.n} with ${label(win.card)}`);
  const team = teamsOf(room).get(win.playerId);
  if (team !== undefined) room.teamWins[team] += 1;
  const tens = game(room).goal === 'ten' ? r.played.map((x) => x.card).filter((c) => c.rank === '10') : [];
  if (tens.length) {
    if (winner) winner.tens = (winner.tens || 0) + tens.length;
    if (team !== undefined) {
      room.teamTens[team] += tens.length;
      room.teamTenCards[team].push(...tens);
    }
    addLog(room, `🔟 ${team === undefined ? win.name : `Team ${'AB'[team]}`} captured ${tens.length} ten${tens.length > 1 ? 's' : ''}`);
  }
  io.to(room.code).emit('round-result', { n: r.n, winner: win.name, winnerId: win.playerId, card: label(win.card), played: r.played, winnerIdx: wi, suit: leadSuit(room), reason, trump: room.trump || null, team: team ?? null });

  room.round = freshRound(r.n + 1);
  if (game(room).half && (team === undefined ? winner?.wins || 0 : room.teamWins[team]) > room.count / 2) return finishGame(room);
  // After a skipped turn someone has a card too many: it isn't played.
  if (game(room).deals && r.n >= room.count) return finishGame(room);
  // The game ends by itself when the cards run out.
  const inGame = connectedOrder(room);
  if (inGame.length && inGame.every((id) => !room.players.get(id).hand.length)) return finishGame(room);
  // The winner starts the next round (or the next connected seat after them).
  const wIdx = room.order.indexOf(win.playerId);
  if (wIdx >= 0 && active(winner) && canAct(room, winner)) room.turnIndex = wIdx;
  else {
    room.turnIndex = wIdx >= 0 ? wIdx : 0;
    nextTurn(room);
  }
}

// Work out who won, add it to tonight's score and show everyone the scoreboard.
function finishGame(room) {
  const g = game(room);
  if (g.deals) return finishDeal(room);
  const all = room.order.map((id) => room.players.get(id));
  const dealt = all.filter((p) => !p.waiting && !p.sittingOut);
  const total = (tens, wins) => (g.goal === 'ten' ? tens || 0 : wins || 0);
  let winners;
  let teams = null;
  if (room.settings.teams) {
    const [a, b] = [0, 1].map((t) => total(room.teamTens[t], room.teamWins[t]));
    const winner = a > b ? 0 : b > a ? 1 : -1;
    teams = { totals: [a, b], winner };
    winners = dealt.filter((p) => p.team === winner);
  } else {
    // equal 10s are decided by rounds won
    const rank = (p) => total(p.tens, p.wins) + (g.goal === 'ten' ? (p.wins || 0) / 1000 : 0);
    const top = Math.max(...dealt.map(rank));
    winners = dealt.some((p) => p.wins) ? dealt.filter((p) => rank(p) === top) : [];
  }
  room.gameNo += 1;
  for (const p of winners) p.tonight = (p.tonight || 0) + 1;
  // null: wasn't in this game
  const score = (p) => (!dealt.includes(p) ? null : teams ? teams.totals[p.team] ?? 0 : total(p.tens, p.wins));
  room.result = {
    no: room.gameNo,
    game: g.name,
    goal: g.goal,
    winners: winners.map((p) => p.id),
    teams,
    rows: all
      .map((p) => ({ id: p.id, name: p.name, score: score(p), team: teams ? p.team ?? null : null, tonight: p.tonight || 0 }))
      .sort((x, y) => (y.score ?? -1e9) - (x.score ?? -1e9) || winners.some((p) => p.id === y.id) - winners.some((p) => p.id === x.id) || y.tonight - x.tonight),
  };
  const names = winners.map((p) => p.name).join(' + ');
  addLog(room, !names ? `Game ${room.gameNo} is a tie` : `🏆 ${names} won game ${room.gameNo}`);
  room.phase = 'over';
  const { teamTenCards, teamWins } = room; // still shown while the last round is swept up
  collectAll(room);
  Object.assign(room, { teamTenCards, teamWins });
}

// ---------- Games of several deals (Bol Bachan) ----------
// Exactly the number said: 10 a round, or 5 for a correct 0. Otherwise 2 less for
// every round away from it, except that 0 never loses points.
function points(bid, wins) {
  if (bid === null) return 0; // was away and never said a number
  if (wins === bid) return bid ? bid * 10 : 5;
  return bid ? -2 * Math.abs(wins - bid) : wins;
}

function finishDeal(room) {
  for (const p of room.players.values()) {
    if (p.waiting || p.sittingOut) p.dealPoints = null;
    else {
      p.dealPoints = points(p.bid, p.wins || 0);
      p.points = (p.points || 0) + p.dealPoints;
      addLog(room, `${p.name} said ${p.bid ?? 'nothing'}, won ${p.wins || 0}: ${p.dealPoints} points, ${p.points} in all`);
    }
  }
  room.dealNo += 1;
  showStandings(room, true);
}

// The host is done with this game: whoever has the most points wins it.
function finishMatch(room) {
  room.gameNo += 1;
  showStandings(room, false);
  const names = room.result.winners.map((id) => room.players.get(id).name).join(' + ');
  addLog(room, !names ? `Game ${room.gameNo} is a tie` : `🏆 ${names} won game ${room.gameNo}`);
}

// more: another deal follows, so this shows who leads rather than who won.
function showStandings(room, more) {
  const all = room.order.map((id) => room.players.get(id));
  const scored = all.filter((p) => Number.isInteger(p.points)); // played at least one deal
  let teams = null;
  let winners;
  if (room.settings.teams) {
    const [a, b] = [0, 1].map((t) => scored.filter((p) => p.team === t).reduce((n, p) => n + p.points, 0));
    teams = { totals: [a, b], winner: a > b ? 0 : b > a ? 1 : -1 };
    winners = scored.filter((p) => p.team === teams.winner);
  } else {
    const top = Math.max(...scored.map((p) => p.points));
    winners = scored.filter((p) => p.points === top);
  }
  if (!more) for (const p of winners) p.tonight = (p.tonight || 0) + 1;
  room.result = {
    no: room.gameNo,
    game: game(room).name,
    goal: 'point',
    more,
    deal: room.dealNo,
    winners: winners.map((p) => p.id),
    teams,
    rows: all
      .map((p) => ({ id: p.id, name: p.name, score: p.points ?? null, deal: p.dealPoints ?? null, bid: p.bid ?? null, wins: p.wins || 0, team: teams ? p.team ?? null : null, tonight: p.tonight || 0 }))
      .sort((x, y) => (y.score ?? -1e9) - (x.score ?? -1e9) || y.tonight - x.tonight),
  };
  room.phase = 'over';
  collectAll(room);
}

// After someone disconnects or reconnects: if the round was waiting only on
// players who are gone, score it; if the turn sits with someone offline, move on.
function recheck(room) {
  if (!room.order.length || room.phase !== 'playing') return;
  room.turnIndex %= room.order.length;
  if (room.round.played.length > 0 && pending(room).length === 0) return finishRound(room);
  const p = room.players.get(currentTurnId(room));
  if (!active(p) || !canAct(room, p)) nextTurn(room);
}

function publicState(room, viewerId) {
  const me = room.players.get(viewerId);
  const teams = teamsOf(room);
  const playing = room.phase === 'playing';
  return {
    code: room.code,
    table: room.name ? { name: room.name, mine: !!me?.owner } : null, // permanent tables
    hostId: room.hostId,
    you: viewerId,
    phase: room.phase,
    gameNo: room.gameNo,
    result: room.phase === 'over' ? room.result : null,
    evening: room.phase === 'evening' ? room.evening : null,
    turnId: playing ? currentTurnId(room) : null,
    turnAge: Date.now() - room.turnSince,
    settings: room.settings,
    game: { id: room.settings.game, ...game(room), teams: room.settings.teams },
    step: room.step,
    count: room.count,
    said: saidSoFar(room),
    blocked: me && playing && currentTurnId(room) === me.id ? blockedNumber(room, me) : null,
    nextDeal: game(room).deals && !playing ? { cards: dealSize(room), firstId: firstToSay(room) } : null,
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
    teamWins: room.teamWins,
    teamTenCards: room.teamTenCards,
    trump: game(room).hukum ? room.trump : null,
    canDraw: me && playing ? currentTurnId(room) === me.id && canDraw(room, me) : false,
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
        bot: !!p.bot,
        cardCount: p.hand.length,
        wins: p.wins || 0,
        tens: p.tens || 0,
        bid: p.bid ?? null,
        points: p.points ?? null,
        tonight: p.tonight || 0,
        sittingOut: !!p.sittingOut,
        waiting: !!p.waiting,
        team: teams.has(p.id) ? teams.get(p.id) : null,
        revealed: p.revealed ? p.hand : null,
        media: p.media,
      };
    }),
  };
}

// The host can set a time limit for each turn. When it runs out, the lowest card
// that may be played is played for that player, so nobody ends up with extra cards.
const ROUND_PAUSE_MS = 1800;
function armTurnTimer(room) {
  clearTimeout(room.turnTimer);
  if (room.phase !== 'playing' || !room.settings.timer) return;
  const key = room.turnKey;
  // half a second extra, so a card played at the last moment still arrives in time
  const left = room.turnSince + room.settings.timer * 1000 + 500 - Date.now();
  room.turnTimer = setTimeout(safely('the turn timer', () => {
    if (rooms.get(room.code) !== room || room.phase !== 'playing' || room.turnKey !== key) return;
    const p = room.players.get(currentTurnId(room));
    if (!p) return;
    const card = p.hand.filter((c) => cardAllowed(room, p, c)).sort((a, b) => RANK_VALUE[a.rank] - RANK_VALUE[b.rank])[0];
    addLog(room, `⏱ ${p.name} ran out of time`);
    io.to(room.code).emit('time-up', { playerId: p.id, name: p.name, said: room.step === 'bid' ? autoNumber(room, p) : null });
    if (room.step !== 'play') autoSetup(room, p);
    else if (card) playCard(room, p, card);
    else {
      room.round.done.add(p.id);
      nextTurn(room);
    }
    broadcast(room);
  }), Math.max(0, left));
}

// ---------- Computer players ----------
// They only look at what a person in their seat could see: their own hand, the
// cards on the table and the Hukum suit.
const BOT_NAMES = ['Raja', 'Rani', 'Joker'];
const MAX_BOTS = BOT_NAMES.length;
const botsIn = (room) => [...room.players.values()].filter((p) => p.bot);

function addBot(room) {
  const taken = botsIn(room).map((p) => p.name);
  const p = {
    id: crypto.randomUUID(),
    room,
    bot: true,
    name: BOT_NAMES.find((n) => !taken.includes(n)),
    tonight: 0,
    waiting: false,
    socketId: null,
    connected: true,
    hand: [],
    revealed: false,
    media: { mic: false, cam: false },
  };
  room.players.set(p.id, p);
  room.order.push(p.id);
  addLog(room, `${p.name} (computer) joined`);
}

// How many rounds a computer player thinks it can win, from its first cards.
function botRounds(room, p) {
  const players = connectedOrder(room).length;
  const high = p.hand.reduce((n, c) => n + ({ A: 1, K: 0.7, Q: 0.4, J: 0.2 }[c.rank] || 0), 0);
  const longest = Math.max(...SUITS.map((s) => p.hand.filter((c) => c.suit === s).length));
  const guess = high * Math.min(2, 4 / players) + ((room.count - p.hand.length) / players) * 0.85 + Math.max(0, longest - 2) * 0.5;
  const n = Math.min(room.count, Math.max(0, Math.round(guess)));
  if (n !== blockedNumber(room, p)) return n;
  return n === 0 || (guess > n && n < room.count) ? n + 1 : n - 1; // the nearest number that's allowed
}

function botCard(room, p) {
  const { teams } = room.settings;
  const { all, goal, deals } = game(room);
  const tens = goal === 'ten';
  const { played } = room.round;
  const { trump } = room;
  const v = (c) => RANK_VALUE[c.rank];
  // What a card is worth keeping: Hukum, and 10s where they count.
  const cost = (c) => v(c) + (tens && c.rank === '10' ? 50 : 0) + (trump && c.suit === trump ? 100 : 0);
  const by = (f) => (a, b) => f(a) - f(b);
  const hand = p.hand.filter((c) => cardAllowed(room, p, c)).sort(by(cost));
  const cheapest = hand[0];
  const count = (suit) => p.hand.filter((c) => c.suit === suit).length;
  const lead = leadSuit(room);
  const enough = deals && p.bid !== null && p.wins >= p.bid; // has its number: try not to win more

  if (!lead) {
    if (enough) return cheapest;
    const strong = hand.filter((c) => !(tens && c.rank === '10') && c.suit !== trump).sort((a, b) => v(b) - v(a) || count(b.suit) - count(a.suit));
    return strong[0] && (!all || v(strong[0]) >= 13) ? strong[0] : cheapest;
  }

  const winning = played[winningIndex(room)];
  const best = winning.card;
  const last = pending(room).length === 1;
  const setsHukum = game(room).hukum === 'offsuit' && !trump && hand[0].suit !== lead;
  const beats = hand.filter((c) => {
    if (setsHukum) return true;
    if (c.suit === best.suit) return v(c) > v(best);
    return !!trump && c.suit === trump;
  });
  if (enough) {
    const safe = hand.filter((c) => !beats.includes(c));
    if (safe.length) return safe.at(-1);
    return last ? beats.at(-1) : beats[0];
  }
  const ten = tens && hand.find((c) => c.rank === '10' && (!trump || c.suit !== trump));

  if (teams && !deals && room.players.get(winning.playerId)?.team === p.team) {
    // Partner is winning: hand over a 10 if that looks safe, otherwise save cards.
    return ten && (last || v(best) === 14) ? ten : cheapest;
  }
  if (!beats.length) return cheapest;
  if (last) return (tens && beats.find((c) => c.rank === '10')) || beats[0];
  if (setsHukum) return [...hand].sort((a, b) => count(b.suit) - count(a.suit) || cost(a) - cost(b))[0];
  if (hand[0].suit !== lead) {
    const worth = !tens || played.some((x) => x.card.rank === '10') || played.length >= pending(room).length;
    return worth ? beats[0] : cheapest; // cut with a small Hukum
  }
  const top = beats.filter((c) => !(tens && c.rank === '10')).at(-1);
  return top && v(top) >= 12 ? top : cheapest;
}

function botMove(room, p) {
  if (room.step === 'bid') return sayRounds(room, p, botRounds(room, p));
  if (room.step === 'hukum') return pickHukum(room, p, bestSuit(p));
  // Can't follow: try the deck once, then throw something away.
  const cantFollow = leadSuit(room) && !p.hand.some((c) => c.suit === leadSuit(room));
  if (p.botDrawKey !== room.turnKey) {
    p.botDrawKey = room.turnKey;
    p.botDraws = 0;
  }
  if (canDraw(room, p) && (!p.hand.length || (cantFollow && p.botDraws < 1))) {
    p.botDraws += 1;
    return drawCard(room, p);
  }
  return playCard(room, p, botCard(room, p));
}

// Play for a computer player after a short, human-looking pause.
function armBot(room) {
  const p = room.phase === 'playing' ? room.players.get(currentTurnId(room)) : null;
  const key = p?.bot && humanHere(room) ? `${room.turnKey}:${p.hand.length}` : '';
  if (key === room.botKey) return; // already thinking about this move
  clearTimeout(room.botTimer);
  room.botKey = key;
  if (!key) return;
  const pause = Math.max(0, room.turnSince - Date.now()) + 800 + crypto.randomInt(700);
  room.botTimer = setTimeout(safely('a computer player', () => {
    room.botKey = '';
    if (rooms.get(room.code) !== room || room.phase !== 'playing' || currentTurnId(room) !== p.id || !canAct(room, p)) return;
    botMove(room, p);
    broadcast(room);
  }), pause);
}

function drawCard(room, player) {
  player.hand.push(room.deck.pop());
  room.turnSince = Date.now(); // still busy: restart the turn clock
  addLog(room, `${player.name} drew a card from the deck`);
}

// Put an allowed card on the table and move the turn on.
function playCard(room, player, card) {
  const opening = room.round.played.length === 0;
  const lead = leadSuit(room);
  player.hand.splice(player.hand.indexOf(card), 1);
  if (game(room).hukum === 'offsuit' && !room.trump && lead && card.suit !== lead) {
    room.trump = card.suit;
    addLog(room, `👑 ${player.name} had no ${SUIT_NAME[lead]} and played ${label(card)}: ${SUIT_NAME[card.suit]} is now HUKUM for this game`);
    io.to(room.code).emit('hukum-set', { suit: card.suit, by: player.name });
  }
  room.round.played.push({ playerId: player.id, name: player.name, card });
  room.round.done.add(player.id);
  addLog(room, opening ? `${player.name} opened round ${room.round.n} with ${label(card)}` : `${player.name} played ${label(card)}`);
  nextTurn(room);
}

function broadcast(room) {
  const key = `${room.phase}:${room.gameNo}:${room.step}:${room.round.n}:${currentTurnId(room)}`;
  if (key !== room.turnKey) {
    // The clock waits while the last round is swept off the table, or Hukum is shown.
    const pause = room.phase === 'playing' && room.step === 'play' && (room.round.n > 1 || room.trump) && !room.round.played.length ? ROUND_PAUSE_MS : 0;
    room.turnKey = key;
    room.turnSince = Date.now() + pause;
  }
  armTurnTimer(room);
  armBot(room);
  for (const p of room.players.values()) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', publicState(room, p.id));
  }
}

function collectAll(room, packs = room.settings.decks) {
  room.deck = shuffle(buildDeck(packs));
  room.discard = [];
  room.round = freshRound(room.round.n);
  room.lastRound = null;
  room.step = 'play';
  room.bidOrder = [];
  room.teamWins = [0, 0];
  room.teamTens = [0, 0];
  room.teamTenCards = [[], []];
  room.trump = null;
  for (const p of room.players.values()) {
    p.hand = [];
    p.revealed = false;
  }
  room.turnIndex = firstSeatIndex(room);
}

// Every minute: forget rooms nobody has been in for 30 minutes (a permanent table
// comes back when someone opens its link), and clear the seats of people who left a
// table long ago without saying so.
const AWAY_MS = 30 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.emptySince && now - room.emptySince > AWAY_MS) {
      clearTimeout(room.turnTimer);
      clearTimeout(room.botTimer);
      rooms.delete(code);
    } else if (room.phase !== 'playing' && humanHere(room)) {
      const gone = [...room.players.values()].filter((p) => !p.connected && now - (p.leftAt || 0) > AWAY_MS);
      for (const p of gone) dropSeat(room, p);
      if (gone.length) broadcast(room);
    }
  }
}, 60 * 1000).unref();

// Take someone's seat away.
function dropSeat(room, p) {
  if (room.firstId === p.id) room.firstId = room.order.at(room.order.indexOf(p.id) - 1); // the seat after them is next
  room.players.delete(p.id);
  room.order = room.order.filter((id) => id !== p.id);
  room.round.done.delete(p.id);
  if (room.hostId === p.id) room.hostId = nextHost(room) || room.hostId;
}

// What the host chose. Only values that make sense are taken over.
function applySettings(room, { game: id, teams, decks, cards, timer, theme } = {}) {
  const set = room.settings;
  const within = (v, lo, hi, old) => (Number.isInteger(v) ? Math.min(Math.max(v, lo), hi) : old);
  if (typeof id === 'string' && Object.hasOwn(GAMES, id)) set.game = id;
  if (typeof teams === 'boolean') set.teams = teams;
  set.decks = within(decks, 1, 4, set.decks);
  set.cards = within(cards, 0, 52, set.cards);
  if (TURN_TIMERS.includes(timer)) set.timer = timer;
  if (THEMES.includes(theme)) set.theme = theme;
}

// ---------- Sockets ----------
const safely = (what, fn) => (...args) => {
  try {
    fn(...args);
  } catch (e) {
    console.error(`Problem with ${what}:`, e);
  }
};
io.on('connection', (socket) => {
  let room = null;
  let player = null;
  let reactions = []; // when this player last reacted

  const fail = (msg) => socket.emit('error-msg', msg);
  const isHost = () => room && player && room.hostId === player.id;

  // One bad message must never stop the server, and with it everyone's table. A
  // window that lost its seat to a newer one is ignored.
  const on = (event, fn) => socket.on(event, safely(event, (...args) => {
    if (player && player.socketId !== socket.id && event !== 'join' && event !== 'disconnect') return;
    fn(...args);
  }));

  // code: from a link, or nothing for a new table. For permanent tables, key is the
  // owner's secret, and settings are what this browser saw last time, used when the
  // table has to be set up again.
  on('join', (msg, ack) => {
    if (typeof ack !== 'function') return;
    const { code, name: typed, playerId, key, tableName, settings } = msg && typeof msg === 'object' ? msg : {};
    const name = String(typed || '').trim().slice(0, 20);
    if (!name) return ack({ error: 'Enter your name' });
    if (room && room.players.has(player?.id)) return ack({ error: 'You are already at a table' });

    const owned = typeof key === 'string' && /^[0-9a-f]{32}$/.test(key) ? permanentCode(key) : null;
    const link = parseLink(code || owned || '');
    const owner = !!owned && owned === link.code;
    let fresh = false;
    room = null;
    if (link.code) {
      room = rooms.get(link.code) || null;
      if (!room && isPermanentCode(link.code)) {
        room = createRoom(link.code, cleanTableName(tableName) || link.name || 'Card table');
        if (settings && typeof settings === 'object') applySettings(room, settings);
        fresh = true;
      }
      if (!room) return ack({ error: 'Room not found. Check the code.' });
    } else {
      room = createRoom();
      fresh = true;
    }
    if (owner && cleanTableName(tableName)) room.name = cleanTableName(tableName);

    // Back again? Known by id, or between games by name: links opened inside a chat
    // app don't share anything with the normal browser.
    const byId = typeof playerId === 'string' ? room.players.get(playerId) : null;
    const byName = room.phase === 'playing' ? null : [...room.players.values()].find((p) => !p.connected && !present(p) && p.name.toLowerCase() === name.toLowerCase());
    const existing = byId || byName;
    if (existing && !existing.bot) {
      player = existing;
      if (player.connected && player.socketId !== socket.id) {
        // the same person in a second window: the newest one plays
        io.to(player.socketId).emit('moved');
        io.to(room.code).emit('rtc-leave', { socketId: player.socketId });
        io.sockets.sockets.get(player.socketId)?.leave(room.code);
        player.media = { mic: false, cam: false };
      }
      player.name = name;
      player.socketId = socket.id;
      player.connected = true;
      addLog(room, `${name} reconnected`);
    } else {
      if (room.order.length >= 12 && room.phase !== 'playing') {
        const gone = [...room.players.values()].filter((p) => !present(p)).sort((a, b) => a.leftAt - b.leftAt)[0];
        if (gone) dropSeat(room, gone);
      }
      if (room.order.length >= 12) return ack({ error: 'Room is full (12 players max)' });
      player = {
        id: crypto.randomUUID(),
        room,
        name,
        tonight: 0,
        waiting: room.phase === 'playing', // dealt in on the next game
        socketId: socket.id,
        connected: true,
        hand: [],
        revealed: false,
        media: { mic: false, cam: false },
      };
      room.players.set(player.id, player);
      room.order.push(player.id);
      addLog(room, `${name} joined`);
      io.to(room.code).emit('player-joined', { name });
    }
    // At a permanent table the owner is host whenever they sit down. Until then it's
    // whoever came first, so friends can play without them.
    const host = room.players.get(room.hostId);
    if (!host || (owner && (!player.owner || !host.connected))) room.hostId = player.id;
    player.owner = owner;
    room.emptySince = null;
    recheck(room); // e.g. the turn was sitting with someone offline

    socket.join(room.code);
    ack({ ok: true, code: room.code, playerId: player.id, name: room.name, fresh });
    broadcast(room);
  });

  on('rename-table', ({ name } = {}) => {
    if (!room?.name || !player?.owner) return fail('Only the owner can rename this table');
    const next = cleanTableName(name);
    if (!next || next === room.name) return;
    room.name = next;
    addLog(room, `${player.name} named this table “${next}”`);
    broadcast(room);
  });

  // ---- Host controls ----
  // One tap starts a game: collect every card, shuffle and deal.
  on('start-game', () => {
    if (!isHost()) return fail('Only the host can deal');
    if (room.phase === 'playing') return fail('A game is already running');
    const g = game(room);
    for (const p of room.players.values()) p.waiting = false;
    const seats = connectedOrder(room);
    if (seats.length < 2) return fail('You need at least 2 players. Send the invite link to a friend.');
    const { teams } = room.settings;
    if (teams && seats.length % 2) {
      return fail(`Teams need an even number of players (${seats.length} now). Add a computer player, choose Singles, or tap someone's picture and pick Sit out.`);
    }
    if (g.deals && !(room.phase === 'over' && room.result?.more)) resetPoints(); // a new game, not the next deal
    // enough packs for the biggest deal, however many are playing
    collectAll(room, g.deals ? Math.max(room.settings.decks, Math.ceil((seats.length * Math.max(...g.deals)) / 52)) : undefined);
    if (g.all) {
      // everyone needs the same number of cards: leave out a few of the lowest if necessary
      for (let extra = room.deck.length % seats.length; extra > 0; extra--) {
        const low = Math.min(...room.deck.map((c) => RANK_VALUE[c.rank]));
        room.deck.splice(room.deck.findIndex((c) => RANK_VALUE[c.rank] === low), 1);
      }
    }
    const most = Math.floor(room.deck.length / seats.length);
    const count = g.deals ? dealSize(room) : g.all || !room.settings.cards ? most : Math.min(room.settings.cards, most);
    for (const p of room.players.values()) {
      p.wins = 0;
      p.tens = 0;
      p.bid = null;
      p.waiting = !seats.includes(p.id);
      p.team = teams && !p.waiting ? seats.indexOf(p.id) % 2 : null;
    }
    room.count = count;
    room.step = g.bid ? 'bid' : g.hukum === 'pick' ? 'hukum' : 'play';
    dealUpTo(room, room.step === 'play' || g.deals ? count : Math.min(FIRST_CARDS, count));
    if (g.deals) room.deck = []; // the rest is left out: nobody draws
    room.history = [];
    room.round = freshRound(1);
    room.result = null;
    room.evening = null;
    room.phase = 'playing';
    if (g.deals) room.firstId = firstToSay(room);
    // where Hukum is picked, a different player goes first each game
    room.turnIndex = g.deals ? room.order.indexOf(room.firstId) : room.step === 'play' ? firstSeatIndex(room) : room.order.indexOf(seats[room.gameNo % seats.length]);
    room.turnKey = '';
    addLog(room, `${player.name} dealt ${count} card${count > 1 ? 's' : ''} to each of ${seats.length} players (${g.name}, ${teams ? 'teams' : 'singles'})`);
    broadcast(room);
  });

  // Stop the game early. Rounds already played count, so everyone sees the scoreboard.
  on('end-match', () => {
    if (!isHost()) return fail('Only the host can end the game');
    if (room.phase !== 'playing') return;
    addLog(room, `🏁 ${player.name} ended the game`);
    stopEarly();
    broadcast(room);
  });

  // What was already played counts. A deal that isn't finished doesn't.
  function stopEarly() {
    if (game(room).deals ? !room.dealNo : !room.history.length) backToWaiting();
    else if (game(room).deals) finishMatch(room);
    else finishGame(room);
  }

  // Between two deals: no more deals, show who won.
  on('finish-match', () => {
    if (!isHost()) return fail('Only the host can finish the game');
    if (room.phase !== 'over' || !room.result?.more) return;
    finishMatch(room);
    broadcast(room);
  });

  function resetPoints() {
    room.dealNo = 0;
    room.firstId = null;
    for (const p of room.players.values()) {
      p.points = null;
      p.dealPoints = null;
    }
  }

  function backToWaiting() {
    resetPoints();
    room.phase = 'waiting';
    room.result = null;
    room.evening = null;
    for (const p of room.players.values()) {
      p.waiting = false;
      p.wins = 0;
      p.tens = 0;
      p.bid = null;
      p.team = null;
    }
    room.history = [];
    collectAll(room);
    room.round = freshRound(1);
  }

  on('choose-game', () => {
    if (!isHost() || room.phase === 'playing') return;
    backToWaiting();
    broadcast(room);
  });

  // Crown one winner for the whole evening.
  on('end-evening', () => {
    if (!isHost()) return fail('Only the host can end the evening');
    if (room.phase !== 'over') return;
    if (room.result.more) finishMatch(room);
    const rows = room.order
      .map((id) => room.players.get(id))
      .map((p) => ({ id: p.id, name: p.name, tonight: p.tonight || 0 }))
      .sort((a, b) => b.tonight - a.tonight);
    const top = rows[0]?.tonight || 0;
    room.evening = { games: room.gameNo, rows, winners: top ? rows.filter((r) => r.tonight === top).map((r) => r.id) : [] };
    room.phase = 'evening';
    addLog(room, `${player.name} ended the evening after ${room.gameNo} game${room.gameNo === 1 ? '' : 's'}`);
    broadcast(room);
  });

  on('new-evening', () => {
    if (!isHost() || room.phase !== 'evening') return;
    for (const p of room.players.values()) p.tonight = 0;
    room.gameNo = 0;
    backToWaiting();
    broadcast(room);
  });

  // Packs and cards each, between games. cards: 0 = share out the whole deck.
  on('set-options', ({ decks, cards, timer } = {}) => {
    if (!isHost()) return fail('Only the host can change this');
    if (room.phase === 'playing') return fail('End the game first to change this');
    applySettings(room, { decks, cards, timer });
    broadcast(room);
  });

  // Computer players join or leave between games.
  on('set-bots', ({ count } = {}) => {
    if (!isHost()) return fail('Only the host can add computer players');
    if (room.phase === 'playing') return fail('End the game first to change this');
    if (!Number.isInteger(count) || count < 0 || count > MAX_BOTS) return;
    while (botsIn(room).length < count) {
      if (room.order.length >= 12) {
        fail('The table is full (12 players max)');
        break;
      }
      addBot(room);
    }
    while (botsIn(room).length > count) {
      const p = botsIn(room).at(-1);
      removePlayer(p);
      addLog(room, `${p.name} (computer) left`);
    }
    broadcast(room);
  });

  on('set-game', ({ game: id } = {}) => {
    if (!isHost()) return fail('Only the host can choose the game');
    if (!Object.hasOwn(GAMES, id) || id === room.settings.game) return;
    if (room.phase === 'playing') return fail('End the game first to choose another one');
    room.settings.game = id;
    setTeams(!!GAMES[id].teams);
    addLog(room, `🎴 ${player.name} chose ${GAMES[id].name}`);
    broadcast(room);
  });

  function setTeams(on) {
    room.settings.teams = on;
    if (!on) for (const p of room.players.values()) p.sittingOut = false;
    backToWaiting();
  }
  on('set-teams', ({ on } = {}) => {
    if (!isHost()) return fail('Only the host can choose this');
    if (typeof on !== 'boolean' || on === room.settings.teams) return;
    if (room.phase === 'playing') return fail('End the game first to change this');
    setTeams(on);
    addLog(room, `${player.name} chose ${on ? 'teams' : 'singles'}`);
    broadcast(room);
  });

  // Before the first round: say how many rounds you'll win, pick Hukum.
  on('say-rounds', ({ n } = {}) => {
    if (!room || !player || !myTurnOk() || room.step !== 'bid') return;
    if (!Number.isInteger(n) || n < 0 || n > room.count) return fail(`Say a number from 0 to ${room.count}`);
    if (n === blockedNumber(room, player)) return fail(`You can’t say ${n}: all the numbers together would be exactly ${room.count}`);
    sayRounds(room, player, n);
    broadcast(room);
  });
  on('pick-hukum', ({ suit } = {}) => {
    if (!room || !player || !myTurnOk() || room.step !== 'hukum') return;
    if (!player.hand.some((c) => c.suit === suit)) return fail('Pick a suit you are holding');
    pickHukum(room, player, suit);
    broadcast(room);
  });

  on('set-theme', ({ theme } = {}) => {
    if (!isHost()) return fail('Only the host can change the table');
    if (!THEMES.includes(theme)) return;
    room.settings.theme = theme;
    broadcast(room);
  });

  on('refill-deck', () => {
    if (!isHost()) return fail('Only the host can do that');
    if (game(room).all || game(room).deals) return fail('Played cards stay out in this game');
    if (!room.discard.length) return fail('No played cards to put back yet');
    const n = room.discard.length;
    room.deck.push(...room.discard);
    room.discard = [];
    shuffle(room.deck);
    addLog(room, `${player.name} shuffled ${n} played cards back into the deck`);
    broadcast(room);
  });

  on('set-turn', ({ playerId }) => {
    if (!isHost()) return fail('Only the host can set the turn');
    if (room.phase !== 'playing') return;
    if (room.step !== 'play') return fail('Wait until Hukum is picked');
    if (room.round.played.length) return fail('You can only choose who starts before the first card of a round');
    const idx = room.order.indexOf(playerId);
    if (idx >= 0 && room.players.get(playerId).connected && active(room.players.get(playerId))) {
      room.turnIndex = idx;
      addLog(room, `${room.players.get(playerId).name} will start round ${room.round.n}`);
    }
    broadcast(room);
  });

  on('skip-turn', () => {
    if (!isHost()) return fail('Only the host can skip a turn');
    if (room.phase !== 'playing') return;
    const id = currentTurnId(room);
    const p = room.players.get(id);
    if (!p) return;
    addLog(room, `${player.name} skipped ${p.name}'s turn`);
    if (room.step !== 'play') autoSetup(room, p);
    else {
      room.round.done.add(id);
      nextTurn(room);
    }
    broadcast(room);
  });

  // Swap with the next (dir 1) or previous (dir -1) seat, going round the table.
  on('move-seat', ({ playerId, dir }) => {
    if (!isHost()) return;
    if (room.phase === 'playing') return fail('Change seats between games');
    const len = room.order.length;
    const i = room.order.indexOf(playerId);
    if (i < 0 || len < 2) return;
    const j = (i + (dir < 0 ? -1 : 1) + len) % len;
    [room.order[i], room.order[j]] = [room.order[j], room.order[i]];
    broadcast(room);
  });

  on('sit-out', ({ playerId }) => {
    if (!isHost()) return fail('Only the host can choose who sits out');
    const p = room.players.get(playerId);
    if (!p) return;
    if (room.phase === 'playing') return fail('Change who sits out between games');
    p.sittingOut = !p.sittingOut;
    addLog(room, p.sittingOut ? `🪑 ${p.name} sits out the next game` : `${p.name} is back in the game`);
    broadcast(room);
  });

  on('make-host', ({ playerId }) => {
    if (!isHost() || !room.players.get(playerId) || room.players.get(playerId).bot) return;
    room.hostId = playerId;
    addLog(room, `${room.players.get(playerId).name} is now the host`);
    broadcast(room);
  });

  function removePlayer(p) {
    if (!room.players.has(p.id)) return;
    const turnId = currentTurnId(room);
    const oldIdx = room.turnIndex;
    if (!game(room).deals) room.deck.unshift(...p.hand); // cards go to the bottom of the deck
    dropSeat(room, p);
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
    // one player can't play on alone
    const left = room.order.filter((id) => !room.players.get(id).waiting && !room.players.get(id).sittingOut);
    if (room.phase === 'playing' && left.length < 2) {
      stopEarly();
    }
  }

  on('kick', ({ playerId }) => {
    if (!isHost() || playerId === player.id) return;
    const p = room.players.get(playerId);
    if (!p) return;
    if (p.socketId) {
      io.to(p.socketId).emit('kicked');
      io.sockets.sockets.get(p.socketId)?.leave(room.code);
    }
    if (p.socketId) io.to(room.code).emit('rtc-leave', { socketId: p.socketId });
    removePlayer(p);
    addLog(room, `${p.name} was removed`);
    broadcast(room);
  });

  // ---- Player actions ----
  const myTurnOk = () => {
    if (room.phase !== 'playing') return false;
    if (currentTurnId(room) !== player.id) {
      fail("It's not your turn");
      return false;
    }
    return true;
  };

  on('draw', () => {
    if (!room || !player) return;
    if (!myTurnOk()) return;
    if (room.step !== 'play') return fail('Hukum has to be picked first');
    if (room.deck.length === 0) return fail('The deck is empty');
    if (!canDraw(room, player)) {
      const suit = leadSuit(room);
      return fail(suit ? `You have ${SUIT_NAME[suit]} cards, so you must play one. Drawing is only for when you have none.` : 'You start this round: play any card from your hand.');
    }
    drawCard(room, player);
    broadcast(room);
  });

  on('play', ({ cardIds }) => {
    if (!room || !player) return;
    if (!myTurnOk()) return;
    if (room.step !== 'play') return fail('Hukum has to be picked first');
    const id = Array.isArray(cardIds) ? cardIds[0] : cardIds;
    const i = player.hand.findIndex((c) => c.id === id);
    if (i < 0) return;
    const card = player.hand[i];
    if (!cardAllowed(room, player, card)) {
      return fail(`You must follow the opening suit: play a ${SUIT_NAME[leadSuit(room)]} card.`);
    }
    playCard(room, player, card);
    broadcast(room);
  });

  on('give', ({ cardIds, to }) => {
    if (!room || !player || room.phase !== 'playing') return;
    const target = room.players.get(to);
    if (!target || target.id === player.id) return;
    if (game(room).deals) return fail('Cards can’t be given away in this game');
    if (room.step !== 'play') return fail('Hukum has to be picked first');
    if (target.waiting || target.sittingOut) return fail(`${target.name} isn't in this game`);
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
    recheck(room); // they may have given away their last card on their own turn
    broadcast(room);
  });

  // Quick reactions: at most 4 in any 8 seconds each.
  on('react', ({ key } = {}) => {
    if (!room || !player || !room.players.has(player.id) || !REACTIONS.includes(key)) return;
    const now = Date.now();
    reactions = reactions.filter((t) => now - t < 8000);
    if (reactions.length >= 4) return fail('Easy! Wait a moment before the next one.');
    reactions.push(now);
    io.to(room.code).emit('reaction', { playerId: player.id, key });
  });

  on('rename', ({ name } = {}) => {
    if (!room || !player) return;
    const next = String(name || '').trim().slice(0, 20);
    if (!next || next === player.name) return;
    addLog(room, `${player.name} is now called ${next}`);
    player.name = next;
    broadcast(room);
  });

  on('reveal', ({ on }) => {
    if (!room || !player) return;
    player.revealed = !!on;
    addLog(room, `${player.name} ${on ? 'revealed' : 'hid'} their hand`);
    broadcast(room);
  });

  on('media', ({ mic, cam }) => {
    if (!room || !player) return;
    player.media = { mic: !!mic, cam: !!cam };
    broadcast(room);
  });

  // ---- WebRTC signalling (voice / video) ----
  on('rtc-hello', () => {
    if (!room) return;
    const others = [...room.players.values()]
      .filter((p) => p.connected && p.socketId && p.socketId !== socket.id)
      .map((p) => p.socketId);
    socket.emit('rtc-peers', { peers: others });
  });

  on('rtc-signal', ({ to, data }) => {
    if (!room) return;
    const target = [...room.players.values()].find((p) => p.socketId === to);
    if (!target) return;
    io.to(to).emit('rtc-signal', { from: socket.id, data });
  });

  on('leave', () => {
    if (!room || !player) return;
    if (!room.players.has(player.id)) { // already removed by the host
      room = null;
      player = null;
      return;
    }
    socket.to(room.code).emit('rtc-leave', { socketId: socket.id });
    socket.leave(room.code);
    removePlayer(player);
    addLog(room, `${player.name} left`);
    const people = room.order.filter((id) => !room.players.get(id).bot);
    if (room.hostId === player.id) room.hostId = nextHost(room) || people[0] || null;
    if (!people.length) {
      clearTimeout(room.turnTimer);
      clearTimeout(room.botTimer);
      rooms.delete(room.code); // only computer players left
    } else {
      if (!humanHere(room)) room.emptySince = Date.now();
      broadcast(room);
    }
    room = null;
    player = null;
  });

  on('disconnect', () => {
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
          const next = nextHost(r);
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
    if (!humanHere(r)) r.emptySince = Date.now();
    broadcast(r);
  });
});

server.listen(PORT, () => console.log(`Card table running on http://localhost:${PORT}`));
