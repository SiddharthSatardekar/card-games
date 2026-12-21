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

// ICE servers for voice/video. STUN works for most home networks; set TURN_*
// env vars on the host if some players can't hear/see each other.
app.get('/config', (req, res) => {
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(','),
      username: process.env.TURN_USER,
      credential: process.env.TURN_PASS,
    });
  }
  res.json({ iceServers });
});

app.get('/health', (req, res) => res.send('ok'));

// ---------- Cards ----------
const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function buildDeck(decks = 1, jokers = false) {
  const cards = [];
  for (let d = 0; d < decks; d++) {
    for (const s of SUITS) for (const r of RANKS) cards.push({ id: `${r}${s}-${d}`, rank: r, suit: s });
    if (jokers) {
      cards.push({ id: `JK1-${d}`, rank: 'JK', suit: 'R' });
      cards.push({ id: `JK2-${d}`, rank: 'JK', suit: 'B' });
    }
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

function createRoom() {
  const code = makeCode();
  const room = {
    code,
    hostId: null,
    players: new Map(), // playerId -> player
    order: [], // playerIds in seat order
    deck: shuffle(buildDeck(1, false)),
    table: [], // [{ card, by }]
    settings: { decks: 1, jokers: false, turnMode: false },
    turnIndex: 0,
    log: [],
    emptySince: null,
    // Rounds: once every connected player has drawn, the host picks the winner.
    round: { n: 1, drawn: new Set(), dismissed: false, forced: false },
    history: [], // [{ n, winner }] newest last
  };
  rooms.set(code, room);
  return room;
}

function addLog(room, text) {
  room.log.push({ t: Date.now(), text });
  if (room.log.length > 60) room.log.shift();
}

function connectedOrder(room) {
  return room.order.filter((id) => room.players.get(id)?.connected);
}

function currentTurnId(room) {
  if (!room.settings.turnMode || room.order.length === 0) return null;
  return room.order[room.turnIndex % room.order.length];
}

function advanceTurn(room) {
  if (room.order.length === 0) return;
  // skip disconnected players
  for (let i = 0; i < room.order.length; i++) {
    room.turnIndex = (room.turnIndex + 1) % room.order.length;
    if (room.players.get(room.order[room.turnIndex])?.connected) return;
  }
}

function newRound(room) {
  room.round = { n: room.round.n + 1, drawn: new Set(), dismissed: false, forced: false };
}

function roundReady(room) {
  const seats = connectedOrder(room);
  if (room.round.forced) return true;
  if (room.round.dismissed || seats.length === 0) return false;
  return seats.every((id) => room.round.drawn.has(id));
}

function markDrawn(room, player) {
  const wasReady = roundReady(room);
  room.round.drawn.add(player.id);
  if (!wasReady && roundReady(room)) addLog(room, `Everyone has drawn. Waiting for the host to pick the winner of round ${room.round.n}`);
}

function publicState(room, viewerId) {
  const me = room.players.get(viewerId);
  return {
    code: room.code,
    hostId: room.hostId,
    you: viewerId,
    turnId: currentTurnId(room),
    settings: room.settings,
    deckCount: room.deck.length,
    round: { n: room.round.n, drawn: [...room.round.drawn], ready: roundReady(room) },
    history: room.history.slice(-15),
    table: room.table.slice(-30),
    tableCount: room.table.length,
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
  room.deck = shuffle(buildDeck(room.settings.decks, room.settings.jokers));
  room.table = [];
  for (const p of room.players.values()) {
    p.hand = [];
    p.revealed = false;
  }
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

    socket.join(room.code);
    ack?.({ ok: true, code: room.code, playerId: player.id });
    broadcast(room);
  });

  // ---- Host controls ----
  socket.on('shuffle', ({ decks, jokers } = {}) => {
    if (!isHost()) return fail('Only the host can shuffle');
    room.settings.decks = Math.min(Math.max(parseInt(decks) || 1, 1), 4);
    room.settings.jokers = !!jokers;
    collectAll(room);
    room.turnIndex = 0;
    room.round.drawn = new Set();
    room.round.dismissed = false;
    room.round.forced = false;
    addLog(room, `${player.name} collected all cards and shuffled a fresh deck (${room.deck.length} cards)`);
    broadcast(room);
  });

  socket.on('reshuffle-deck', () => {
    if (!isHost()) return fail('Only the host can shuffle');
    shuffle(room.deck);
    addLog(room, `${player.name} shuffled the draw pile`);
    broadcast(room);
  });

  socket.on('table-to-deck', () => {
    if (!isHost()) return fail('Only the host can do that');
    const top = room.table.pop(); // keep the top card on the table
    room.deck.push(...room.table.map((t) => t.card));
    room.table = top ? [top] : [];
    shuffle(room.deck);
    addLog(room, `${player.name} shuffled the table pile back into the deck`);
    broadcast(room);
  });

  socket.on('deal', ({ count }) => {
    if (!isHost()) return fail('Only the host can deal');
    const seats = connectedOrder(room);
    if (seats.length === 0) return;
    count = parseInt(count);
    if (!count || count < 1) {
      // deal everything evenly
      count = Math.floor(room.deck.length / seats.length);
    }
    if (count * seats.length > room.deck.length) {
      return fail(`Not enough cards: need ${count * seats.length}, deck has ${room.deck.length}`);
    }
    for (let i = 0; i < count; i++) {
      for (const id of seats) room.players.get(id).hand.push(room.deck.pop());
    }
    addLog(room, `${player.name} dealt ${count} card${count > 1 ? 's' : ''} to each of ${seats.length} players`);
    broadcast(room);
  });

  // ---- Rounds & scores ----
  socket.on('round-winner', ({ playerId, reshuffle }) => {
    if (!isHost()) return fail('Only the host can pick the winner');
    const winner = playerId ? room.players.get(playerId) : null;
    const n = room.round.n;
    if (winner) winner.wins = (winner.wins || 0) + 1;
    room.history.push({ n, winner: winner ? winner.name : null });
    if (room.history.length > 100) room.history.shift();
    addLog(room, winner ? `🏆 ${winner.name} won round ${n}` : `Round ${n} ended with no winner`);
    io.to(room.code).emit('round-result', { n, winner: winner ? winner.name : null });
    newRound(room);
    if (reshuffle) {
      collectAll(room);
      room.turnIndex = 0;
      addLog(room, `All cards collected and a fresh deck shuffled for round ${room.round.n}`);
    }
    broadcast(room);
  });

  socket.on('round-open', () => {
    if (!isHost()) return;
    room.round.forced = true;
    broadcast(room);
  });

  socket.on('round-dismiss', () => {
    if (!isHost()) return;
    room.round.forced = false;
    room.round.dismissed = true;
    addLog(room, `${player.name} chose to keep playing round ${room.round.n}`);
    broadcast(room);
  });

  socket.on('reset-scores', () => {
    if (!isHost()) return;
    for (const p of room.players.values()) p.wins = 0;
    room.history = [];
    room.round = { n: 1, drawn: new Set(), dismissed: false, forced: false };
    addLog(room, `${player.name} reset the scores`);
    broadcast(room);
  });

  socket.on('settings', ({ turnMode }) => {
    if (!isHost()) return fail('Only the host can change settings');
    room.settings.turnMode = !!turnMode;
    if (turnMode) {
      room.turnIndex = Math.max(0, room.order.findIndex((id) => room.players.get(id).connected));
    }
    addLog(room, `Turn order ${turnMode ? 'ON' : 'OFF'}`);
    broadcast(room);
  });

  socket.on('set-turn', ({ playerId }) => {
    if (!isHost()) return fail('Only the host can set the turn');
    const idx = room.order.indexOf(playerId);
    if (idx >= 0) room.turnIndex = idx;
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

  socket.on('make-host', ({ playerId }) => {
    if (!isHost() || !room.players.get(playerId)) return;
    room.hostId = playerId;
    addLog(room, `${room.players.get(playerId).name} is now the host`);
    broadcast(room);
  });

  socket.on('kick', ({ playerId }) => {
    if (!isHost() || playerId === player.id) return;
    const p = room.players.get(playerId);
    if (!p) return;
    room.deck.unshift(...p.hand); // cards go to the bottom of the deck
    room.players.delete(playerId);
    room.order = room.order.filter((id) => id !== playerId);
    if (p.socketId) {
      io.to(p.socketId).emit('kicked');
      io.sockets.sockets.get(p.socketId)?.leave(room.code);
    }
    io.to(room.code).emit('rtc-leave', { socketId: p.socketId });
    addLog(room, `${p.name} was removed`);
    broadcast(room);
  });

  // ---- Player actions ----
  const myTurnOk = () => {
    const t = currentTurnId(room);
    if (t && t !== player.id) {
      fail("It's not your turn");
      return false;
    }
    return true;
  };

  socket.on('draw', () => {
    if (!room || !player) return;
    if (!myTurnOk()) return;
    if (room.deck.length === 0) return fail('The deck is empty');
    player.hand.push(room.deck.pop());
    markDrawn(room, player);
    addLog(room, `${player.name} drew a card from the deck`);
    broadcast(room);
  });

  socket.on('take-table', () => {
    if (!room || !player) return;
    if (!myTurnOk()) return;
    const top = room.table.pop();
    if (!top) return fail('The table is empty');
    player.hand.push(top.card);
    markDrawn(room, player);
    addLog(room, `${player.name} picked up ${label(top.card)} from the table`);
    broadcast(room);
  });

  socket.on('play', ({ cardIds }) => {
    if (!room || !player) return;
    if (!myTurnOk()) return;
    const ids = Array.isArray(cardIds) ? cardIds : [cardIds];
    const played = [];
    for (const id of ids) {
      const i = player.hand.findIndex((c) => c.id === id);
      if (i >= 0) played.push(player.hand.splice(i, 1)[0]);
    }
    if (!played.length) return;
    for (const c of played) room.table.push({ card: c, by: player.name });
    addLog(room, `${player.name} played ${played.map(label).join(', ')}`);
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

  socket.on('return-to-deck', ({ cardIds }) => {
    if (!room || !player) return;
    const ids = Array.isArray(cardIds) ? cardIds : [cardIds];
    let n = 0;
    for (const id of ids) {
      const i = player.hand.findIndex((c) => c.id === id);
      if (i >= 0) {
        room.deck.unshift(player.hand.splice(i, 1)[0]); // bottom of deck
        n++;
      }
    }
    if (!n) return;
    addLog(room, `${player.name} put ${n} card${n > 1 ? 's' : ''} at the bottom of the deck`);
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

  socket.on('end-turn', () => {
    if (!room || !player || !room.settings.turnMode) return;
    if (currentTurnId(room) !== player.id && !isHost()) return fail("It's not your turn");
    advanceTurn(room);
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
    room.deck.unshift(...player.hand);
    room.players.delete(player.id);
    room.order = room.order.filter((id) => id !== player.id);
    socket.to(room.code).emit('rtc-leave', { socketId: socket.id });
    socket.leave(room.code);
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
    if (currentTurnId(r) === p.id) advanceTurn(r);
    if (connectedOrder(r).length === 0) r.emptySince = Date.now();
    broadcast(r);
  });
});

function label(c) {
  if (c.rank === 'JK') return 'Joker';
  const s = { S: '♠', H: '♥', D: '♦', C: '♣' }[c.suit];
  return `${c.rank}${s}`;
}

server.listen(PORT, () => console.log(`Card table running on http://localhost:${PORT}`));
