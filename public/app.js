/* global io */
const $ = (id) => document.getElementById(id);
const socket = io();

let state = null;
let selected = new Set();
let joined = null; // { code, name } once in a room

const SUIT_SYMBOL = { S: '♠', H: '♥', D: '♦', C: '♣' };
const RANK_ORDER = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'JK'];
const SUIT_ORDER = ['S', 'H', 'C', 'D', 'R', 'B'];

// ---------- Helpers ----------
function toast(msg, kind = 'error') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 2800);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function cardEl(c) {
  const el = document.createElement('div');
  if (c.rank === 'JK') {
    el.className = `card joker ${c.suit === 'R' ? 'red' : ''}`;
    el.innerHTML = `<div class="corner tl">J<small>★</small></div><div class="pip">🃏</div><div class="corner br">J<small>★</small></div>`;
  } else {
    const red = c.suit === 'H' || c.suit === 'D';
    const s = SUIT_SYMBOL[c.suit];
    el.className = `card ${red ? 'red' : ''}`;
    el.innerHTML = `<div class="corner tl">${c.rank}<small>${s}</small></div><div class="pip">${s}</div><div class="corner br">${c.rank}<small>${s}</small></div>`;
  }
  el.dataset.id = c.id;
  return el;
}

function playerById(id) {
  return state?.players.find((p) => p.id === id);
}

// ---------- Lobby ----------
const params = new URLSearchParams(location.search);
$('nameInput').value = sessionStorage.getItem('ct-name') || localStorage.getItem('ct-name') || '';
if (params.get('room')) {
  $('codeInput').value = params.get('room').toUpperCase();
  $('createBtn').classList.remove('primary');
  $('joinBtn').classList.add('primary');
}

async function join(code) {
  const name = $('nameInput').value.trim();
  if (!name) {
    $('lobbyError').textContent = 'Please enter your name first.';
    $('nameInput').focus();
    return;
  }
  $('lobbyError').textContent = '';
  localStorage.setItem('ct-name', name);
  sessionStorage.setItem('ct-name', name);
  const storedFor = code ? sessionStorage.getItem(`ct-player-${code}`) : null;
  socket.emit('join', { code, name, playerId: storedFor }, (res) => {
    if (res.error) {
      $('lobbyError').textContent = res.error;
      return;
    }
    sessionStorage.setItem(`ct-player-${res.code}`, res.playerId);
    joined = { code: res.code, name };
    history.replaceState(null, '', `?room=${res.code}`);
    $('lobby').classList.add('hidden');
    $('game').classList.remove('hidden');
    rtc.start();
  });
}

$('createBtn').onclick = () => join(null);
$('joinBtn').onclick = () => {
  const code = $('codeInput').value.trim().toUpperCase();
  if (!code) return ($('lobbyError').textContent = 'Enter the room code your friend shared.');
  join(code);
};
$('codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && $('joinBtn').click());
$('nameInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') ($('codeInput').value ? $('joinBtn') : $('createBtn')).click();
});

// Rejoin automatically if the connection drops and comes back
socket.on('connect', () => {
  if (!joined) return;
  rtc.reset();
  socket.emit('join', { code: joined.code, name: joined.name, playerId: sessionStorage.getItem(`ct-player-${joined.code}`) }, (res) => {
    if (res.error) {
      toast(res.error);
      return;
    }
    rtc.hello();
    rtc.announceMedia();
  });
});

socket.on('error-msg', (m) => toast(m));
socket.on('round-result', (r) => playRoundFx(r));
socket.on('match-over', (m) => playMatchFx(m));
socket.on('hukum-set', ({ suit, by }) => {
  Sfx.play('win');
  toast(`👑 ${by} set the Hukum: ${SUIT_NAMES[suit]} now beats every other suit for this game!`, 'info');
});
socket.on('team-result', (r) => setTimeout(() => playTeamFx(r), 3500));
socket.on('game-changed', ({ name }) => { Sfx.play('deal'); toast(`🎴 Now playing: ${name}. Cards collected and scores reset.`, 'info'); });
socket.on('kicked', () => {
  alert('The host removed you from the table.');
  leave();
});

// ---------- Game state ----------
let prevState = null;
let freshHandIds = new Set(); // cards that just arrived in my hand (animate them in)
let freshPlayedFrom = Infinity; // table cards from this index on just landed
socket.on('state', (s) => {
  const prev = state;
  state = s;
  // drop selections for cards no longer in hand
  const ids = new Set(s.hand.map((c) => c.id));
  for (const id of [...selected]) if (!ids.has(id)) selected.delete(id);

  // What changed? Drives the little animations and sounds.
  freshHandIds = new Set();
  freshPlayedFrom = Infinity;
  if (prev) {
    const had = new Set(prev.hand.map((c) => c.id));
    s.hand.forEach((c) => !had.has(c.id) && freshHandIds.add(c.id));
    const sameRound = prev.round.n === s.round.n;
    if (sameRound && s.round.played.length > prev.round.played.length) {
      freshPlayedFrom = prev.round.played.length;
      Sfx.play('card');
    }
    const drop = prev.deckCount - s.deckCount;
    if (drop === 1 && sameRound) Sfx.play('draw');
    else if (drop > 1 && s.history.length === prev.history.length) Sfx.play('deal');
    if (s.turnId === s.you && prev.turnId !== s.you) setTimeout(() => Sfx.play('turn'), 350);
  }
  prevState = prev;
  render();
});

let startDismissed = false;
function tableIdle(s) {
  return !s.hand.length && s.players.every((p) => !p.cardCount) && !s.round.played.length;
}
function openStart() { $('startModal').classList.remove('hidden'); }
function closeStart() { $('startModal').classList.add('hidden'); }
$('newGameBtn').onclick = openStart;
$('startCloseBtn').onclick = () => { startDismissed = true; closeStart(); };
$('startModal').onclick = (e) => { if (e.target === $('startModal')) { startDismissed = true; closeStart(); } };

function render() {
  if (!state) return;
  const amHost = state.hostId === state.you;
  const myTurn = state.turnId === state.you;

  $('roomCode').textContent = state.code;
  $('deckCount').textContent = state.deckCount;
  $('handCount').textContent = state.hand.length;
  $('discardCount').textContent = state.discardCount;
  $('deckPile').classList.toggle('empty', state.deckCount === 0);
  $('drawBtn').disabled = !state.canDraw;

  // Turn banner
  const banner = $('turnBanner');
  const tp = playerById(state.turnId);
  banner.classList.toggle('hidden', !tp);
  banner.classList.toggle('mine', myTurn);
  banner.textContent = myTurn ? "⭐ It's your turn!" : `${tp ? tp.name : '?'}'s turn`;

  // Team game scoreboard: 10s captured by each team
  const ts = $('teamScore');
  ts.classList.toggle('hidden', !state.game.teams);
  if (state.game.teams) {
    const members = (k) => state.players.filter((p) => p.team === k).map((p) => escapeHtml(p.name)).join(', ') || '—';
    const playing = state.players.filter((p) => p.team !== null && p.connected).length;
    ts.innerHTML = `<span class="t0">Team A <small>${members(0)}</small> <b>🔟 ×${state.teamTens[0]}</b></span>
      <span class="t1">Team B <small>${members(1)}</small> <b>🔟 ×${state.teamTens[1]}</b></span>${
      state.game.hukum ? (state.trump
        ? `<span class="hukum-chip ${'HD'.includes(state.trump) ? 'red' : ''}" title="Hukum (trump) for this game: beats every other suit">👑 Hukum <big>${SUIT_SYMBOL[state.trump]}</big> ${SUIT_NAMES[state.trump].split(' ')[0]}</span>`
        : '<span class="hukum-chip none" title="The first card played that doesn\'t follow the opening suit sets the Hukum">👑 Hukum: not set yet</span>') : ''}${
      playing % 2 ? `<span class="warn">⚠ Odd number of players: ${amHost ? 'pick someone to sit out with 🪑 on their seat' : 'the host will pick someone to sit out'}</span>` : ''}`;
  }

  // Which game, and its rules
  $('gameChip').textContent = `🎴 ${state.game.name}`;
  $('rulesGameName').textContent = state.game.name;
  $('rulesList').innerHTML = state.game.rules.concat(
    '<b>Host:</b> the host (👑) can hand over to someone else: press 👑 on that player\'s profile (on a phone, tap their profile first). If the host leaves, or is disconnected for 30 seconds, the next player becomes host.'
  ).map((x) => `<li>${x}</li>`).join('');

  // Host toolbar (top bar)
  $('hostBar').classList.toggle('hidden', !amHost);
  if (amHost) {
    if (document.activeElement !== $('decksSelect')) $('decksSelect').value = String(state.settings.decks);
    const gs = $('gameSelect');
    if (gs.options.length !== state.games.length) {
      gs.innerHTML = state.games.map((x) => `<option value="${x.id}">🎴 ${escapeHtml(x.name)}</option>`).join('');
    }
    if (document.activeElement !== gs) gs.value = state.game.id;
    $('refillBtn').disabled = state.discardCount === 0;
    $('dealAllBtn').disabled = $('dealBtn').disabled = state.deckCount === 0;
    $('startDeckInfo').textContent = `${state.deckCount} cards in the deck · ${state.players.filter((p) => p.connected && !p.sittingOut).length} players`;
    // Between games (no cards in any hand or on the table), offer to start one.
    const idle = tableIdle(state);
    if (idle && (!prevState || !tableIdle(prevState) || prevState.hostId !== state.you) && !startDismissed) openStart();
    if (!idle) { closeStart(); startDismissed = false; }
  } else closeStart();

  renderSeats(amHost);
  renderTable();
  renderHand();
  renderGiveSelect();
  renderLog();
  renderRoundStacks();

  const me = playerById(state.you);
  $('revealBtn').textContent = me?.revealed ? 'Hide my hand' : 'Show my hand';
}

// Seats are keyed DOM nodes so video elements survive re-renders.
const seatNodes = new Map();
function renderSeats(amHost) {
  const container = $('seats');
  const seen = new Set();
  state.players.forEach((p, idx) => {
    seen.add(p.id);
    let node = seatNodes.get(p.id);
    if (!node) {
      node = document.createElement('div');
      node.className = 'seat';
      node.innerHTML = `
        <div class="video-box">
          <div class="avatar"></div>
          <video autoplay playsinline muted class="hidden"></video>
          <div class="badges"><span class="badge left"></span><span class="badge right"></span></div>
          <span class="win-badge hidden" title="Rounds won"></span>
        </div>
        <div class="info"><span class="name"></span><span class="count"></span></div>
        <div class="revealed"></div>
        <div class="host-tools"></div>`;
      // Phones: host buttons stay hidden until you tap the player's profile
      node.addEventListener('click', (e) => {
        if (!e.target.closest('button')) node.classList.toggle('tools-open');
      });
      seatNodes.set(p.id, node);
    }
    if (container.children[idx] !== node) container.insertBefore(node, container.children[idx] || null);

    const isMe = p.id === state.you;
    node.classList.toggle('turn', state.turnId === p.id);
    node.classList.toggle('offline', !p.connected);
    node.classList.toggle('sitting-out', p.sittingOut);
    node.classList.toggle('team-a', p.team === 0);
    node.classList.toggle('team-b', p.team === 1);
    node.querySelector('.avatar').textContent = (p.name[0] || '?').toUpperCase();
    node.querySelector('.name').innerHTML = `${p.id === state.hostId ? '👑 ' : ''}${escapeHtml(p.name)}${isMe ? ' (you)' : ''}${
      p.team !== null ? ` <span class="team-tag t${p.team}" title="Team ${'AB'[p.team]}">${'AB'[p.team]}</span>` : ''}${
      p.sittingOut ? ' <span class="team-tag out" title="Sitting out this game">🪑 out</span>' : ''}`;
    const played = state.round.played.some((x) => x.playerId === p.id);
    node.querySelector('.count').innerHTML = p.connected
      ? `🂠 ${p.cardCount}${played ? '<span class="drew" title="Has played this round">✓</span>' : ''}`
      : 'offline';
    const link = isMe || !p.connected ? null : rtc.linkState(p.socketId);
    const badLink = link === 'failed' || link === 'disconnected';
    node.querySelector('.badge.left').textContent = badLink ? '⚠ no voice link' : p.media.mic ? '🎤' : '🔇';
    node.querySelector('.badge.left').title = badLink ? 'Voice/video could not connect to this player (network blocked it)' : '';
    node.querySelector('.badge.right').textContent = state.turnId === p.id ? '⭐ turn' : '';
    node.querySelector('.badge.right').classList.toggle('hidden', state.turnId !== p.id);

    // Wins badge on the profile picture (pops when it goes up)
    const wb = node.querySelector('.win-badge');
    wb.classList.toggle('hidden', !p.wins);
    if (wb.dataset.wins !== String(p.wins)) {
      if (wb.dataset.wins !== undefined && p.wins > Number(wb.dataset.wins)) {
        wb.classList.remove('bump');
        void wb.offsetWidth;
        wb.classList.add('bump');
      }
      wb.dataset.wins = String(p.wins);
      wb.textContent = `🏆 ${p.wins}`;
      wb.title = `${p.wins} round${p.wins === 1 ? '' : 's'} won`;
    }

    // Video
    const video = node.querySelector('video');
    const stream = isMe ? rtc.localVideoStream() : rtc.streamFor(p.socketId);
    const showVideo = p.media.cam && stream && stream.getVideoTracks().length > 0;
    if (showVideo && video.srcObject !== stream) video.srcObject = stream;
    video.classList.toggle('hidden', !showVideo);
    node.classList.toggle('has-video', !!showVideo);
    video.classList.toggle('mirror', isMe);

    // Revealed hand
    const rev = node.querySelector('.revealed');
    rev.innerHTML = '';
    if (p.revealed) p.revealed.forEach((c) => rev.appendChild(cardEl(c)));

    // Host tools
    const tools = node.querySelector('.host-tools');
    tools.innerHTML = '';
    if (amHost) {
      const add = (label, title, fn) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.title = title;
        b.onclick = fn;
        tools.appendChild(b);
      };
      add('◀', 'Move seat left', () => socket.emit('move-seat', { playerId: p.id, dir: -1 }));
      add('▶', 'Move seat right', () => socket.emit('move-seat', { playerId: p.id, dir: 1 }));
      if (state.game.teams) {
        add('🪑', p.sittingOut ? `Bring ${p.name} back into the game` : `${p.name} sits out this game (for an odd number of players)`, () => socket.emit('sit-out', { playerId: p.id }));
      }
      if (state.turnId === p.id && !isMe) {
        add('⏭️', `Skip ${p.name}'s turn`, () => confirm(`Skip ${p.name}'s turn? They won't play a card this round.`) && socket.emit('skip-turn'));
      }
      if (!state.round.played.length && p.connected && !p.sittingOut) add('⭐', 'This player starts the round', () => socket.emit('set-turn', { playerId: p.id }));
      if (!isMe) {
        add('👑', 'Make host', () => confirm(`Make ${p.name} the host?`) && socket.emit('make-host', { playerId: p.id }));
        add('✕', 'Remove player', () => confirm(`Remove ${p.name} from the table?`) && socket.emit('kick', { playerId: p.id }));
      }
    }
  });
  for (const [id, node] of seatNodes) {
    if (!seen.has(id)) {
      node.remove();
      seatNodes.delete(id);
    }
  }
}

const SUIT_NAMES = { S: 'Spades ♠', H: 'Hearts ♥', D: 'Diamonds ♦', C: 'Clubs ♣' };

// One played card with a name chip under it.
function trickItem(x, i, winIdx, suit, trump = null) {
  const item = document.createElement('div');
  item.className = 'trick-item';
  const isTrump = trump && x.card.suit === trump && suit !== trump;
  if (i === 0) item.classList.add('opening');
  if (isTrump) item.classList.add('hukum');
  if (i === winIdx) item.classList.add('leading');
  else if (suit && x.card.suit !== suit && !isTrump) item.classList.add('offsuit');
  if (i === 0 || isTrump) {
    const tag = document.createElement('span');
    tag.className = isTrump ? 'tag hukum-tag' : 'tag';
    tag.textContent = isTrump ? '👑 HUKUM' : 'OPENING';
    item.appendChild(tag);
  }
  item.appendChild(cardEl(x.card));
  const who = document.createElement('div');
  who.className = 'who';
  who.innerHTML = `<i>${escapeHtml((x.name[0] || '?').toUpperCase())}</i>${escapeHtml(x.name)}`;
  item.appendChild(who);
  return item;
}

function renderTable() {
  const r = state.round;
  const trick = $('trick');
  trick.innerHTML = '';
  if (!r.played.length) {
    trick.innerHTML = '<div class="empty">Opening card goes here</div>';
  } else {
    r.played.forEach((x, i) => {
      const item = trickItem(x, i, r.winningIdx, state.game.win === 'highAny' ? null : r.leadSuit, state.trump);
      if (i >= freshPlayedFrom) item.classList.add('drop-in');
      trick.appendChild(item);
    });
    freshPlayedFrom = Infinity; // animate once
  }
  const g = state.game;
  const suitMatters = g.win !== 'highAny';
  $('suitLabel').innerHTML = !r.leadSuit
    ? 'Table'
    : suitMatters
      ? `${g.mustFollow ? 'Suit to follow' : 'Opening suit'}: <b>${SUIT_NAMES[r.leadSuit]}</b>${g.win === 'lowLead' ? ' · lowest wins' : ''}`
      : 'Any suit · <b>highest card wins</b>';

  const connected = state.players.filter((p) => p.connected && !p.sittingOut);
  $('roundStatus').textContent = `Round ${r.n} · ${r.played.length}/${connected.length} played`;

  // What should I do now?
  const hint = $('ruleHint');
  const tp = playerById(state.turnId);
  const suit = r.leadSuit;
  const hasSuit = suit && state.hand.some((c) => c.suit === suit);
  if (state.turnId !== state.you) {
    hint.innerHTML = tp ? `Waiting for <b>${escapeHtml(tp.name)}</b> to ${r.played.length ? 'play' : 'open the round'}…` : '';
  } else if (!state.hand.length) {
    hint.innerHTML = state.deckCount ? 'You have no cards. <b>Draw from the deck</b>.' : 'You have no cards left.';
  } else if (state.game.draw === 'any') {
    hint.innerHTML = `Your turn: you may <b>draw from the deck</b> (as many as you like), then <b>play any card</b>. ${state.game.win === 'highAny' ? 'Highest card wins, any suit.' : ''}`;
  } else if (!suit) {
    hint.innerHTML = `You start this round: <b>play any card</b>. Its suit is the one everyone must follow${state.game.win === 'lowLead' ? ' — and the <b>lowest</b> card of it wins' : ''}.`;
  } else if (hasSuit) {
    hint.innerHTML = `You have ${SUIT_NAMES[suit]}, so you <b>must play a ${SUIT_NAMES[suit]} card</b>.`;
  } else if (state.game.hukum && !state.deckCount) {
    hint.innerHTML = state.trump
      ? `You have no ${SUIT_NAMES[suit]}. Play any card: a <b>👑 Hukum ${SUIT_NAMES[state.trump]}</b> card beats every other suit.`
      : `You have no ${SUIT_NAMES[suit]}. Play any card: <b>its suit becomes 👑 Hukum</b> (trump) for the rest of the game.`;
  } else {
    hint.innerHTML = `You have no ${SUIT_NAMES[suit]}. You may <b>draw from the deck</b> (as many as you like), or <b>play any card</b> (it can't win).`;
  }
}

function cardBlocked(c) {
  if (!state.game.mustFollow) return false;
  const suit = state.round.leadSuit;
  if (state.turnId !== state.you || !suit || c.suit === suit) return false;
  return state.hand.some((x) => x.suit === suit);
}

let dragId = null;
// Squeeze a big hand into one row: cards overlap so they all stay on screen
// (each card's top-left corner stays visible).
function fitHand() {
  const hand = $('hand');
  const cards = hand.querySelectorAll('.card');
  if (cards.length < 2) return hand.style.removeProperty('--overlap');
  const cw = cards[0].offsetWidth;
  const avail = hand.clientWidth - 12;
  const gap = Math.min(6, (avail - cards.length * cw) / (cards.length - 1));
  hand.style.setProperty('--overlap', `${Math.max(gap, -cw + 12)}px`);
}
window.addEventListener('resize', () => state && fitHand());

function renderHand() {
  const hand = $('hand');
  hand.innerHTML = '';
  if (!state.hand.length) {
    hand.innerHTML = '<span class="empty-msg">No cards yet. Wait for the host to deal, or draw from the deck.</span>';
  }
  let freshN = 0;
  state.hand.forEach((c) => {
    const el = cardEl(c);
    if (freshHandIds.has(c.id)) {
      el.classList.add('deal-in');
      el.style.animationDelay = `${Math.min(freshN++, 12) * 0.06}s`;
    }
    el.classList.toggle('selected', selected.has(c.id));
    const blocked = cardBlocked(c);
    el.classList.toggle('blocked', blocked);
    if (blocked) el.title = `You must play a ${SUIT_NAMES[state.round.leadSuit]} card`;
    el.draggable = true;
    el.onclick = () => {
      if (blocked) {
        Sfx.play('nope');
        return toast(`You must follow suit: play a ${SUIT_NAMES[state.round.leadSuit]} card.`);
      }
      const was = selected.has(c.id);
      selected.clear(); // one card at a time
      if (!was) selected.add(c.id);
      Sfx.play(was ? 'unselect' : 'select');
      renderHand();
    };
    el.ondblclick = () => {
      if (!blocked && state.turnId === state.you) socket.emit('play', { cardIds: [c.id] });
    };
    el.addEventListener('dragstart', (e) => {
      dragId = c.id;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('dragend', () => {
      dragId = null;
      el.classList.remove('dragging');
      hand.querySelectorAll('.drop-before').forEach((n) => n.classList.remove('drop-before'));
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      hand.querySelectorAll('.drop-before').forEach((n) => n.classList.remove('drop-before'));
      if (dragId && dragId !== c.id) el.classList.add('drop-before');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!dragId || dragId === c.id) return;
      const ids = state.hand.map((x) => x.id).filter((id) => id !== dragId);
      ids.splice(ids.indexOf(c.id), 0, dragId);
      reorder(ids);
    });
    hand.appendChild(el);
  });
  freshHandIds = new Set(); // animate once
  fitHand();
  updateHandButtons();
}

function reorder(ids) {
  const byId = new Map(state.hand.map((c) => [c.id, c]));
  state.hand = ids.map((id) => byId.get(id));
  renderHand();
  socket.emit('reorder-hand', { cardIds: ids });
}

function updateHandButtons() {
  const has = selected.size > 0;
  const myTurn = state.turnId === state.you;
  $('playBtn').disabled = !has || !myTurn;
  $('giveSelect').disabled = !has;
  $('playBtn').textContent = myTurn ? (has ? 'Play this card' : 'Play card') : 'Not your turn';
}

function renderGiveSelect() {
  const sel = $('giveSelect');
  sel.innerHTML = '<option value="">Pass to…</option>';
  state.players
    .filter((p) => p.id !== state.you && p.connected)
    .forEach((p) => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name;
      sel.appendChild(o);
    });
}

// Finished rounds, newest first, as little face-down piles beside the table.
let lastSeenRound = 0;
function renderRoundStacks() {
  const box = $('roundStacks');
  const rounds = [...state.history].reverse();
  if (!rounds.length) {
    box.innerHTML = '<div class="none">Finished rounds will stack up here. Click one to see its cards.</div>';
    return;
  }
  const newest = rounds[0].n;
  box.innerHTML = '';
  rounds.forEach((h) => {
    const b = document.createElement('button');
    b.className = 'stack-btn';
    if (h.n === newest && newest !== lastSeenRound) b.classList.add('fresh');
    b.title = 'Show the cards from this round';
    b.innerHTML = `<div class="mini-stack"><span></span><span></span><span></span></div>
      <div class="stack-text"><b>Round ${h.n}</b><span>🏆 ${escapeHtml(h.winner)}</span><small>${escapeHtml(h.card)} · ${h.played.length} cards</small></div>`;
    b.onclick = () => {
      if (h.n === newest) lastSeenRound = newest;
      b.classList.remove('fresh');
      openRoundView(h);
    };
    box.appendChild(b);
  });
}

function openRoundView(h) {
  $('roundViewTitle').textContent = `Round ${h.n}: 🏆 ${h.winner} won with ${h.card}`;
  $('roundViewSub').textContent = `${h.reason ? 'Won as the ' + h.reason : 'Opening suit: ' + SUIT_NAMES[h.suit]}. Cards in the order they were played.`;
  const wrap = $('roundViewCards');
  wrap.innerHTML = '';
  h.played.forEach((x, i) => {
    const item = trickItem(x, i, -1, h.suitMatters === false ? null : h.suit, h.trump);
    if (i === h.winnerIdx) {
      item.classList.add('winner');
      const t = document.createElement('span');
      t.className = 'tag win';
      t.textContent = 'WINNER';
      item.appendChild(t);
    }
    item.style.animationDelay = `${i * 0.12}s`;
    wrap.appendChild(item);
  });
  $('roundView').classList.remove('hidden');
}
$('roundViewClose').onclick = () => $('roundView').classList.add('hidden');
$('roundView').onclick = (e) => e.target === $('roundView') && $('roundView').classList.add('hidden');
document.addEventListener('keydown', (e) => e.key === 'Escape' && $('roundView').classList.add('hidden'));

function renderLog() {
  const log = $('activityLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
  log.innerHTML = state.log
    .map((l) => `<div>${new Date(l.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${escapeHtml(l.text)}</div>`)
    .join('');
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// Remember which side panels each person keeps open (closed by default).
['rulesPanel', 'activityPanel'].forEach((id) => {
  const el = $(id);
  el.open = localStorage.getItem(`ct-open-${id}`) === '1';
  el.addEventListener('toggle', () => {
    localStorage.setItem(`ct-open-${id}`, el.open ? '1' : '0');
    if (id === 'activityPanel' && el.open) $('activityLog').scrollTop = $('activityLog').scrollHeight;
  });
});

// ---------- Actions ----------
$('drawBtn').onclick = () => socket.emit('draw');
$('deckPile').onclick = () => !$('drawBtn').disabled && socket.emit('draw');
$('playBtn').onclick = () => {
  socket.emit('play', { cardIds: orderedSelection() });
  selected.clear();
};
$('giveSelect').onchange = (e) => {
  const to = e.target.value;
  if (!to) return;
  const p = playerById(to);
  if (confirm(`Pass ${selected.size} card(s) to ${p.name}?`)) {
    socket.emit('give', { cardIds: orderedSelection(), to });
    selected.clear();
  }
  e.target.value = '';
};
$('sortBtn').onclick = () => {
  const sorted = [...state.hand].sort(
    (a, b) => SUIT_ORDER.indexOf(a.suit) - SUIT_ORDER.indexOf(b.suit) || RANK_ORDER.indexOf(a.rank) - RANK_ORDER.indexOf(b.rank)
  );
  reorder(sorted.map((c) => c.id));
};
$('revealBtn').onclick = () => {
  const me = playerById(state.you);
  socket.emit('reveal', { on: !me?.revealed });
};

function orderedSelection() {
  return state.hand.filter((c) => selected.has(c.id)).map((c) => c.id);
}

// Host
$('gameSelect').onchange = (e) => {
  const id = e.target.value;
  const name = state.games.find((x) => x.id === id)?.name;
  const inProgress = state.players.some((p) => p.cardCount > 0 || p.wins > 0) || state.history.length || state.round.played.length;
  if (inProgress && !confirm(`Switch the game to "${name}"?\n\nThis ends the current game: all cards go back into the deck and scores reset to 0.`)) {
    e.target.value = state.game.id;
    return;
  }
  socket.emit('set-game', { game: id });
};
$('endMatchBtn').onclick = () => {
  if (!confirm('Are you sure you want to end the game?\n\nAll cards (everyone\'s hands too) go back into the deck and all scores reset to 0.')) return;
  socket.emit('end-match', {});
  startDismissed = false;
};
$('dealBtn').onclick = () => socket.emit('deal', { count: $('dealCount').value });
$('dealAllBtn').onclick = () => socket.emit('deal', { count: 0 });
$('reshuffleBtn').onclick = () => socket.emit('reshuffle-deck');
$('refillBtn').onclick = () => socket.emit('refill-deck');
$('decksSelect').onchange = (e) => {
  const busy = state.players.some((p) => p.cardCount) || state.round.played.length;
  if (busy && !confirm('Changing the packs ends the current game: all cards go back into the deck and scores reset to 0. Continue?')) {
    e.target.value = String(state.settings.decks);
    return;
  }
  socket.emit(busy ? 'end-match' : 'set-decks', { decks: e.target.value });
};

// Top bar
$('copyLinkBtn').onclick = async () => {
  const link = `${location.origin}${location.pathname}?room=${state.code}`;
  try {
    await navigator.clipboard.writeText(link);
    toast('Invite link copied. Send it to your friends!', 'info');
  } catch {
    prompt('Copy this link:', link);
  }
};
$('leaveBtn').onclick = () => confirm('Leave the table? Your cards go back to the deck.') && leave();

function leave() {
  socket.emit('leave');
  if (joined) sessionStorage.removeItem(`ct-player-${joined.code}`);
  joined = null;
  rtc.stopAll();
  location.href = location.pathname;
}

// ---------- Voice & video (WebRTC mesh) ----------
const rtc = (() => {
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  const peers = new Map(); // socketId -> { pc, stream, audio, pending: [] }
  window.__peers = peers; // handy for debugging in the browser console
  let micTrack = null;
  let camTrack = null;
  let localStream = new MediaStream();
  let started = false;

  fetch('/config')
    .then((r) => r.json())
    .then((c) => (iceServers = c.iceServers))
    .catch(() => {});

  function send(to, data) {
    socket.emit('rtc-signal', { to, data });
  }

  function attachLocalTracks(pc) {
    for (const t of pc.getTransceivers()) {
      const kind = t.receiver.track.kind;
      t.direction = 'sendrecv';
      const track = kind === 'audio' ? micTrack : camTrack;
      t.sender.replaceTrack(track).catch(() => {});
    }
  }

  function createPeer(id, initiator) {
    closePeer(id);
    const pc = new RTCPeerConnection({ iceServers });
    const peer = { pc, stream: new MediaStream(), audio: document.createElement('audio'), pending: [] };
    peer.audio.autoplay = true;
    peer.audio.playsInline = true;
    $('audioSink').appendChild(peer.audio);
    peers.set(id, peer);

    pc.onicecandidate = (e) => e.candidate && send(id, { candidate: e.candidate });
    pc.ontrack = (e) => {
      peer.stream.addTrack(e.track);
      if (e.track.kind === 'audio') {
        peer.audio.srcObject = new MediaStream([e.track]);
        playAudio(peer.audio);
        peer.meter = makeMeter(e.track);
      }
      render();
    };
    pc.onconnectionstatechange = () => {
      render();
      if (pc.connectionState === 'failed') {
        // try again from our side
        if (initiator) restart(id);
      }
    };

    if (initiator) {
      pc.addTransceiver('audio', { direction: 'sendrecv' });
      pc.addTransceiver('video', { direction: 'sendrecv' });
      attachLocalTracks(pc);
      pc.createOffer()
        .then((o) => pc.setLocalDescription(o))
        .then(() => send(id, { sdp: pc.localDescription }))
        .catch(console.error);
    }
    return peer;
  }

  function restart(id) {
    setTimeout(() => {
      if (peers.has(id)) createPeer(id, true);
    }, 1000);
  }

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    p.pc.close();
    p.audio.remove();
    p.meter?.stop();
    peers.delete(id);
  }

  socket.on('rtc-peers', ({ peers: list }) => {
    list.forEach((id) => createPeer(id, true));
  });

  socket.on('rtc-signal', async ({ from, data }) => {
    try {
      if (data.sdp) {
        if (data.sdp.type === 'offer') {
          const existing = peers.get(from);
          const collision = existing && existing.pc.signalingState === 'have-local-offer';
          // On simultaneous offers the side with the "smaller" id wins.
          if (collision && socket.id < from) return;
          // We never renegotiate (tracks are swapped with replaceTrack), so any
          // incoming offer means a fresh connection.
          const peer = createPeer(from, false);
          await peer.pc.setRemoteDescription(data.sdp);
          attachLocalTracks(peer.pc);
          await peer.pc.setLocalDescription(await peer.pc.createAnswer());
          send(from, { sdp: peer.pc.localDescription });
          flush(peer);
        } else {
          const peer = peers.get(from);
          if (!peer) return;
          await peer.pc.setRemoteDescription(data.sdp);
          flush(peer);
        }
      } else if (data.candidate) {
        const peer = peers.get(from);
        if (!peer) return;
        if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate);
        else peer.pending.push(data.candidate);
      }
    } catch (err) {
      console.warn('rtc signal error', err);
    }
  });

  function flush(peer) {
    peer.pending.splice(0).forEach((c) => peer.pc.addIceCandidate(c).catch(() => {}));
  }

  socket.on('rtc-leave', ({ socketId }) => {
    closePeer(socketId);
    render();
  });

  function replaceAll(kind, track) {
    for (const { pc } of peers.values()) {
      for (const t of pc.getTransceivers()) {
        if (t.receiver.track.kind === kind && t.currentDirection !== 'stopped') t.sender.replaceTrack(track).catch(() => {});
      }
    }
  }

  function announceMedia() {
    socket.emit('media', { mic: micTrack?.readyState === 'live' && micTrack.enabled, cam: camTrack?.readyState === 'live' });
  }

  // ---- Sound playback ----
  // Browsers block sound until the person has clicked on the page. After a
  // refresh we rejoin automatically (no click), so retry on the first click.
  let soundBlocked = false;
  function playAudio(el) {
    el.play().then(
      () => {},
      () => {
        soundBlocked = true;
        $('soundBanner').classList.remove('hidden');
      }
    );
  }
  function unlockSound() {
    audioCtx()?.resume?.();
    if (!soundBlocked) return;
    soundBlocked = false;
    $('soundBanner').classList.add('hidden');
    for (const p of peers.values()) playAudio(p.audio);
  }
  ['click', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, unlockSound, true));

  // ---- Voice level meters (who is talking) ----
  let ctx = null;
  function audioCtx() {
    if (!ctx && window.AudioContext) ctx = new AudioContext();
    return ctx;
  }
  function makeMeter(track) {
    const c = audioCtx();
    if (!c) return null;
    try {
      const src = c.createMediaStreamSource(new MediaStream([track]));
      const an = c.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      const buf = new Uint8Array(an.fftSize);
      return {
        level() {
          an.getByteTimeDomainData(buf);
          let sum = 0;
          for (const v of buf) sum += (v - 128) * (v - 128);
          return Math.min(1, Math.sqrt(sum / buf.length) / 40);
        },
        stop() { src.disconnect(); },
      };
    } catch {
      return null;
    }
  }
  let localMeter = null;
  setInterval(() => {
    if (!state) return;
    const micLive = micTrack?.readyState === 'live' && micTrack.enabled;
    const myLevel = micLive && localMeter ? localMeter.level() : 0;
    $('micLevel').style.width = `${Math.round(myLevel * 100)}%`;
    for (const p of state.players) {
      const node = seatNodes.get(p.id);
      if (!node) continue;
      const lvl = p.id === state.you ? myLevel : p.media.mic ? peers.get(p.socketId)?.meter?.level() || 0 : 0;
      node.classList.toggle('speaking', lvl > 0.12);
    }
  }, 150);

  // ---- Microphone picker (e.g. Bluetooth headset vs built-in mic) ----
  async function fillMicList() {
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.deviceId);
      const sel = $('micSelect');
      const current = micTrack?.getSettings().deviceId;
      sel.innerHTML = devices.map((d, i) => `<option value="${d.deviceId}">${escapeHtml(d.label || `Microphone ${i + 1}`)}</option>`).join('');
      if (current) sel.value = current;
      sel.classList.toggle('hidden', devices.length < 2);
    } catch {
      /* ignore */
    }
  }
  navigator.mediaDevices?.addEventListener?.('devicechange', () => micTrack && fillMicList());

  function useMicTrack(track) {
    micTrack?.stop();
    localMeter?.stop();
    micTrack = track;
    localMeter = makeMeter(track);
    micTrack.onended = () => { micTrack = null; localMeter?.stop(); localMeter = null; replaceAll('audio', null); updateButtons(); announceMedia(); };
    replaceAll('audio', micTrack);
  }

  $('micSelect').onchange = async (e) => {
    const deviceId = e.target.value;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId }, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      useMicTrack(s.getAudioTracks()[0]);
      toast(`Using ${e.target.selectedOptions[0].textContent}`, 'info');
    } catch {
      toast('Could not switch to that microphone.');
    }
    updateButtons();
    announceMedia();
  };

  function updateButtons() {
    const micOn = micTrack?.readyState === 'live' && micTrack.enabled;
    const camOn = camTrack?.readyState === 'live';
    $('micBtn').className = `media ${micOn ? 'on' : 'off'}`;
    $('micBtn').querySelector('span.lbl').textContent = micOn ? 'Mic on' : 'Mic off';
    $('camBtn').className = `media ${camOn ? 'on' : 'off'}`;
    $('camBtn').querySelector('span.lbl').textContent = camOn ? 'Camera on' : 'Camera off';
  }

  // Ask the browser for one device. Returns { track } or { error: { text, help } }.
  async function getDevice(kind) {
    const label = kind === 'audio' ? 'microphone' : 'camera';
    if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
      return { error: isInAppBrowser() ? { text: `The ${label} does not work inside this app.`, help: 'inapp' } : { text: 'This browser cannot do voice or video calls.', help: 'unsupported' } };
    }
    try {
      const constraints = kind === 'audio'
        ? { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }
        : { video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } } };
      const s = await navigator.mediaDevices.getUserMedia(constraints);
      return { track: s.getTracks()[0] };
    } catch (e) {
      if (e.name === 'NotAllowedError' || e.name === 'SecurityError') {
        // Chrome says "Permission denied by system" when the computer's own settings block the browser.
        if (/system/i.test(e.message || '')) return { error: { text: `Your computer is blocking this browser from using the ${label}.`, help: 'system' } };
        if (isInAppBrowser()) return { error: { text: `The ${label} does not work inside this app.`, help: 'inapp' } };
        return { error: { text: `The ${label} is blocked for this site.`, help: 'blocked' } };
      }
      if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') return { error: { text: `No ${label} found on this device.`, help: 'missing' } };
      if (e.name === 'NotReadableError' || e.name === 'AbortError') return { error: { text: `Your ${label} is being used by another app (like Zoom, Meet or FaceTime).`, help: 'busy' } };
      return { error: { text: `Could not turn on your ${label}.`, help: 'blocked' } };
    }
  }

  async function toggleMic() {
    if (micTrack?.readyState === 'live') {
      micTrack.enabled = !micTrack.enabled; // quick mute / unmute
    } else {
      const { track, error } = await getDevice('audio');
      if (error) return showPermissionHelp(error, toggleMic);
      useMicTrack(track);
      fillMicList();
    }
    updateButtons();
    announceMedia();
  }

  async function toggleCam() {
    if (camTrack?.readyState === 'live') {
      camTrack.stop(); // turns the camera light off
      camTrack = null;
      localStream = new MediaStream();
      replaceAll('video', null);
    } else {
      const { track, error } = await getDevice('video');
      if (error) return showPermissionHelp(error, toggleCam);
      camTrack = track;
      localStream = new MediaStream([camTrack]);
      camTrack.onended = () => { camTrack = null; localStream = new MediaStream(); replaceAll('video', null); updateButtons(); announceMedia(); render(); };
      replaceAll('video', camTrack);
    }
    updateButtons();
    announceMedia();
    render();
  }

  $('micBtn').onclick = toggleMic;
  $('camBtn').onclick = toggleCam;

  return {
    start() {
      if (started) return;
      started = true;
      announceMedia();
      socket.emit('rtc-hello');
    },
    hello() {
      if (started) socket.emit('rtc-hello');
    },
    reset() {
      for (const id of [...peers.keys()]) closePeer(id);
    },
    stopAll() {
      this.reset();
      micTrack?.stop();
      camTrack?.stop();
    },
    announceMedia,
    linkState(socketId) {
      return peers.get(socketId)?.pc.connectionState || null;
    },
    streamFor(socketId) {
      return peers.get(socketId)?.stream || null;
    },
    localVideoStream() {
      return camTrack ? localStream : null;
    },
  };
})();

// ---------- Camera / mic permission help ----------
// Browsers only show the "Allow camera and microphone?" popup once. If it was
// blocked or dismissed, the site cannot ask again: the player must allow it in
// the browser's own settings. These steps show them where.
function isInAppBrowser() {
  return /FBAN|FBAV|Instagram|Line\/|Snapchat|TikTok|musical_ly|LinkedInApp|Twitter|; wv\)/i.test(navigator.userAgent);
}

function detectDevice() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  const browser = /Edg\//.test(ua) ? 'edge' : /Firefox|FxiOS/.test(ua) ? 'firefox' : /CriOS|Chrome/.test(ua) ? 'chrome' : /Safari/.test(ua) ? 'safari' : 'other';
  const os = ios ? 'ios' : android ? 'android' : /Mac/.test(ua) ? 'mac' : /Windows/.test(ua) ? 'windows' : 'other';
  return { os, browser };
}

function permissionSteps(help) {
  const { os, browser } = detectDevice();
  if (help === 'inapp') {
    return [
      'You opened the link inside another app (like Instagram, WhatsApp or Facebook). You can still play, but voice and video need a real browser.',
      os === 'ios' ? 'Tap ••• or the share icon, then choose <b>Open in Safari</b>.' : 'Tap ⋮ (top right), then choose <b>Open in Chrome</b> or <b>Open in browser</b>.',
      'Open the table link from there.',
    ];
  }
  if (help === 'unsupported') return ['Open this link in <b>Chrome</b>, <b>Safari</b>, <b>Edge</b> or <b>Firefox</b>.'];
  if (help === 'busy') return ['Close other apps that use the camera (Zoom, Google Meet, FaceTime, Teams…) or other tabs on a video call.', 'Then press <b>Try again</b>.'];
  if (help === 'missing') return ['Plug in or turn it on, or play without it — voice and video are optional.', 'Then press <b>Try again</b>.'];
  if (help === 'system') {
    if (os === 'mac') return ['Open <b>System Settings → Privacy &amp; Security → Camera</b> and turn on your browser.', 'Do the same under <b>Microphone</b>.', 'Quit the browser completely (⌘Q), open it again and come back to this link.'];
    if (os === 'windows') return ['Open <b>Settings → Privacy &amp; security → Camera</b> and turn on <b>Let desktop apps access your camera</b>.', 'Do the same under <b>Microphone</b>.', 'Restart the browser and come back to this link.'];
  }
  // help === 'blocked' (or 'system' on phones)
  if (os === 'ios' && browser === 'safari') return [
    'Tap <b>aA</b> (or the page icon) in the address bar → <b>Website Settings</b>.',
    'Set <b>Camera</b> and <b>Microphone</b> to <b>Allow</b> (or Ask).',
    'Press <b>Reload page</b> below (you keep your seat and cards), then turn it on again.',
    'Still blocked? Open the iPhone <b>Settings app → Apps → Safari</b> and set Camera and Microphone to Allow.',
  ];
  if (os === 'ios') return [
    `Open the iPhone <b>Settings app</b>, find <b>${browser === 'chrome' ? 'Chrome' : browser === 'firefox' ? 'Firefox' : 'your browser'}</b> in the app list.`,
    'Turn on <b>Camera</b> and <b>Microphone</b>.',
    'Come back here, press <b>Reload page</b>, then turn it on again.',
  ];
  if (os === 'android') return [
    'Tap the icon to the left of the web address (🔒 or ⚙).',
    'Tap <b>Permissions</b> (or Site settings) and turn on <b>Camera</b> and <b>Microphone</b>.',
    'Press <b>Reload page</b> below (you keep your seat and cards), then turn it on again.',
    'Still blocked? Open the phone <b>Settings → Apps → Chrome → Permissions</b> and allow Camera and Microphone.',
  ];
  if (browser === 'safari') return [
    'In the menu bar, click <b>Safari → Settings for this website…</b>',
    'Set <b>Camera</b> and <b>Microphone</b> to <b>Allow</b>.',
    'Press <b>Reload page</b> below (you keep your seat and cards), then turn it on again.',
  ];
  if (browser === 'firefox') return [
    'Click the crossed-out camera / mic icon in the address bar.',
    'Remove the <b>Blocked</b> entries for Camera and Microphone.',
    'Press <b>Reload page</b> below, turn it on again and click <b>Allow</b>.',
  ];
  return [
    'Click the icon at the left of the address bar (🔒 or the sliders icon).',
    'Turn on <b>Camera</b> and <b>Microphone</b> (or open Site settings and set both to <b>Allow</b>).',
    'Press <b>Reload page</b> below (you keep your seat and cards), then turn it on again.',
  ];
}

let retryMedia = null;
function showPermissionHelp({ text, help }, retry) {
  retryMedia = retry;
  $('permTitle').textContent = text;
  $('permSteps').innerHTML = permissionSteps(help).map((x) => `<li>${x}</li>`).join('');
  $('permHelp').classList.remove('hidden');
}

$('permRetryBtn').onclick = () => {
  $('permHelp').classList.add('hidden');
  retryMedia?.();
};
$('permReloadBtn').onclick = () => location.reload(); // you rejoin with the same cards
$('permCloseBtn').onclick = () => $('permHelp').classList.add('hidden');
$('permHelp').onclick = (e) => e.target === $('permHelp') && $('permHelp').classList.add('hidden');

// Refreshed the page while in a room? Jump straight back in.
if (params.get('room') && sessionStorage.getItem(`ct-player-${params.get('room').toUpperCase()}`) && $('nameInput').value) {
  join(params.get('room').toUpperCase());
}

// ---------- Game sounds (made on the fly, no files) ----------
const Sfx = (() => {
  let ctx = null;
  let on = localStorage.getItem('ct-sfx') !== '0';
  const ac = () => {
    if (!ctx && window.AudioContext) ctx = new AudioContext();
    if (ctx?.state === 'suspended') ctx.resume();
    return ctx;
  };
  function tone(freq, dur, { type = 'sine', vol = 0.12, at = 0, to } = {}) {
    const c = ac();
    if (!c) return;
    const t = c.currentTime + at;
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(c.destination);
    o.start(t);
    o.stop(t + dur + 0.05);
  }
  function swish(dur = 0.09, { vol = 0.25, at = 0, freq = 2500 } = {}) {
    const c = ac();
    if (!c) return;
    const t = c.currentTime + at;
    const buf = c.createBuffer(1, Math.floor(c.sampleRate * dur), c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
    const src = c.createBufferSource();
    src.buffer = buf;
    const f = c.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = freq;
    const g = c.createGain();
    g.gain.value = vol;
    src.connect(f).connect(g).connect(c.destination);
    src.start(t);
  }
  const sounds = {
    card: () => { swish(0.12, { freq: 2000, vol: 0.4 }); tone(150, 0.12, { type: 'triangle', vol: 0.22, at: 0.06, to: 90 }); },
    select: () => { tone(880, 0.06, { type: 'square', vol: 0.05 }); tone(1320, 0.05, { type: 'sine', vol: 0.06, at: 0.04 }); },
    unselect: () => tone(600, 0.06, { type: 'sine', vol: 0.05, to: 400 }),
    nope: () => tone(140, 0.15, { type: 'sawtooth', vol: 0.06 }),
    draw: () => swish(0.12, { freq: 3500, vol: 0.2 }),
    deal: () => { for (let i = 0; i < 6; i++) swish(0.06, { at: i * 0.07, freq: 2800 + i * 120, vol: 0.18 }); },
    turn: () => { tone(660, 0.15, { vol: 0.1 }); tone(990, 0.25, { vol: 0.1, at: 0.12 }); },
    poof: () => { swish(0.35, { freq: 900, vol: 0.35 }); tone(300, 0.3, { type: 'triangle', vol: 0.1, to: 80 }); },
    win: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.3, { type: 'triangle', vol: 0.12, at: 0.15 + i * 0.11 })),
    fly: () => swish(0.4, { freq: 1600, vol: 0.15 }),
    match: () => {
      [523, 659, 784, 1047, 784, 1047].forEach((f, i) => tone(f, 0.35, { type: 'triangle', vol: 0.13, at: i * 0.14 }));
      tone(1319, 0.9, { type: 'triangle', vol: 0.12, at: 0.9 });
    },
  };
  const btn = $('sfxBtn');
  const paint = () => { btn.textContent = on ? '🔊' : '🔇'; btn.title = on ? 'Game sounds on (click to mute)' : 'Game sounds off (click to turn on)'; };
  paint();
  btn.onclick = () => { on = !on; localStorage.setItem('ct-sfx', on ? '1' : '0'); paint(); if (on) sounds.turn(); };
  document.addEventListener('pointerdown', () => ctx?.state === 'suspended' && ctx.resume(), true);
  return { play: (name) => { if (on) try { sounds[name]?.(); } catch { /* ignore */ } } };
})();

// ---------- Big moments: round winner and match winner ----------
function confettiBurst(host, n = 60) {
  const colors = ['#f4c542', '#3ddc84', '#ff6b6b', '#5aa9ff', '#ffffff', '#ff9f43'];
  for (let i = 0; i < n; i++) {
    const p = document.createElement('i');
    p.className = 'confetti';
    const ang = Math.random() * Math.PI * 2;
    const dist = 120 + Math.random() * 260;
    p.style.setProperty('--x', `${Math.cos(ang) * dist}px`);
    p.style.setProperty('--y', `${Math.sin(ang) * dist - 60}px`);
    p.style.setProperty('--r', `${Math.random() * 720 - 360}deg`);
    p.style.background = colors[i % colors.length];
    p.style.animationDelay = `${Math.random() * 0.15}s`;
    host.appendChild(p);
  }
}

let fxTimers = [];
function clearFx() {
  fxTimers.forEach(clearTimeout);
  fxTimers = [];
  $('winFx').classList.add('hidden');
  $('winFx').innerHTML = '';
}
$('winFx').onclick = clearFx; // tap to skip

function playRoundFx(r) {
  clearFx();
  const fx = $('winFx');
  const me = r.winnerId === state?.you;
  fx.innerHTML = `
    <div class="fx-stage">
      <div class="poof"></div>
      <div class="fx-banner">${me ? '🎉 You win' : `🏆 ${escapeHtml(r.winner)} wins`} round ${r.n}!</div>
      <div class="fx-sub">with ${escapeHtml(r.card)} — ${escapeHtml(r.reason || 'highest ' + SUIT_NAMES[r.suit])}</div>
      <div class="fx-cards"></div>
      <div class="fx-skip">tap to skip</div>
    </div>`;
  const row = fx.querySelector('.fx-cards');
  const items = r.played.map((x, i) => {
    const item = trickItem(x, i, -1, r.suitMatters === false ? null : r.suit, r.trump);
    if (i === r.winnerIdx) {
      item.classList.add('winner', 'fx-win');
      const t = document.createElement('span');
      t.className = 'tag win';
      t.textContent = 'WINNER';
      item.appendChild(t);
    }
    item.style.animationDelay = `${i * 0.08}s`;
    row.appendChild(item);
    return item;
  });
  fx.classList.remove('hidden');
  confettiBurst(fx.querySelector('.fx-stage'));
  Sfx.play('card');
  Sfx.play('poof');
  Sfx.play('win');

  // Then the cards fly into the round records pile.
  fxTimers.push(setTimeout(() => {
    const target = ($('roundStacks').firstElementChild || $('roundStacks')).getBoundingClientRect();
    const tx = target.left + Math.min(target.width, 60) / 2;
    const ty = target.top + Math.min(target.height, 60) / 2;
    fx.querySelector('.fx-banner').classList.add('fade');
    fx.querySelector('.fx-sub').classList.add('fade');
    Sfx.play('fly');
    items.forEach((el, i) => {
      const b = el.getBoundingClientRect();
      el.style.animation = 'none';
      el.style.transition = `transform .7s cubic-bezier(.5,0,.75,0) ${i * 0.07}s, opacity .7s ease ${i * 0.07 + 0.3}s`;
      el.style.transform = `translate(${tx - (b.left + b.width / 2)}px, ${ty - (b.top + b.height / 2)}px) scale(.2) rotate(${(i % 2 ? 1 : -1) * 20}deg)`;
      el.style.opacity = '0';
    });
  }, 2300));
  fxTimers.push(setTimeout(() => {
    clearFx();
    const first = $('roundStacks').firstElementChild;
    if (first) {
      first.classList.add('landed');
      setTimeout(() => first.classList.remove('landed'), 700);
    }
  }, 3400));
}

function playMatchFx() {
  clearFx();
  Sfx.play('deal');
  toast('🏁 Game ended. All cards are back in the deck and scores are reset.', 'info');
}

function playTeamFx({ tens, winner, names }) {
  clearFx();
  const fx = $('winFx');
  const mine = state.players.find((p) => p.id === state.you)?.team;
  const title = winner < 0
    ? '🤝 It\'s a tie!'
    : mine === winner ? `🎉 Your team wins! (Team ${'AB'[winner]})` : `🏆 Team ${'AB'[winner]} wins!`;
  const row = (k) => `<div class="standing ${winner === k ? 'top' : ''}"><span>Team ${'AB'[k]}: ${names[k].map(escapeHtml).join(', ')}</span><b>🔟 ×${tens[k]}</b></div>`;
  fx.innerHTML = `
    <div class="fx-stage match">
      <div class="poof"></div>
      <div class="fx-banner">${title}</div>
      <div class="fx-sub">All cards played. ${winner < 0 ? 'Both teams captured the same number of 10s.' : 'The team with the most 10s wins.'}</div>
      <div class="standings">${row(0)}${row(1)}</div>
      <button class="primary fx-close">OK</button>
    </div>`;
  fx.classList.remove('hidden');
  confettiBurst(fx.querySelector('.fx-stage'), winner < 0 ? 30 : 110);
  Sfx.play('poof');
  Sfx.play('match');
  fx.querySelector('.fx-close').onclick = clearFx;
}

// ---------- Side panel (How to play / Activity): hidden unless you open it ----------
(() => {
  const btn = $('sideBtn');
  const apply = (open) => {
    $('layout').classList.toggle('side-hidden', !open);
    btn.classList.toggle('on', open);
    btn.title = open ? 'Hide How to play & Activity' : 'Show How to play & Activity';
  };
  let open = localStorage.getItem('ct-side') === '1';
  apply(open);
  btn.onclick = () => {
    open = !open;
    localStorage.setItem('ct-side', open ? '1' : '0');
    apply(open);
  };
})();
