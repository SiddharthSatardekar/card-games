/* global io */
const $ = (id) => document.getElementById(id);
const socket = io();

let state = null;
let joined = null; // { code, name } once at a table

const SUIT_SYMBOL = { S: '♠', H: '♥', D: '♦', C: '♣' };
const SUIT_WORD = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };
const RANK_WORD = { A: 'Ace', J: 'Jack', Q: 'Queen', K: 'King' };
const RANK_ORDER = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const SUIT_ORDER = ['S', 'H', 'C', 'D'];
const REACTIONS = { laugh: '😂', clap: '👏', shock: '😱', fire: '🔥', cry: '😭', hurry: 'Hurry up!', nice: 'Nice one!', ohno: 'Oh no!' };

// ---------- Helpers ----------
function toast(msg, kind = 'error') {
  const t = $('toast');
  t.textContent = msg;
  t.className = kind;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), Math.max(3000, msg.length * 65)); // longer messages stay longer
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const isRed = (suit) => suit === 'H' || suit === 'D';
const cardName = (c) => `${RANK_WORD[c.rank] || c.rank} of ${SUIT_WORD[c.suit]}`;
const cardShort = (c) => `${c.rank}${SUIT_SYMBOL[c.suit]}`;
const suitText = (s) => `${SUIT_SYMBOL[s]} ${SUIT_WORD[s]}`;
const minus = (n) => (n < 0 ? `−${-n}` : `${n}`); // a real minus sign
const plural = (n, word) => `${minus(n)} ${word}${Math.abs(n) === 1 ? '' : 's'}`;

function cardEl(c) {
  const el = document.createElement('div');
  el.className = `card${isRed(c.suit) ? ' r' : ''}`;
  el.innerHTML = `<b>${c.rank}<i>${SUIT_SYMBOL[c.suit]}</i></b><em>${SUIT_SYMBOL[c.suit]}</em>`;
  el.dataset.id = c.id;
  return el;
}
const cardHtml = (c) => cardEl(c).outerHTML;

const playerById = (id) => state?.players.find((p) => p.id === id);
const amHost = () => state.hostId === state.you;
const nameOf = (id) => (id === state.you ? 'You' : playerById(id)?.name || '?');
const hostName = () => playerById(state.hostId)?.name || 'the host';

// Only touch the page when the markup really changed (keeps focus and animations).
function setHTML(el, html) {
  if (el._html === html) return false;
  el._html = html;
  el.innerHTML = html;
  return true;
}

// "Are you sure?" in the game's own style. Resolves true or false.
let askDone = null;
function ask(text, yes = 'OK', no = 'Cancel') {
  askDone?.(false);
  $('askText').textContent = text;
  $('askYes').textContent = yes;
  $('askNo').textContent = no;
  $('askNo').classList.toggle('hidden', !no);
  $('ask').classList.remove('hidden');
  $('askYes').focus();
  return new Promise((resolve) => {
    askDone = (v) => {
      askDone = null;
      $('ask').classList.add('hidden');
      resolve(v);
    };
  });
}
$('askYes').onclick = () => askDone?.(true);
$('askNo').onclick = () => askDone?.(false);
$('ask').onclick = (e) => e.target === $('ask') && askDone?.(false);

// One popup for rules, options, themes, round details…
let onSheetClose = null;
function openSheet(title, html) {
  closePop();
  $('sheetTitle').textContent = title;
  $('sheetBody').innerHTML = html;
  $('sheet').classList.remove('hidden');
  $('sheetClose').focus();
  return $('sheetBody');
}
function closeSheet() {
  $('sheet').classList.add('hidden');
  onSheetClose?.();
  onSheetClose = null;
}
$('sheetClose').onclick = closeSheet;
$('sheet').onclick = (e) => e.target === $('sheet') && closeSheet();

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (askDone) askDone(false);
  else if (!$('pop').classList.contains('hidden')) closePop();
  else if (!$('sheet').classList.contains('hidden')) closeSheet();
  else if (giveTo) cancelGive();
  else putBack();
});

// ---------- Sitting down ----------
// Links read "?room=Sids-Adda-K7QM2XWPA": the table's name, then its code.
const params = new URLSearchParams(location.search);
const codeOf = (link) => link.split('-').pop().toUpperCase();
const invited = (params.get('room') || '').trim();
$('nameInput').value = sessionStorage.getItem('ct-name') || localStorage.getItem('ct-name') || '';

// Permanent tables this browser knows: [{ code, name, key, playerId, settings }], the
// latest first. key: only for tables created here; it proves who the owner is.
const Tables = {
  all() {
    try {
      const list = JSON.parse(localStorage.getItem('ct-tables'));
      return Array.isArray(list) ? list.filter((t) => t?.code) : [];
    } catch {
      return [];
    }
  },
  get: (code) => Tables.all().find((t) => t.code === code),
  save(code, change) {
    const old = Tables.get(code);
    const rest = Tables.all().filter((t) => t.code !== code);
    const list = [{ ...old, code, ...change }, ...rest];
    // keep every table of my own, and the last 12 others
    let others = 0;
    localStorage.setItem('ct-tables', JSON.stringify(list.filter((t) => t.key || ++others <= 12)));
  },
  remove: (code) => localStorage.setItem('ct-tables', JSON.stringify(Tables.all().filter((t) => t.code !== code))),
};
const tableLink = (name, code) => `${[...(name || '')].filter((ch) => /[\p{L}\p{M}\p{N}\s]/u.test(ch)).join('').trim().replace(/\s+/g, '-')}-${code}`.replace(/^-/, '');
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

const friendsThere = (t) => (t.count ? `${plural(t.count, 'friend')} ${t.playing ? 'playing' : 'there'} now` : 'Nobody there yet');
const lookUp = (link) => fetch(`/table/${encodeURIComponent(link)}`).then((r) => (r.ok ? r.json() : null));

function showInvite() {
  $('lobbyTitle').textContent = 'What should we call you?';
  $('lobbySub').textContent = 'Finding the table…';
  $('sitBtn').textContent = 'Sit down';
  $('lobbyNote').classList.remove('hidden');
  for (const id of ['codeRow', 'myTables', 'keepRow']) $(id).classList.add('hidden');
  lookUp(invited)
    .then((t) => {
      if (joined || !$('codeRow').classList.contains('hidden')) return;
      if (!t) return showHome('That table has closed. Ask your friend for a new link, or start your own.');
      $('lobbySub').textContent = t.permanent ? `${t.name} · ${friendsThere(t).toLowerCase()}` : `${t.host}’s card table · ${plural(t.count, 'friend')} ${t.playing ? 'playing' : 'there'}`;
    })
    .catch(() => {});
}
function showHome(error = '') {
  history.replaceState(null, '', location.pathname);
  $('lobby').classList.remove('hidden');
  $('game').classList.add('hidden');
  $('lobbyTitle').innerHTML = '<span class="red">♥</span> Card Table';
  $('lobbySub').textContent = 'Play cards with friends, with voice and video.';
  $('sitBtn').textContent = 'Start a quick table';
  $('sitBtn').classList.add('gold');
  $('keepBtn').classList.remove('gold');
  $('keepBtn').textContent = 'Create a permanent table';
  $('keepBox').classList.add('hidden');
  $('lobbyNote').classList.add('hidden');
  for (const id of ['codeRow', 'keepRow']) $(id).classList.remove('hidden');
  $('lobbyError').textContent = error;
  showMyTables();
}

// My permanent tables: one tap and I'm sitting down.
function showMyTables() {
  const list = Tables.all();
  $('myTables').classList.toggle('hidden', !list.length);
  $('myTables').innerHTML = list.length ? `<h2>Your tables</h2>${list.map((t) => `<div class="mytable"><button type="button" data-sit="${escapeHtml(t.code)}"><b>${escapeHtml(t.name)}</b><small>${t.key ? 'Yours' : 'Friend’s table'}</small></button><button type="button" class="link" data-forget="${escapeHtml(t.code)}" aria-label="Take ${escapeHtml(t.name)} off this list">✕</button></div>`).join('')}` : '';
  for (const t of list) {
    lookUp(t.code).then((x) => {
      const small = $('myTables').querySelector(`[data-sit="${CSS.escape(t.code)}"] small`);
      if (x && small) {
        small.textContent = `${t.key ? 'Yours · ' : ''}${friendsThere(x)}`;
        small.classList.toggle('live', x.count > 0);
      }
    }).catch(() => {});
  }
}
$('myTables').onclick = async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.sit) return join(b.dataset.sit);
  const t = Tables.get(b.dataset.forget);
  const yes = await ask(t.key ? `Take “${t.name}” off this list? Its link keeps working, but you won’t be its owner any more.` : `Take “${t.name}” off this list? Its link keeps working.`, 'Take off');
  if (!yes) return;
  Tables.remove(t.code);
  showMyTables();
};

// One place for sitting down: from a link, a code, my list, or a new table (no link).
let sitting = false;
function join(link, { key, tableName } = {}) {
  const name = $('nameInput').value.trim();
  if (!name) {
    $('lobbyError').textContent = 'Please type your name first.';
    $('nameInput').focus();
    return;
  }
  if (sitting || joined) return;
  sitting = true;
  waitingForServer(true, 'Connecting…');
  $('lobbyError').textContent = '';
  localStorage.setItem('ct-name', name);
  sessionStorage.setItem('ct-name', name);
  const mine = link ? Tables.get(codeOf(link)) : null;
  sit({ link, name, key: key || mine?.key, tableName: tableName || mine?.name }, (res) => {
    sitting = false;
    waitingForServer(false);
    if (res.error) {
      if (/not found/i.test(res.error)) showHome('No table with that code. Check it, or start your own.');
      else $('lobbyError').textContent = res.error;
      return;
    }
    $('lobby').classList.add('hidden');
    $('game').classList.remove('hidden');
    render();
    rtc.start();
    if (key) toast('Your table is ready. Tap Invite and share the link once: it always works.', 'info');
  });
}
function sit({ link, name, key, tableName }, done) {
  const code = link ? codeOf(link) : null;
  const known = code ? Tables.get(code) : null;
  const playerId = code ? sessionStorage.getItem(`ct-player-${code}`) || known?.playerId : null;
  socket.emit('join', { code: link, name, playerId, key, tableName, settings: known?.settings }, (res) => {
    if (res.ok) {
      sessionStorage.setItem(`ct-player-${res.code}`, res.playerId);
      if (res.name) Tables.save(res.code, { name: res.name, playerId: res.playerId, ...(key ? { key } : {}) });
      joined = { code: res.code, name };
      history.replaceState(null, '', `?room=${encodeURIComponent(tableLink(res.name, res.code))}`);
    }
    done(res);
  });
}
// The host's choices and the table's name, kept for the next time it is set up.
function rememberTable() {
  if (!joined || !state.table) return;
  const { game, teams, decks, cards, timer, theme } = state.settings;
  const now = JSON.stringify([state.table.name, game, teams, decks, cards, timer, theme]);
  if (joined.saved === now) return;
  joined.saved = now;
  Tables.save(state.code, { name: state.table.name, settings: { game, teams, decks, cards, timer, theme } });
  history.replaceState(null, '', `?room=${encodeURIComponent(tableLink(state.table.name, state.code))}`);
}

$('lobbyForm').onsubmit = (e) => {
  e.preventDefault();
  if (document.activeElement === $('tableName')) return $('keepBtn').click();
  const link = new URLSearchParams(location.search).get('room');
  if (!link && $('codeInput').value.trim()) return $('joinBtn').click();
  join(link);
};
$('joinBtn').onclick = () => {
  // a whole link may be pasted here too
  const typed = $('codeInput').value.trim();
  const link = /[?&]room=([^&#\s]+)/.exec(typed)?.[1];
  let code = typed;
  try {
    if (link) code = decodeURIComponent(link);
  } catch { /* a broken link: try it as it is */ }
  if (!code) return ($('lobbyError').textContent = 'Paste the link or type the code your friend shared.');
  join(code);
};
$('keepBtn').onclick = () => {
  const box = $('keepBox');
  if (box.classList.contains('hidden')) {
    box.classList.remove('hidden');
    $('keepBtn').textContent = 'Create it';
    $('keepBtn').classList.add('gold');
    $('sitBtn').classList.remove('gold');
    const me = $('nameInput').value.trim();
    if (!$('tableName').value && me) $('tableName').value = `${me}’s Adda`.slice(0, 24);
    $('tableName').focus();
    $('tableName').select();
    return;
  }
  const tableName = $('tableName').value.trim();
  if (!tableName) {
    $('lobbyError').textContent = 'Give your table a name first.';
    return $('tableName').focus();
  }
  join(null, { key: newKey(), tableName });
};

// Say so when the connection is gone, or slow, instead of taps that do nothing.
let slowTimer = 0;
function waitingForServer(on, text = '') {
  clearTimeout(slowTimer);
  $('offline').classList.add('hidden');
  if (!on) return;
  slowTimer = setTimeout(() => {
    $('offline').textContent = text;
    $('offline').classList.remove('hidden');
  }, 1200);
}
socket.on('disconnect', () => {
  sitting = false; // an answer that was on its way is lost: let them try again
  if (joined) waitingForServer(true, 'Connection lost. Getting you back…');
});

// Rejoin automatically if the connection drops and comes back
socket.on('connect', () => {
  if (!joined) return;
  rtc.reset();
  const { code, name } = joined;
  const wasPlaying = state && state.phase !== 'waiting';
  const mine = Tables.get(code);
  sit({ link: code, name, key: mine?.key, tableName: mine?.name }, (res) => {
    waitingForServer(false);
    if (res.error) {
      joined = null;
      state = null;
      rtc.stopAll();
      return showHome('That table has closed. Start a new one and share the link again.');
    }
    if (res.fresh && wasPlaying) toast('The server restarted, so that game is gone. Everyone’s back in a moment: deal again.', 'info');
    rtc.hello();
    rtc.announceMedia();
  });
});

// The same person opened this table in another window.
socket.on('moved', async () => {
  joined = null;
  rtc.stopAll();
  const here = await ask('You opened this table in another window, so this one has stopped. To sit down as a second player, use a private window or another browser.', 'Play here instead', 'Close');
  if (here) location.reload();
  else location.href = location.pathname;
});

socket.on('error-msg', (m) => {
  if (pending) cancelPending();
  settleCards();
  toast(m);
});
socket.on('player-joined', ({ name }) => toast(`${name} joined!`, 'info'));
socket.on('kicked', async () => {
  await ask('The host removed you from the table.', 'OK', '');
  leave();
});

// ---------- Game state ----------
let selected = null; // the one lifted card
let giveTo = null; // player id while choosing a card to pass
let hold = null; // a finished round still being shown
let hukumShow = null; // the big "Hukum is…" reveal
let freshHand = new Set(); // cards that just arrived in my hand
let flyFrom = new Map(); // card id -> where it starts its flight to the table
let handRows = 1; // tallest hand this game; keeps the table from resizing
let pending = null; // my card, shown on the table before the server confirms it
let turnStart = 0;
let nudged = false;
let sayN = 1; // the number I'm about to say in Bol Bachan
const settingUp = () => state.phase === 'playing' && state.step !== 'play'; // before Hukum is picked

socket.on('state', (s) => {
  const prev = state;
  state = s;
  turnStart = performance.now() - s.turnAge;
  if (joined) joined.name = playerById(s.you)?.name || joined.name;
  rememberTable();
  if (pending && (s.phase !== 'playing' || !s.hand.some((c) => c.id === pending.card.id))) pending = null;
  if (selected && !s.hand.some((c) => c.id === selected)) selected = null;
  if (giveTo && (!playerById(giveTo) || s.phase !== 'playing' || !s.hand.length)) giveTo = null;
  settleCards();

  freshHand = new Set();
  if (prev) {
    const had = new Set(prev.hand.map((c) => c.id));
    s.hand.forEach((c) => !had.has(c.id) && freshHand.add(c.id));
    if (s.phase === 'playing' && prev.phase !== 'playing') {
      Sfx.play('deal');
      endHold(true);
    } else if (prev.deckCount - s.deckCount === 1) Sfx.play('draw');
    if (prev.turnId !== s.turnId || prev.round.n !== s.round.n || prev.phase !== s.phase) {
      nudged = false;
      if (s.turnId === s.you && !hold) setTimeout(() => Sfx.play('turn'), 350);
    }
    if (s.phase !== prev.phase) closePop();
    if (s.phase === 'over' && (prev.phase === 'playing' || (prev.result?.more && !s.result.more)) && !hold) showResult();
  }
  render(!!prev);
});

socket.on('hukum-set', ({ suit, by }) => {
  hukumShow = { suit, by };
  Sfx.play('win');
  setTimeout(() => {
    hukumShow = null;
    render();
  }, 2300);
});

socket.on('time-up', ({ playerId, name, said }) => {
  if (pending && playerId === state?.you) cancelPending();
  const did = { bid: `you said ${plural(said ?? 1, 'round')}`, hukum: 'Hukum was picked for you' }[state?.step] || 'your lowest card was played';
  toast(playerId === state?.you ? `Time’s up: ${did}` : `${name} ran out of time`, 'info');
});

socket.on('reaction', ({ playerId, key }) => {
  const node = seatNodes.get(playerId);
  if (!node || !REACTIONS[key]) return;
  node.querySelector('.react')?.remove();
  const el = document.createElement('span');
  el.className = `react${/^[A-Z]/.test(REACTIONS[key]) ? '' : ' emoji'}`;
  el.textContent = REACTIONS[key];
  node.appendChild(el);
  setTimeout(() => el.remove(), 3000);
});

// A finished round stays on the table for a moment: the winning card glows,
// then the cards sweep to the winner and the next round begins by itself.
socket.on('round-result', (r) => {
  endHold(true);
  pending = null;
  hold = { ...r, step: 'land', timers: [] };
  const at = (ms, fn) => hold.timers.push(setTimeout(fn, ms));
  render(true);
  at(320, () => {
    hold.step = 'win';
    Sfx.play('win');
    render();
  });
  at(1500, sweep);
  at(1880, () => endHold());
});

function sweep() {
  if (!hold) return;
  hold.step = 'sweep';
  Sfx.play('fly');
  const home = seatNodes.get(hold.winnerId)?.querySelector('.bubble').getBoundingClientRect();
  const pile = hold.team != null ? document.querySelector(`.team.t${hold.team}`)?.getBoundingClientRect() : null;
  hold.played.forEach((x, i) => {
    const el = spotNodes.get(x.card.id);
    const to = pile && x.card.rank === '10' ? pile : home;
    if (!el || !to) return;
    const b = el.getBoundingClientRect();
    const dx = to.left + to.width / 2 - (b.left + b.width / 2);
    const dy = to.top + to.height / 2 - (b.top + b.height / 2);
    el.animate([{ transform: getComputedStyle(el).transform }, { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(.3)`, opacity: 0.25 }],
      { duration: 260, delay: Math.min(i * 15, 90), easing: 'ease-in', fill: 'forwards' });
  });
  hold.timers.push(setTimeout(() => {
    if (!hold) return;
    hold.step = 'done';
    render();
  }, 350));
}

function endHold(quiet) {
  if (!hold) return;
  hold.timers.forEach(clearTimeout);
  hold = null;
  clearSpots();
  if (quiet) return;
  render(true);
  if (state.phase === 'over') showResult();
  else if (state.turnId === state.you) Sfx.play('turn');
}

function showResult() {
  const r = state.result;
  if (!r) return;
  if (r.more) return Sfx.play('win'); // only the end of a deal
  Sfx.play(r.winners.length ? 'match' : 'deal');
  if (r.winners.length) confettiBurst(r.winners.includes(state.you) ? 110 : 55);
}

// ---------- Drawing the table ----------
function render(animate = false) {
  if (!state || !joined) return;
  $('game').dataset.theme = state.settings.theme;
  $('game').classList.toggle('wait', state.phase === 'waiting');
  $('roomCode').textContent = state.table?.name || state.code;
  $('roomCode').classList.toggle('named', !!state.table);
  document.title = `${state.turnId === state.you ? '● Your turn · ' : ''}${state.table?.name || 'Card Table'}`;
  renderSeats();
  renderStrip();
  renderHand();
  layout();
  renderSpots(animate);
  renderDeck();
  renderCenter();
  fitCenter();
  renderBoard();
  tick();
}

const others = () => {
  const i = state.players.findIndex((p) => p.id === state.you);
  return [...state.players.slice(i + 1), ...state.players.slice(0, i)];
};

// Positions: everyone else goes round the far side of the table in seat order,
// evenly spaced along its edge. My own picture sits beside my hand.
let geo = null;
function layout() {
  const stage = $('stage');
  const W = stage.clientWidth;
  const H = stage.clientHeight;
  if (!W || !H) return;
  const list = others();
  const m = list.length;
  const tall = W < 640 && innerHeight > innerWidth * 0.9;
  const short = innerHeight < 500;
  // On phones, whenever the middle is full of buttons, friends sit in a line at the top.
  const lineUp = (tall || short) && !hold && (state.phase === 'waiting' || settingUp());
  $('game').classList.toggle('tall', tall);
  $('game').classList.toggle('short', short);
  $('game').classList.toggle('lineup', lineUp);
  $('game').classList.remove('low');
  const clamp = (lo, v, hi) => Math.max(lo, Math.min(hi, v));
  if (lineUp) return layoutLine(W, H, list, tall, clamp);
  let b = tall ? clamp(42, Math.min(W * 0.165, H * 0.15), 72) : clamp(40, H * 0.19, 88);
  if (m > 5) b = Math.max(36, b * (tall ? (m > 8 ? 0.62 : 0.76) : m > 8 ? 0.7 : 0.85));
  const lab = m > 7 || b < 46 ? 28 : 40; // name + card count under the picture
  stage.classList.toggle('tiny', lab === 28);
  const top = b * 0.78;
  const side = tall ? b * 0.42 : b * 0.95 + 12;
  let tw = W - 2 * side;
  let th = H - top - 8;
  if (tall) th = Math.min(th, tw * 1.35);
  else {
    th = Math.min(th, 470);
    tw = Math.min(tw, th * (short ? 3.4 : 2.5));
  }
  const cx = W / 2;
  const cy = top + (H - top - 8) / 2;
  const ph = clamp(46, th * (tall ? 0.21 : 0.25) * (m > 6 ? (tall ? 0.62 : 0.8) : 1), 104);
  const pw = ph / 1.45;
  const labelW = b + (tall || lab === 28 ? 24 : 44);
  stage.style.setProperty('--b', `${b}px`);
  stage.style.setProperty('--lab', `${labelW}px`);
  stage.style.setProperty('--pw', `${pw}px`);
  Object.assign($('table').style, { left: `${cx - tw / 2}px`, top: `${cy - th / 2}px`, width: `${tw}px`, height: `${th}px` });

  // equal distances along the arc from lower left, over the top, to lower right
  const half = (m <= 1 ? 0 : m === 2 ? (tall ? 46 : 58) : m === 3 ? (tall ? 66 : 90) : tall ? Math.min(118, 72 + (m - 4) * 11) : Math.min(116, 98 + (m - 4) * 6)) * (Math.PI / 180);
  const rx = tw / 2 + b * (tall ? 0.02 : 0.16);
  const ry = th / 2 + b * 0.16;
  const at = (a) => [cx + rx * Math.sin(a), cy - ry * Math.cos(a)];
  const steps = 240;
  const len = [0];
  for (let i = 1; i <= steps; i++) {
    const p = at(-half + (2 * half * (i - 1)) / steps);
    const q = at(-half + (2 * half * i) / steps);
    len.push(len[i - 1] + Math.hypot(q[0] - p[0], q[1] - p[1]));
  }
  const spots = new Map();
  list.forEach((p, i) => {
    const want = m === 1 ? len[steps] / 2 : (len[steps] * i) / (m - 1);
    const k = m === 1 ? steps / 2 : Math.max(0, len.findIndex((v) => v >= want - 0.001));
    let [x, y] = at(-half + (2 * half * k) / steps);
    x = clamp(labelW / 2 + 2, x, W - labelW / 2 - 2);
    y = clamp(b / 2 + 4, y, H - b / 2 - lab - 4);
    const node = seatNodes.get(p.id);
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
    node.classList.toggle('flip', x > W * 0.7);
    // the card lands in front of the seat, clear of the picture and the name
    const ux = cx - x;
    const uy = cy - y;
    const d = Math.hypot(ux, uy) || 1;
    const tx = (b / 2 + pw / 2 + 18) / (Math.abs(ux / d) || 1e-6);
    const ty = (uy > 0 ? b / 2 + lab + ph / 2 + 4 : b / 2 + ph / 2 + 6) / (Math.abs(uy / d) || 1e-6);
    const t = Math.min(tx, ty, d * 0.8);
    spots.set(p.id, { x: x + (ux / d) * t, y: y + (uy / d) * t, r: clamp(-8, (x - cx) / 40, 8) });
  });
  const mine = { x: cx, y: cy + th / 2 - 15 - ph / 2 - 8, r: 0 };
  spots.set(state.you, mine);
  Object.assign($('mySpot').style, { left: `${mine.x}px`, top: `${mine.y}px` });
  const off = Math.max(pw * 1.75, tw * (tall ? 0.25 : 0.15));
  // a small phone, or one held sideways, has no room above my card: the message goes on the table's near edge
  const low = (short || (tall && H < 340)) && !hukumShow && ((state.phase === 'playing' && !settingUp()) || !!hold);
  $('game').classList.toggle('low', low);
  Object.assign($('deck').style, { left: `${cx - off}px`, top: `${mine.y - 14}px` });
  Object.assign($('hukum').style, { left: `${cx + off}px`, top: `${mine.y}px` });
  const topCard = m ? Math.min(...list.map((p) => spots.get(p.id).y)) + ph / 2 : cy - th / 2;
  const midY = settingUp() && !hold ? cy + th * (tall ? 0.16 : 0.1) : state.phase === 'playing' ? clamp(cy - th * 0.12, (topCard + mine.y - ph / 2) / 2, cy + th * 0.12) : cy + (tall ? th * 0.1 : short ? th * 0.14 : lab * 0.4);
  Object.assign($('center').style, { left: `${cx}px`, top: `${low ? cy + th / 2 - 4 : midY}px`, width: `${tw * (low ? 0.9 : short ? 1 : tall ? (m > 6 && state.phase === 'playing' ? 0.46 : 0.8) : 0.66)}px` });
  geo = { spots, cx, cy, room: 0 };
}

function layoutLine(W, H, list, tall, clamp) {
  const stage = $('stage');
  const m = list.length;
  const rows = tall && m > 5 ? 2 : 1;
  const perRow = Math.max(1, Math.ceil(m / rows));
  const cell = Math.min(W / perRow, tall ? 96 : 104);
  const b = clamp(32, cell - 16, tall ? clamp(38, H * 0.13, 68) / (rows > 1 ? 1.15 : 1) : clamp(34, H * 0.24, 56));
  const lab = !tall || cell < 72 ? 28 : 40;
  const pitch = b + lab + 6;
  const seatsH = m ? rows * pitch + 6 : 0;
  const slack = Math.max(0, H - seatsH - 430) * 0.4; // a long phone: not everything at the very top
  stage.classList.toggle('tiny', lab === 28);
  stage.style.setProperty('--b', `${b}px`);
  stage.style.setProperty('--lab', `${cell - 4}px`);
  const cx = W / 2;
  const spots = new Map([[state.you, { x: cx, y: H - 40, r: 0 }]]);
  list.forEach((p, i) => {
    const row = Math.floor(i / perRow);
    const inRow = row === rows - 1 ? m - perRow * row : perRow;
    const x = cx + ((i % perRow) - (inRow - 1) / 2) * cell;
    const y = slack + 8 + row * pitch + b / 2;
    const node = seatNodes.get(p.id);
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
    node.classList.toggle('flip', x > W * 0.7);
    spots.set(p.id, { x, y, r: 0 });
  });
  const top = slack + seatsH;
  const room = Math.min(H - top - 4, 480);
  const edge = top - (m ? lab + b * 0.4 : 0); // friends sit at the far edge of the table
  Object.assign($('table').style, { left: '6px', top: `${edge}px`, width: `${W - 12}px`, height: `${top + room - edge}px` });
  Object.assign($('center').style, { left: `${cx}px`, top: `${top + room / 2}px`, width: `${Math.min(W - 16, tall ? 380 : 660)}px` });
  geo = { spots, cx, cy: top + room / 2, room };
}
// On a small phone the rows that are also under "change" make room for the rest.
function fitCenter() {
  const c = $('center');
  c.classList.remove('slim', 'slimmer');
  c.style.removeProperty('--fit');
  if (!geo?.room) return;
  for (const less of ['slim', 'slimmer']) if (c.offsetHeight > geo.room) c.classList.add(less);
  if (c.offsetHeight > geo.room) c.style.setProperty('--fit', Math.max(0.7, geo.room / c.offsetHeight));
}

// Seats are keyed page elements so video keeps playing between updates.
const seatNodes = new Map();
const MIC_ICON = '<svg viewBox="0 0 24 24"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z"/><path d="M19 11a7 7 0 0 1-14 0"/><path d="M12 18v3"/></svg>';
function renderSeats() {
  const seen = new Set();
  for (const p of state.players) {
    seen.add(p.id);
    const isMe = p.id === state.you;
    let node = seatNodes.get(p.id);
    if (!node) {
      node = document.createElement('div');
      node.className = 'seat';
      node.innerHTML = `<button class="bubble"><svg class="ring" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="46"/><circle class="run" cx="50" cy="50" r="46" pathLength="100"/></svg>
        <span class="avatar"></span><video autoplay playsinline muted class="hidden"></video></button>
        <span class="badge crown" title="Host">👑</span><span class="badge wins"></span><span class="badge mic"></span>
        <div class="nm"></div><div class="ct"></div>`;
      node.querySelector('.bubble').onclick = (e) => {
        e.stopPropagation();
        if (isMe) openReactions(node);
        else openPlayerMenu(p.id, node);
      };
      seatNodes.set(p.id, node);
      (isMe ? $('meSlot') : $('seats')).appendChild(node);
    }
    const cls = (name, on) => node.classList.toggle(name, !!on);
    const isTurn = state.turnId === p.id && !hold;
    if (isTurn && node.dataset.turn !== `${state.gameNo}:${state.round.n}:${Math.round(turnStart / 1500)}`) {
      node.dataset.turn = `${state.gameNo}:${state.round.n}:${Math.round(turnStart / 1500)}`;
      const run = node.querySelector('.run');
      run.style.animation = 'none';
      void run.getBoundingClientRect();
      const secs = state.settings.timer; // a few steps a second: smooth enough, and light on phones
      run.style.animation = secs ? `ring ${secs}s steps(${secs * 4}) ${-(performance.now() - turnStart) / 1000}s both` : 'none';
    }
    cls('turn', isTurn);
    cls('offline', !p.connected);
    cls('idle', p.waiting || p.sittingOut);
    cls('team-0', p.team === 0);
    cls('team-1', p.team === 1);
    node.querySelector('.avatar').textContent = p.bot ? '🤖' : (p.name[0] || '?').toUpperCase();
    node.querySelector('.nm').textContent = isMe ? 'You' : p.name;
    node.querySelector('.bubble').setAttribute('aria-label', isMe ? 'You: send a reaction' : `${p.name}: options`);
    node.querySelector('.crown').classList.toggle('hidden', p.id !== state.hostId);

    const wins = p.wins - (hold && hold.winnerId === p.id && hold.step !== 'done' && state.history.at(-1)?.n === hold.n ? 1 : 0);
    const w = node.querySelector('.wins');
    const said = state.game.bid && !settingUp() ? p.bid : null;
    const count = said === null ? String(wins) : `${wins}/${said}`;
    w.classList.toggle('hidden', (!wins && said === null) || state.phase !== 'playing' && !hold);
    if (w.textContent !== count) {
      if (w.textContent !== '' && wins > parseInt(w.textContent, 10)) {
        w.classList.remove('pop');
        void w.offsetWidth;
        w.classList.add('pop');
      }
      w.textContent = count;
      w.title = `${plural(wins, 'round')} won${said === null ? '' : `, said ${said}`}`;
    }

    const link = isMe || !p.connected ? null : rtc.linkState(p.socketId);
    const bad = link === 'failed' || link === 'disconnected';
    const mic = node.querySelector('.mic');
    mic.classList.toggle('hidden', !bad && !p.media.mic);
    mic.classList.toggle('bad', bad);
    setHTML(mic, bad ? '!' : MIC_ICON);
    mic.title = bad ? 'Voice and video could not connect to this player' : 'Microphone on';

    const video = node.querySelector('video');
    const stream = isMe ? rtc.localVideoStream() : rtc.streamFor(p.socketId);
    const showVideo = p.media.cam && stream && stream.getVideoTracks().length > 0;
    if (showVideo && video.srcObject !== stream) video.srcObject = stream;
    video.classList.toggle('hidden', !showVideo);
    video.classList.toggle('mirror', isMe);
  }
  for (const [id, node] of seatNodes) {
    if (!seen.has(id)) {
      node.remove();
      seatNodes.delete(id);
    }
  }
}

function seatText(p) {
  if (!p.connected) return p.cardCount ? `Back soon? ${plural(p.cardCount, 'card')} kept` : state.phase === 'playing' ? 'Reconnecting…' : 'Away';
  if (state.phase !== 'playing') return p.sittingOut ? 'sitting out' : '';
  if (p.sittingOut) return 'sitting out';
  if (p.waiting) return 'next game';
  if (settingUp() && p.bid !== null) return p.id === state.you ? `you say ${p.bid}` : `says ${p.bid}`;
  // singles: everyone keeps their own 10s
  const now = hold && hold.step !== 'done' && hold.winnerId === p.id ? hold.played.filter((x) => x.card.rank === '10').length : 0;
  const tens = state.game.goal === 'ten' && !state.game.teams && p.tens - now > 0 ? plural(p.tens - now, 'ten') : '';
  // everyone always holds the same number of cards in these games, so show points
  const pts = state.game.deals && !state.game.teams && p.points !== null ? `${plural(p.points, 'point')}` : '';
  if (p.id === state.you) return tens || pts;
  return [(pts || plural(p.cardCount, 'card')) + (p.revealed ? ' 👁' : ''), tens].filter(Boolean).join(' · ');
}

// Once a second: the turn clock, if the host set one. The last ten seconds count
// down under the picture, and the player whose turn it is gets a nudge.
function tick() {
  if (!state || !joined) return;
  const age = Math.max(0, Math.floor((performance.now() - turnStart) / 1000));
  const left = state.settings.timer ? Math.max(0, state.settings.timer - age) : Infinity;
  for (const p of state.players) {
    const node = seatNodes.get(p.id);
    if (!node) continue;
    const slow = state.turnId === p.id && !hold && left <= 10;
    node.classList.toggle('slow', slow);
    const ct = node.querySelector('.ct');
    const text = slow && p.connected ? `${left} sec` : seatText(p);
    if (ct.textContent !== text) ct.textContent = text;
  }
  if (state.turnId === state.you && left <= 10 && !nudged && !hold && !pending) {
    nudged = true;
    navigator.vibrate?.([200, 100, 200]);
    Sfx.play('turn');
    renderCenter();
  }
}
setInterval(tick, 1000);

// ---------- Cards on the table ----------
const spotNodes = new Map();
function clearSpots() {
  for (const el of spotNodes.values()) el.remove();
  spotNodes.clear();
}
function renderSpots(animate) {
  if (!geo) return;
  const played = hold ? hold.played : state.phase === 'playing' ? [...state.round.played, ...(pending ? [pending] : [])] : [];
  const keep = new Set(played.map((x) => x.card.id));
  for (const [id, el] of spotNodes) {
    if (keep.has(id)) continue;
    el.remove();
    spotNodes.delete(id);
  }
  if (hold && (hold.step === 'sweep' || hold.step === 'done')) return;
  played.forEach((x, i) => {
    const pos = geo.spots.get(x.playerId) || { x: geo.cx, y: geo.cy, r: 0 };
    let el = spotNodes.get(x.card.id);
    const isNew = !el;
    if (isNew) {
      el = cardEl(x.card);
      el.classList.add('spot');
      el.title = `${nameOf(x.playerId)}: ${cardName(x.card)}`;
      spotNodes.set(x.card.id, el);
      $('spots').appendChild(el);
    }
    el.style.left = `${pos.x}px`;
    el.style.top = `${pos.y}px`;
    el.style.setProperty('--r', `${pos.r}deg`);
    const showing = hold && hold.step !== 'land';
    const trump = hold ? hold.trump : state.trump;
    const lead = played[0].card.suit;
    el.classList.toggle('lead', !hold && i === state.round.winningIdx && played.length > 1);
    el.classList.toggle('trump', !showing && trump === x.card.suit && lead !== trump);
    el.classList.toggle('win', showing && i === hold.winnerIdx);
    el.classList.toggle('lose', !!showing && i !== hold.winnerIdx);
    if (isNew && animate) {
      Sfx.play('card');
      const from = flyFrom.get(x.card.id)
        || $('hand').querySelector(`[data-id="${x.card.id}"]`)?.getBoundingClientRect()
        || seatNodes.get(x.playerId)?.querySelector('.bubble').getBoundingClientRect();
      const to = el.getBoundingClientRect();
      if (from) {
        const dx = from.left + from.width / 2 - (to.left + to.width / 2);
        const dy = from.top + from.height / 2 - (to.top + to.height / 2);
        el.animate([
          { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) rotate(-14deg) scale(${x.playerId === state.you ? 1.1 : 0.5})` },
          { transform: `translate(-50%, -50%) rotate(${pos.r}deg)` },
        ], { duration: x.playerId === state.you ? 170 : 260, easing: 'cubic-bezier(.2,.8,.3,1)' });
      }
      flyFrom.delete(x.card.id);
    }
  });
}

function renderDeck() {
  const show = state.phase === 'playing' && !settingUp() && state.deckCount > 0;
  const can = show && state.canDraw && !hold;
  $('deck').classList.toggle('hidden', !show);
  $('deck').classList.toggle('can', can);
  $('deckLabel').textContent = can ? 'Tap to draw' : `${state.deckCount} left`;
  $('deck').setAttribute('aria-label', can ? 'Draw a card from the deck' : `Deck, ${state.deckCount} cards left`);

  const h = $('hukum');
  const on = state.phase === 'playing' && state.game.hukum && !settingUp();
  h.classList.toggle('hidden', !on || (!!hukumShow));
  h.classList.toggle('unset', !state.trump);
  if (on) setHTML(h, state.trump ? `<span class="${isRed(state.trump) ? 'red' : ''}">${SUIT_SYMBOL[state.trump]}</span>Hukum` : 'Hukum<br>not set');
}
$('deck').onclick = (e) => {
  e.stopPropagation();
  if (state.turnId !== state.you) return toast('Not your turn yet', 'info');
  socket.emit('draw');
};

// ---------- The middle: waiting room, whose turn, round winner ----------
const readyPlayers = () => state.players.filter((p) => p.connected && !p.sittingOut);
// Games that deal 5, 6, 7… use as many packs as the biggest deal needs.
const packs = () => Math.max(state.settings.decks, state.game.deals ? Math.ceil((readyPlayers().length * Math.max(...state.game.deals)) / 52) : 1);
function cardsEach() {
  if (state.nextDeal) return state.nextDeal.cards;
  const most = Math.floor((52 * state.settings.decks) / Math.max(1, readyPlayers().length));
  return state.game.all || !state.settings.cards ? most : Math.min(state.settings.cards, most);
}

function renderCenter() {
  const c = $('center');
  if (hukumShow && state.phase === 'playing') {
    return setHTML(c, `<div class="big-hukum"><span class="${isRed(hukumShow.suit) ? 'red' : ''}">${SUIT_SYMBOL[hukumShow.suit]}</span><div>Hukum is<br>${SUIT_WORD[hukumShow.suit]}</div></div>`);
  }
  if (hold) {
    if (hold.step === 'land') return setHTML(c, '');
    const me = hold.winnerId === state.you;
    return setHTML(c, `<div class="pill mine">${me ? 'You win' : `${escapeHtml(hold.winner)} wins`} the round with ${hold.card}</div>`);
  }
  if (state.phase === 'waiting') return setHTML(c, waitingHtml());
  if (state.phase !== 'playing') return setHTML(c, '');

  if (giveTo) {
    return setHTML(c, `<div class="pill mine">Tap a card to give ${escapeHtml(nameOf(giveTo))}</div><button class="pillbtn" data-act="cancel-give">Cancel</button>`);
  }
  const me = playerById(state.you);
  const tp = playerById(state.turnId);
  if (!tp) return setHTML(c, '');
  if (pending) return setHTML(c, '');
  if (settingUp()) return setHTML(c, setupHtml(tp));
  if (state.turnId === state.you) {
    const suit = state.round.leadSuit;
    const has = suit && state.hand.some((x) => x.suit === suit);
    let text = 'Your turn';
    if (!state.hand.length) text = 'You have no cards: tap the deck';
    else if (!suit) text = 'Your turn · you start';
    else if (has) text = `Your turn · follow ${suitText(suit)}`;
    else if (state.game.hukum && !state.trump) text = `No ${SUIT_SYMBOL[suit]} · the suit you play becomes Hukum`;
    else text = state.canDraw ? `No ${SUIT_SYMBOL[suit]} · draw, or play any card` : `No ${SUIT_SYMBOL[suit]} · play any card`;
    return setHTML(c, `<div class="pill mine wrap${nudged ? ' nudge' : ''}">${nudged ? `Your turn, ${escapeHtml(me.name)}!` : text}</div>`);
  }
  const skip = amHost() ? `<button class="pillbtn" data-act="skip">Skip ${escapeHtml(tp.name)}</button>` : '';
  const text = !tp.connected ? `Waiting for ${tp.name} to come back…` : me.waiting ? `${tp.name}’s turn · you’re in the next game` : `${tp.name}’s turn`;
  return setHTML(c, `<div class="pill wrap">${escapeHtml(text)}</div>${skip}`);
}

// The next number up (by 1) or down (by -1) that I may say, or null.
function nextSay(by) {
  let n = sayN + by;
  if (n === state.blocked) n += by;
  return n >= 0 && n <= state.count ? n : null;
}

// Before the first round of Rang and Bol Bachan.
function setupHtml(tp) {
  const bidding = state.step === 'bid';
  if (state.turnId !== state.you) {
    const skip = amHost() ? `<button class="pillbtn" data-act="skip">Skip ${escapeHtml(tp.name)}</button>` : '';
    const text = !tp.connected ? `Waiting for ${tp.name} to come back…` : bidding ? `${tp.name} is saying how many rounds they’ll win…` : `${tp.name} is picking Hukum…`;
    return `<div class="pill wrap">${escapeHtml(text)}</div>${skip}`;
  }
  if (bidding) {
    sayN = Math.max(0, Math.min(sayN, state.count));
    if (sayN === state.blocked) sayN = nextSay(1) ?? nextSay(-1);
    const why = state.blocked !== null ? `You’re last, so you can’t say ${state.blocked}: the numbers can’t add up to ${state.count}` : `Said so far: ${state.said}`;
    return `<div class="pill mine wrap">How many of the ${state.count} rounds will you win?</div>
      <div class="say"><button data-act="say-by" data-by="-1" aria-label="Fewer" ${nextSay(-1) === null ? 'disabled' : ''}>−</button><output>${sayN}</output><button data-act="say-by" data-by="1" aria-label="More" ${nextSay(1) === null ? 'disabled' : ''}>+</button><button class="gold" data-act="say">Say ${sayN}</button></div><p class="waitline">${why}</p>`;
  }
  const suits = SUIT_ORDER.filter((x) => state.hand.some((c) => c.suit === x));
  return `<div class="pill mine wrap">${state.game.bid ? 'You said the most: pick' : 'Pick'} Hukum from your cards</div>
    <div class="suits">${suits.map((x) => `<button class="${isRed(x) ? 'red' : ''}" data-act="hukum" data-v="${x}" aria-label="${SUIT_WORD[x]}">${SUIT_SYMBOL[x]}</button>`).join('')}</div>`;
}

const TIMERS = [0, 30, 60, 90, 120];
const timerText = (t = state.settings.timer) => (t ? `${t} sec` : 'off');
const timerRow = () => `<div class="timerow clock"><span>Turn timer</span>${TIMERS.map((t) => `<button data-act="timer" data-v="${t}" aria-pressed="${t === state.settings.timer}" aria-label="${t ? `${t} seconds` : 'No limit'}">${t || 'Off'}</button>`).join('')}</div>`;
const botRow = () => {
  const now = state.players.filter((p) => p.bot).length;
  return `<div class="timerow helpers"><span>Computer players</span>${[0, 1, 2, 3].map((n) => `<button data-act="bots" data-v="${n}" aria-pressed="${n === now}">${n}</button>`).join('')}</div>`;
};
const modeRow = () => `<div class="timerow"><span>Play as</span>${[[false, 'Singles'], [true, 'Teams']].map(([on, t]) => `<button data-act="mode" data-v="${on ? 1 : ''}" aria-pressed="${on === state.game.teams}">${t}</button>`).join('')}</div>`;
function waitingHtml() {
  const n = readyPlayers().length;
  if (!amHost()) {
    return `<div class="pill">${escapeHtml(state.game.name)} · ${state.game.teams ? 'teams' : 'singles'}</div><p class="waitline">Waiting for ${escapeHtml(hostName())} to deal…${state.settings.timer ? ` · turn timer ${timerText()}` : ''}</p>`;
  }
  const chips = state.games.map((g) => `<button data-act="game" data-id="${g.id}" aria-pressed="${g.id === state.game.id}">${escapeHtml(g.short)}</button>`).join('');
  const odd = state.game.teams && n % 2;
  const line = n < 2 ? 'Invite friends, or <button class="link" data-act="options">add computer players</button>'
    : odd ? `${plural(n, 'player')}: teams need an even number. <button class="link" data-act="options">Add a computer player</button>, choose Singles, or tap someone to let them sit out.`
    : `${plural(n, 'player')}${$('game').classList.contains('short') ? ` · ${state.game.teams ? 'teams' : 'singles'}` : ''}${packs() > 1 ? ` · ${packs()} packs` : ''} · ${plural(cardsEach(), 'card')} each · <button class="link" data-act="options">change</button>`;
  return `<div class="chips">${chips}</div>${modeRow()}<button class="gold big" data-act="deal" ${n < 2 || odd ? 'disabled' : ''}>Deal cards</button>${botRow()}${timerRow()}<p class="waitline">${line}</p>`;
}

// ---------- Scoreboard ----------
const dots = (won, games) => (games > 8 ? '' : `<span class="dots" aria-hidden="true">${Array.from({ length: games }, (_, i) => `<i class="${i < won ? 'on' : ''}"></i>`).join('')}</span>`);
const joinNames = (ids, sep = ' and ') => {
  const names = ids.map((id) => (id === state.you ? 'You' : (state.result?.rows || state.evening?.rows || []).find((r) => r.id === id)?.name || '?'));
  names.sort((a, b) => (b === 'You') - (a === 'You'));
  return names.length > 2 && sep === ' and ' ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join(sep);
};
const verb = (ids, one, many) => (ids.length === 1 && ids[0] !== state.you ? one : many);

function tonightLine(rows) {
  const top = Math.max(...rows.map((r) => r.tonight));
  if (!top) return '';
  const lead = rows.filter((r) => r.tonight === top);
  const next = Math.max(0, ...rows.filter((r) => r.tonight < top).map((r) => r.tonight));
  const ids = lead.map((r) => r.id);
  if (lead.length > 1) return `${joinNames(ids)} share the lead tonight`;
  return `${joinNames(ids)} ${verb(ids, 'leads', 'lead')} the evening by ${top - next === 1 ? 'one game' : plural(top - next, 'game')}`;
}

// Between two deals: what this deal brought, everyone's points, and what comes next.
function standingsHtml(r) {
  const next = state.nextDeal;
  const lead = !r.winners.length || r.winners.length === r.rows.filter((x) => x.score !== null).length ? `Level after deal ${r.deal}`
    : `${joinNames(r.winners, r.teams ? ' + ' : ' and ')} ${verb(r.winners, 'leads', 'lead')} after deal ${r.deal}`;
  const sub = [r.teams ? `${plural(Math.max(...r.teams.totals), 'point')} to ${minus(Math.min(...r.teams.totals))}` : '',
    `Next: ${plural(next.cards, 'card')} each${next.firstId ? `, ${next.firstId === state.you ? 'you say' : `${nameOf(next.firstId)} says`} first` : ''}`].filter(Boolean).join(' · ');
  const signed = (n) => (n > 0 ? `+${n}` : minus(n));
  const rows = r.rows.map((x) => `<tr class="${r.winners.includes(x.id) ? 'best' : ''}"><td>${x.team === null ? '' : `<span class="tm t${x.team}"></span>`}${x.id === state.you ? 'You' : escapeHtml(x.name)}</td>
      <td>${x.deal === null ? '–' : signed(x.deal)}${x.deal === null || x.bid === null ? '' : `<small>said ${x.bid}, won ${x.wins}</small>`}</td><td>${x.score === null ? '–' : plural(x.score, 'point')}</td></tr>`).join('');
  return `<div class="score"><h2>${escapeHtml(lead)}</h2><p>${escapeHtml(sub)}</p>
      <table><thead><tr><th>Player</th><th>This deal</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="actions">${amHost()
        ? `<button class="gold big" data-act="deal">Deal ${plural(next.cards, 'card')}</button><button data-act="finish">Finish game</button>${timerRow()}`
        : `<p class="waitline">Waiting for ${escapeHtml(hostName())} to deal the next cards…</p>`}</div></div>`;
}

function renderBoard() {
  const b = $('board');
  const show = !hold && (state.phase === 'over' || state.phase === 'evening');
  b.classList.toggle('hidden', !show);
  if (!show) return (b._html = null);
  if (state.phase === 'over') {
    const r = state.result;
    if (r.more) return setHTML(b, standingsHtml(r));
    const title = !r.winners.length ? `Game ${r.no} is a tie`
      : r.teams ? `${joinNames(r.winners, ' + ')} win game ${r.no}!`
      : r.winners.length > 1 ? `${joinNames(r.winners)} share game ${r.no}`
      : `${joinNames(r.winners)} ${verb(r.winners, 'wins', 'win')} game ${r.no}!`;
    const sub = [r.teams ? `${plural(Math.max(...r.teams.totals), r.goal)} to ${minus(Math.min(...r.teams.totals))}` : '', tonightLine(r.rows)].filter(Boolean).join(' · ');
    const rows = r.rows.map((x) => `<tr class="${r.winners.includes(x.id) ? 'best' : ''}"><td>${x.team === null ? '' : `<span class="tm t${x.team}"></span>`}${x.id === state.you ? 'You' : escapeHtml(x.name)}</td>
      <td>${x.score === null ? '–' : plural(x.score, r.goal)}</td><td>${dots(x.tonight, r.no)}</td><td>${x.tonight} won</td></tr>`).join('');
    setHTML(b, `<div class="score"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(sub)}</p>
      <table><thead><tr><th>Player</th><th>This game</th><th>${r.no > 8 ? '' : 'Tonight'}</th><th>${r.no > 8 ? 'Tonight' : ''}</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="actions">${amHost()
        ? '<button class="gold big" data-act="deal">Play again</button><button data-act="end-evening">End the evening</button><button class="link" data-act="choose">Choose another game</button>' + timerRow()
        : `<p class="waitline">Waiting for ${escapeHtml(hostName())} to deal again…</p>`}</div></div>`);
  } else {
    const e = state.evening;
    const title = !e.winners.length ? 'What a night!' : e.winners.length > 1 ? `${joinNames(e.winners)} share the evening!` : `${joinNames(e.winners)} ${verb(e.winners, 'wins', 'win')} the evening!`;
    const rows = e.rows.map((x) => `<tr class="${e.winners.includes(x.id) ? 'best' : ''}"><td>${x.id === state.you ? 'You' : escapeHtml(x.name)}</td><td>${dots(x.tonight, e.games)}</td><td>${x.tonight} won</td></tr>`).join('');
    setHTML(b, `<div class="score"><div class="trophy" aria-hidden="true">🏆</div><h2>${escapeHtml(title)}</h2><p>${plural(e.games, 'game')} played</p>
      <table><tbody>${rows}</tbody></table>
      <div class="actions"><button class="gold big" data-act="share">Share picture</button>${amHost() ? '<button data-act="new-evening">Start a new evening</button>' : ''}</div></div>`);
  }
}

// ---------- Under the table: rounds so far, and each team's tens ----------
function renderStrip() {
  const s = $('strip');
  if (state.phase !== 'playing' && !hold) return setHTML(s, '');
  const waitingForSweep = hold && hold.step !== 'done';
  const rounds = state.history.filter((h) => !(waitingForSweep && h.n === hold.n));
  let html = '';
  if (state.game.teams && !settingUp()) {
    html += [0, 1].map((k) => {
      const mine = playerById(state.you)?.team === k;
      const names = state.players.filter((p) => p.team === k).sort((a, b) => (b.id === state.you) - (a.id === state.you)).map((p) => escapeHtml(nameOf(p.id))).join(' + ');
      let tens = state.teamTenCards[k];
      if (waitingForSweep && hold.team === k) {
        const now = new Set(hold.played.map((x) => x.card.id));
        tens = tens.filter((t) => !now.has(t.id));
      }
      const wins = state.teamWins[k] - (waitingForSweep && hold.team === k ? 1 : 0);
      const score = state.game.goal === 'ten' ? plural(tens.length, 'ten') : state.game.deals ? `${plural(wins, 'round')} · ${plural(state.players.reduce((n, p) => n + (p.team === k ? p.points || 0 : 0), 0), 'point')}` : plural(wins, 'round');
      return { mine, html: `<div class="team t${k}">${names} <span>${score}</span>${tens.map(cardHtml).join('')}</div>` };
    }).sort((a, b) => b.mine - a.mine).map((x) => x.html).join('');
  }
  if (rounds.length) {
    html += `<div class="rounds"><small>ROUNDS</small>${rounds.map((h) => `<button data-act="round" data-n="${h.n}">${h.n} · ${escapeHtml(h.winnerId === state.you ? 'You' : h.winner)}</button>`).join('')}</div>`;
  }
  if (setHTML(s, html)) {
    const r = s.querySelector('.rounds');
    if (r) r.scrollLeft = r.scrollWidth; // the latest round is always in sight
  }
  return undefined;
}

function openRound(n) {
  const h = state.history.find((x) => x.n === n);
  if (!h) return;
  openSheet(`Round ${h.n}: ${h.winner} won with ${h.card}`, `<p class="note">${escapeHtml(h.reason ? `The ${h.reason}` : '')}. Cards in the order they were played.</p>
    <div class="trick">${h.played.map((x, i) => `<div class="one ${i === h.winnerIdx ? 'win' : ''}">${cardHtml(x.card)}${escapeHtml(x.name)}</div>`).join('')}</div>`);
}

// ---------- My hand ----------
const sortedHand = () => state.hand.filter((c) => c.id !== pending?.card.id && !hold?.played.some((x) => x.card.id === c.id)).sort((a, b) => SUIT_ORDER.indexOf(a.suit) - SUIT_ORDER.indexOf(b.suit) || RANK_ORDER.indexOf(a.rank) - RANK_ORDER.indexOf(b.rank));

function cardBlocked(c) {
  const suit = state.round.leadSuit;
  if (state.turnId !== state.you || !suit || c.suit === suit) return false;
  return state.hand.some((x) => x.suit === suit);
}

const handNodes = new Map();
let gameKey = '';
function renderHand() {
  const hand = $('hand');
  const cards = sortedHand();
  const n = cards.length;
  const keep = new Set(cards.map((c) => c.id));
  for (const [id, el] of handNodes) {
    if (keep.has(id)) continue;
    el.remove();
    handNodes.delete(id);
  }

  const tall = innerWidth < 640 && innerHeight > innerWidth * 0.9;
  const W = $('handBox').clientWidth;
  const cw = Math.round(tall ? Math.max(50, Math.min(68, innerWidth * 0.165)) : Math.max(42, Math.min(84, innerHeight * 0.105)));
  const ch = cw * 1.45;
  const lift = innerHeight < 500 ? 14 : 26;
  // use as few rows as keep a thumb-sized strip of every card showing
  const minStrip = tall ? 34 : 24;
  const rowsFor = (count) => {
    let r = 1;
    while (r < 4 && count > 1 && (W - cw) / (Math.ceil(count / r) - 1 || 1) < minStrip) r++;
    if (tall && count > 8) r = Math.max(r, 2);
    return r;
  };
  const key = `${state.gameNo}:${state.phase === 'playing'}`;
  if (key !== gameKey) {
    gameKey = key;
    handRows = 1;
  }
  const rows = rowsFor(n);
  const me0 = playerById(state.you);
  handRows = Math.max(handRows, rows, settingUp() && me0 && !me0.waiting && !me0.sittingOut ? rowsFor(state.count) : 1); // room for the cards still to come
  const rowGap = ch * 0.46;
  const none = !n && state.phase === 'waiting' && (tall || innerHeight < 500); // more room for the buttons
  hand.style.height = none ? 0 : `${lift + ch + (handRows - 1) * rowGap + (tall ? 0 : 12)}px`; // the fan's ends dip a little

  const myTurn = state.turnId === state.you && !hold && !pending;
  $('stage').classList.toggle('myturn', myTurn && n > 0 && !settingUp());
  const someBlocked = myTurn && cards.some(cardBlocked);
  const perRow = Math.ceil(n / rows);
  let k = 0;
  cards.forEach((c, i) => {
    let el = handNodes.get(c.id);
    const isNew = !el;
    if (isNew) {
      el = cardEl(c);
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      handNodes.set(c.id, el);
    }
    if (hand.children[i] !== el) hand.insertBefore(el, hand.children[i] || null);
    const row = Math.floor(i / perRow);
    const col = i - row * perRow;
    const inRow = Math.min(perRow, n - row * perRow);
    const strip = inRow > 1 ? Math.min(cw * (tall ? 0.78 : 0.64), (W - cw) / (inRow - 1)) : 0;
    const x = (W - cw - strip * (inRow - 1)) / 2 + strip * col;
    const mid = col - (inRow - 1) / 2;
    const fan = rows === 1 && !tall ? Math.min(3.2, 26 / Math.max(n, 1)) : 0;
    const blocked = cardBlocked(c);
    const ok = someBlocked && !blocked;
    const isSel = selected === c.id;
    const y = lift + (handRows - rows) * rowGap + row * rowGap + (fan ? Math.abs(mid * fan) * 0.7 : 0) - (isSel ? lift : ok ? lift * 0.6 : 0);
    el.style.setProperty('--w', `${cw}px`);
    el._base = { x, y };
    el.style.setProperty('--x', `${x}px`);
    el.style.setProperty('--y', `${y}px`);
    el.style.setProperty('--r', `${mid * fan}deg`);
    el.style.zIndex = String(i + 1);
    el.classList.toggle('no', blocked && !giveTo);
    el.classList.toggle('ok', ok && !giveTo);
    el.classList.toggle('sel', isSel);
    el.setAttribute('aria-label', `${cardName(c)}${isSel ? ', selected' : ''}${blocked ? ', cannot be played now' : ''}`);
    if (isNew && freshHand.has(c.id)) {
      const d = $('stage').getBoundingClientRect();
      const box = $('handBox').getBoundingClientRect();
      const fx = d.left + d.width / 2 - box.left - cw / 2;
      const fy = d.top + d.height / 2 - box.top;
      el.animate([{ transform: `translate(${fx}px, ${fy}px) rotate(40deg) scale(.5)`, opacity: 0 }, { transform: `translate(${x}px, ${y}px) rotate(${mid * fan}deg)`, opacity: 1 }],
        { duration: 380, delay: Math.min(k++, 13) * 55, easing: 'cubic-bezier(.2,.8,.3,1)', fill: 'backwards' });
    }
  });
  freshHand = new Set();

  let msg = hand.parentElement.querySelector('.handmsg');
  const me = playerById(state.you);
  const text = n || state.phase !== 'playing' ? '' : me.waiting ? 'A game is running. You’ll be dealt in on the next one.' : me.sittingOut ? 'You’re sitting out this game.' : 'No cards left';
  if (!text) msg?.remove();
  else {
    if (!msg) {
      msg = document.createElement('div');
      msg.className = 'handmsg';
      hand.parentElement.appendChild(msg);
    }
    msg.textContent = text;
  }
}

// ---------- Choosing and playing a card ----------
// The first tap (or click) lifts a card, the second plays it. Dragging or
// flicking it up to the table plays it too.
const DOUBLE_MS = 380;
let gesture = null;
let lastTap = null;

function select(id) {
  if (selected === id) return;
  selected = id;
  Sfx.play('select');
  renderHand();
}
function putBack() {
  if (!selected) return;
  selected = null;
  Sfx.play('unselect');
  renderHand();
}
// Slide any dragged card back into the fan (or let it go once it was played).
function settleCards() {
  if (gesture?.drag) return;
  for (const el of handNodes.values()) {
    el.classList.remove('drag');
    el.style.transform = '';
  }
}

// The server said no (or never answered): the card comes back to the hand.
function cancelPending() {
  pending = null;
  render();
}

function play(id) {
  if (pending) return settleCards();
  const el = handNodes.get(id);
  const card = state.hand.find((c) => c.id === id);
  if (!el || !card) return settleCards();
  const refuse = (msg, kind) => {
    settleCards();
    Sfx.play('nope');
    el.classList.remove('nope');
    void el.offsetWidth;
    el.classList.add('nope');
    toast(msg, kind);
  };
  if (state.phase !== 'playing') return settleCards();
  if (settingUp()) return refuse(state.turnId === state.you ? (state.step === 'bid' ? 'First say how many rounds you’ll win' : 'Pick Hukum first') : 'Hukum has to be picked first', 'info');
  if (state.turnId !== state.you) return refuse('Not your turn yet', 'info');
  if (cardBlocked(card)) return refuse(`Play a ${suitText(state.round.leadSuit)} card: you have one`);
  if (hold) endHold(true);
  flyFrom.set(id, el.getBoundingClientRect());
  selected = null;
  // Show it on the table straight away instead of waiting for the server.
  const mine = { playerId: state.you, name: '', card };
  pending = mine;
  socket.emit('play', { cardIds: [id] });
  render(true);
  setTimeout(() => pending === mine && cancelPending(), 6000);
  return undefined;
}

async function give(id, to) {
  const card = state.hand.find((c) => c.id === id);
  const p = playerById(to);
  if (!card || !p) return settleCards();
  settleCards();
  const yes = await ask(`Give ${cardShort(card)} to ${p.name}?`, 'Give card');
  if (yes) {
    socket.emit('give', { cardIds: [id], to });
    selected = null;
  }
  cancelGive();
}
function cancelGive() {
  giveTo = null;
  render();
}

$('hand').addEventListener('pointerdown', (e) => {
  if (e.button || gesture || !state) return;
  const now = performance.now();
  let el = e.target.closest('.card');
  // The first tap lifted the card, so the second may land just beside it:
  // go by where and when the tap happened.
  const double = lastTap && now - lastTap.t < DOUBLE_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 34;
  if (double) el = handNodes.get(lastTap.id) || el;
  lastTap = null;
  if (!el) return;
  gesture = { id: el.dataset.id, el, x: e.clientX, y: e.clientY, pointer: e.pointerId, again: double || selected === el.dataset.id, drag: false, over: null, trail: [] };
  $('hand').setPointerCapture(e.pointerId);
});
$('hand').addEventListener('pointermove', (e) => {
  const g = gesture;
  if (!g || e.pointerId !== g.pointer) return;
  g.px = e.clientX;
  g.py = e.clientY;
  g.trail.push({ t: e.timeStamp, y: e.clientY });
  if (g.trail.length > 6) g.trail.shift();
  if (!g.drag) {
    if (Math.hypot(g.px - g.x, g.py - g.y) < 7 || state.phase !== 'playing') return;
    g.drag = true;
    g.el.classList.add('drag');
    // Measure once at the start: asking the page again on every move is what makes dragging lag.
    g.seats = others().filter((p) => !state.game.deals && p.connected && !p.waiting && !p.sittingOut).map((p) => {
      const b = seatNodes.get(p.id).querySelector('.bubble').getBoundingClientRect();
      return { id: p.id, x: b.left + b.width / 2, y: b.top + b.height / 2, r: b.width / 2 + 6 };
    });
    g.top = $('hand').getBoundingClientRect().top;
    Sfx.play('select');
  }
  g.frame ||= requestAnimationFrame(() => {
    g.frame = 0;
    if (gesture === g) moveDrag(g);
  });
});
function moveDrag(g) {
  const { x, y } = g.el._base;
  g.el.style.transform = `translate3d(${x + g.px - g.x}px, ${y + g.py - g.y}px, 0) rotate(3deg) scale(1.06)`;
  const over = seatUnder(g);
  if (over !== g.over) {
    seatNodes.get(g.over)?.classList.remove('target');
    seatNodes.get(over)?.classList.add('target');
    g.over = over;
  }
  const drop = !over && g.py < g.top;
  if (drop !== g.drop) $('stage').classList.toggle('dropping', (g.drop = drop));
}
const seatUnder = (g) => g.seats.find((s) => Math.hypot(g.px - s.x, g.py - s.y) < s.r)?.id ?? null;
// A quick flick upwards counts, even if the finger leaves the glass early.
function flickedUp(g) {
  const a = g.trail[0];
  const b = g.trail.at(-1);
  return b && b.t > a.t && g.y - g.py > 30 && (a.y - b.y) / (b.t - a.t) > 0.5;
}
function endGesture(e, cancelled) {
  const g = gesture;
  if (!g || e.pointerId !== g.pointer) return;
  gesture = null;
  $('stage').classList.remove('dropping');
  seatNodes.get(g.over)?.classList.remove('target');
  if (cancelled) return settleCards();
  if (g.drag) {
    g.px = e.clientX;
    g.py = e.clientY;
    const to = seatUnder(g);
    if (to) give(g.id, to);
    else if (g.py < g.top || flickedUp(g)) play(g.id);
    else settleCards();
    return;
  }
  if (giveTo) return void give(g.id, giveTo);
  if (g.again) return play(g.id);
  lastTap = { id: g.id, t: performance.now(), x: e.clientX, y: e.clientY };
  select(g.id);
}
$('hand').addEventListener('pointerup', (e) => endGesture(e, false));
$('hand').addEventListener('pointercancel', (e) => endGesture(e, true));
// Keyboard: Enter selects, Enter again plays.
$('hand').addEventListener('keydown', (e) => {
  const id = e.target.closest?.('.card')?.dataset.id;
  if (!id || (e.key !== 'Enter' && e.key !== ' ')) return;
  e.preventDefault();
  if (giveTo) give(id, giveTo);
  else if (selected === id) play(id);
  else select(id);
});
$('stage').addEventListener('click', (e) => {
  if (e.target.closest('button, #board')) return;
  if (hold && hold.step !== 'land') endHold(); // tap to hurry along
  else putBack();
});
// iPhones ignore some zoom settings, so stop the double-tap zoom here as well.
$('game').addEventListener('dblclick', (e) => e.preventDefault());

// ---------- Menus ----------
function closePop() {
  $('pop').classList.add('hidden');
}
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#pop, .bubble, #menuBtn')) closePop();
}, true);

function showPop(anchor, html, cls = '') {
  const pop = $('pop');
  const same = pop._anchor === anchor && !pop.classList.contains('hidden');
  if (same) return closePop();
  pop._anchor = anchor;
  pop.className = cls;
  pop.innerHTML = html;
  const a = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  const clamp = (v, hi) => Math.max(10, Math.min(v, hi - 10));
  const right = a.right + 10 + w < innerWidth;
  const below = a.top + a.height + 8 + h < innerHeight;
  let x = right ? a.right + 10 : a.left - w - 10;
  let y = a.top;
  if (x < 10 || anchor === $('menuBtn')) {
    x = a.right - w;
    y = below ? a.bottom + 8 : a.top - h - 8;
  }
  pop.style.left = `${clamp(x, innerWidth - w)}px`;
  pop.style.top = `${clamp(y, innerHeight - h)}px`;
  pop.querySelector('button')?.focus({ preventScroll: true });
  return undefined;
}
const item = (act, title, sub = '', cls = '', data = '') => `<button class="item ${cls}" data-act="${act}" ${data}>${title}${sub ? `<small>${sub}</small>` : ''}</button>`;

function openReactions(node) {
  showPop(node.querySelector('.bubble'), Object.entries(REACTIONS).map(([k, v]) => `<button class="${/^[A-Z]/.test(v) ? 'tx' : 'em'}" data-act="react" data-key="${k}">${v}</button>`).join(''), 'tray');
}

function openPlayerMenu(id, node) {
  const p = playerById(id);
  if (!p) return;
  const playing = state.phase === 'playing';
  const name = escapeHtml(p.name);
  const d = `data-id="${id}"`;
  const inGame = playing && !p.waiting && !p.sittingOut;
  const link = p.connected ? rtc.linkState(p.socketId) : null;
  let html = `<h3>${name}</h3>`;
  const facts = [
    p.bot ? 'Computer player' : '',
    p.id === state.hostId ? 'Host' : '',
    inGame ? plural(p.cardCount, 'card') : '',
    inGame ? `${plural(p.wins, 'round')} won` : '',
    inGame && p.bid !== null ? `said ${p.bid}` : '',
    state.game.deals && p.points !== null ? plural(p.points, 'point') : '',
    state.gameNo ? `${plural(p.tonight, 'game')} won tonight` : '',
  ].filter(Boolean).join(' · ');
  if (facts) html += `<p>${facts}</p>`;
  if (link === 'failed') html += '<p>⚠ Voice and video can’t connect. Playing still works.</p>';
  if (p.revealed?.length) html += `<div class="mini">${p.revealed.map(cardHtml).join('')}</div>`;
  if (inGame && !state.game.deals && !settingUp() && state.hand.length && p.connected) html += item('give', `Give ${name} a card`, 'or drag a card onto them', '', d);
  if (amHost()) {
    let host = '';
    if (state.turnId === id) host += item('skip', 'Skip this turn');
    if (inGame && !settingUp() && !state.round.played.length && state.turnId !== id && p.connected) host += item('starter', `Let ${name} start this round`, '', '', d);
    if (!playing) {
      if (state.game.teams) host += item('sit-out', p.sittingOut ? `Bring ${name} back` : 'Sit out', p.sittingOut ? '' : 'for an odd number of players', '', d);
      if (state.players.length > 2) host += item('seat', 'Swap with the next seat', '', '', `${d} data-dir="1"`);
    }
    if (p.connected && !p.bot) host += item('make-host', 'Make host', '', '', d);
    host += item('kick', 'Remove from table', '', 'danger', d);
    html += `<h3 class="host">Host</h3>${host}`;
  }
  showPop(node.querySelector('.bubble'), html);
}

$('menuBtn').onclick = () => {
  const me = playerById(state.you);
  const playing = state.phase === 'playing';
  let html = '';
  if (playing && state.hand.length) html += item('reveal', me.revealed ? 'Hide my hand' : 'Show my hand to everyone');
  html += item('sounds', 'Sounds', Sfx.isOn() ? 'On' : 'Off');
  html += item('rules', 'How to play');
  html += item('log', 'What happened so far');
  html += item('mics', 'Change microphone');
  html += item('rename', 'Change my name');
  if (state.table?.mine) html += item('rename-table', 'Rename this table', 'Links you already shared keep working');
  if (amHost()) {
    html += '<h3 class="host">Host</h3>';
    html += item('themes', 'Table look', { green: 'Green felt', blue: 'Blue felt', wood: 'Wooden table' }[state.settings.theme]);
    if (playing && !state.game.all && !state.game.deals && state.discardCount) html += item('refill', 'Collect played cards', `${plural(state.discardCount, 'card')} back into the deck`);
    if (playing) html += item('end', 'End game', 'Everyone sees the scoreboard', 'danger');
  }
  html += `<hr>${item('leave', 'Leave table', '', 'danger')}`;
  showPop($('menuBtn'), html);
};

function openRules() {
  openSheet(`How to play · ${state.game.name}`, `<ol>${state.game.rules.map((x) => `<li>${x}</li>`).join('')}</ol>
    <h3>At the table</h3>
    <ul><li><b>Singles or teams:</b> the host picks before dealing. In teams, every other seat plays together, so with four players your partner sits opposite you. Teams need an even number of players.</li>
    <li><b>Tap</b> a card to select it, and tap it <b>again</b> to play it. Or just <b>swipe</b> it up to the table.</li>
    <li>Tap the deck to draw when it glows. Your hand sorts itself.</li>
    <li>Tap your own picture to send a reaction. ${state.game.deals ? '' : 'Tap a friend’s picture to give them a card.'}</li>
    <li>Short of players? The host can add up to three computer players 🤖 before dealing.</li>
    <li>The game ends by itself when the cards run out, and games won add up through the evening.</li>
    ${state.table ? '<li><b>This table is permanent:</b> its link always works. Open it any time and sit down.</li>' : ''}
    <li><b>Host 👑:</b> to hand over, tap a player’s picture and pick <b>Make host</b>. If the host leaves, or is gone for 30 seconds, the next player becomes host.</li></ul>`);
}

function openOptions() {
  const draw = () => {
    $('sheetBody').innerHTML = `
      <div class="opt"><span>Packs of cards</span><div class="step"><button data-act="packs" data-by="-1" aria-label="Fewer packs">−</button><output>${state.settings.decks}</output><button data-act="packs" data-by="1" aria-label="More packs">+</button></div></div>
      ${state.game.all || state.game.deals ? `<p class="note">${state.game.deals ? 'This game deals 5, 6, 7, 6, 5… cards by itself.' : 'This game always deals every card.'}</p>` : `<div class="opt"><span>Cards each</span><div class="step"><button data-act="cards" data-by="-1" aria-label="Fewer cards">−</button><output>${state.settings.cards ? cardsEach() : 'All'}</output><button data-act="cards" data-by="1" aria-label="More cards">+</button></div></div>
      <button data-act="cards-all" aria-pressed="${!state.settings.cards}">${state.settings.cards ? 'Deal the whole deck' : 'Deal 7 each instead'}</button>`}
      <div class="opt">${modeRow()}</div>
      <div class="opt">${botRow()}</div>
      <div class="timer"><span>Time for each turn</span><div class="chips">${TIMERS.map((t) => `<button data-act="timer" data-v="${t}" aria-pressed="${t === state.settings.timer}">${t || 'Off'}</button>`).join('')}</div>
      <p class="note">${state.settings.timer ? `After ${state.settings.timer} seconds the player’s lowest card is played for them.` : 'No limit: everyone takes the time they need.'}</p></div>
      <p class="note">${plural(readyPlayers().length, 'player')} · ${plural(cardsEach(), 'card')} each</p><button class="gold" data-act="close-sheet">Done</button>`;
  };
  openSheet('Game options', '');
  draw();
  socket.on('state', draw);
  onSheetClose = () => socket.off('state', draw);
}

function openThemes() {
  const opts = [['green', 'Green felt'], ['blue', 'Blue felt'], ['wood', 'Wooden table']];
  openSheet('Table look', `<div class="themes">${opts.map(([v, t]) => `<button data-act="theme" data-v="${v}" aria-pressed="${state.settings.theme === v}"><i></i>${t}</button>`).join('')}</div><p class="note">Everyone’s table changes together.</p>`);
}

const setOptions = (o) => socket.emit('set-options', { decks: state.settings.decks, cards: state.settings.cards, ...o });

// Every button with data-act ends up here.
const ACTIONS = {
  deal: () => socket.emit('start-game'),
  game: (d) => socket.emit('set-game', { game: d.id }),
  options: openOptions,
  packs: (d) => setOptions({ decks: state.settings.decks + Number(d.by) }),
  cards: (d) => setOptions({ cards: Math.max(1, cardsEach() + Number(d.by)) }),
  timer: (d) => setOptions({ timer: Number(d.v) }),
  mode: (d) => socket.emit('set-teams', { on: !!d.v }),
  'say-by': (d) => {
    sayN = nextSay(Number(d.by)) ?? sayN;
    renderCenter();
  },
  say: () => socket.emit('say-rounds', { n: sayN }),
  hukum: (d) => socket.emit('pick-hukum', { suit: d.v }),
  bots: (d) => socket.emit('set-bots', { count: Number(d.v) }),
  'cards-all': () => setOptions({ cards: state.settings.cards ? 0 : 7 }),
  'close-sheet': closeSheet,
  choose: () => socket.emit('choose-game'),
  finish: async () => (await ask('Finish this game? Whoever has the most points wins.', 'Finish game')) && socket.emit('finish-match'),
  'end-evening': async () => (await ask('End the evening and crown the overall winner?', 'End the evening')) && socket.emit('end-evening'),
  'new-evening': () => socket.emit('new-evening'),
  share: () => sharePicture(),
  skip: async () => {
    const p = playerById(state.turnId);
    if (p && (await ask(`Skip ${p.name}’s turn? ${settingUp() ? (state.step === 'bid' ? 'A number is said for them.' : 'Their best suit becomes Hukum.') : 'They won’t play a card this round.'}`, 'Skip')) && state.turnId === p.id) socket.emit('skip-turn');
  },
  'cancel-give': cancelGive,
  give: (d) => {
    giveTo = d.id;
    putBack();
    render();
  },
  starter: (d) => socket.emit('set-turn', { playerId: d.id }),
  'sit-out': (d) => socket.emit('sit-out', { playerId: d.id }),
  seat: (d) => socket.emit('move-seat', { playerId: d.id, dir: Number(d.dir) }),
  'make-host': async (d) => (await ask(`Make ${nameOf(d.id)} the host?`, 'Make host')) && socket.emit('make-host', { playerId: d.id }),
  kick: async (d) => (await ask(`Remove ${nameOf(d.id)} from the table?`, 'Remove')) && socket.emit('kick', { playerId: d.id }),
  react: (d) => socket.emit('react', { key: d.key }),
  round: (d) => openRound(Number(d.n)),
  reveal: async () => {
    const on = !playerById(state.you)?.revealed;
    if (!on || (await ask('Show all your cards to everyone?', 'Show my hand'))) socket.emit('reveal', { on });
  },
  sounds: () => toast(Sfx.toggle() ? 'Sounds on' : 'Sounds off', 'info'),
  rules: openRules,
  log: () => {
    const box = openSheet('What happened so far', `<div class="log">${state.log.map((l) => `<div>${new Date(l.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${escapeHtml(l.text)}</div>`).join('')}</div>`);
    box.firstElementChild.scrollTop = 1e6;
  },
  mics: () => {
    openSheet('Change microphone', '<p class="note">Turn your microphone on first, then pick one here.</p><select id="micSelect" class="hidden" aria-label="Microphone"></select>');
    rtc.fillMicList();
  },
  rename: () => {
    openSheet('Change my name', `<input id="newName" maxlength="20" aria-label="Your name" value="${escapeHtml(playerById(state.you).name)}"><button class="gold" data-act="save-name">Save</button>`);
    $('newName').select();
    $('newName').onkeydown = (e) => e.key === 'Enter' && ACTIONS['save-name']();
  },
  'save-name': () => {
    const name = $('newName').value.trim();
    if (!name) return;
    localStorage.setItem('ct-name', name);
    sessionStorage.setItem('ct-name', name);
    joined.name = name;
    socket.emit('rename', { name });
    closeSheet();
  },
  'rename-table': () => {
    openSheet('Rename this table', `<input id="newTable" maxlength="24" aria-label="Table name" value="${escapeHtml(state.table.name)}"><button class="gold" data-act="save-table">Save</button>`);
    $('newTable').select();
    $('newTable').onkeydown = (e) => e.key === 'Enter' && ACTIONS['save-table']();
  },
  'save-table': () => {
    const name = $('newTable').value.trim();
    if (!name) return;
    socket.emit('rename-table', { name });
    closeSheet();
  },
  themes: openThemes,
  theme: (d) => {
    socket.emit('set-theme', { theme: d.v });
    closeSheet();
  },
  refill: () => socket.emit('refill-deck'),
  end: async () => (await ask(state.game.deals ? 'End this game now? The deal being played won’t count.' : 'End this game now? Everyone sees the scoreboard.', 'End game')) && socket.emit('end-match'),
  leave: async () => (await ask('Leave the table? Your cards go back to the deck.', 'Leave')) && leave(),
};
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  if (b.closest('#pop')) closePop();
  ACTIONS[b.dataset.act]?.(b.dataset);
});

$('inviteBtn').onclick = async () => {
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(tableLink(state.table?.name, state.code))}`;
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try {
      await navigator.share({ title: state.table?.name || 'Card Table', text: state.table ? `Our card table, ${state.table.name}. Keep this link, it always works:` : 'Cards tonight? Join my table:', url: link });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(link);
    toast(state.table ? 'Link copied. Share it once: it always works.' : 'Invite link copied. Send it to your friends!', 'info');
  } catch {
    openSheet('Invite link', `<input readonly value="${escapeHtml(link)}" aria-label="Invite link">`).firstElementChild.select();
  }
};

function leave() {
  socket.emit('leave');
  if (joined) {
    sessionStorage.removeItem(`ct-player-${joined.code}`);
    if (Tables.get(joined.code)) Tables.save(joined.code, { playerId: null });
  }
  joined = null;
  rtc.stopAll();
  location.href = location.pathname;
}

// A picture of the evening's result for the group chat.
async function sharePicture() {
  const e = state.evening;
  if (!e) return;
  const rows = e.rows.slice(0, 12);
  const W = 1080;
  const H = 620 + rows.length * 84;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  const bg = g.createRadialGradient(W / 2, H * 0.4, 60, W / 2, H / 2, H * 0.75);
  bg.addColorStop(0, '#237a4e');
  bg.addColorStop(1, '#0d2a1b');
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  g.strokeStyle = '#5a3a1e';
  g.lineWidth = 28;
  g.strokeRect(14, 14, W - 28, H - 28);
  const realName = (id) => rows.find((r) => r.id === id)?.name || '';
  const text = (t, x, y, font, fill, align = 'center', max = W - 160) => {
    g.font = font;
    g.fillStyle = fill;
    g.textAlign = align;
    g.fillText(t, x, y, max);
  };
  const face = "Inter, system-ui, sans-serif";
  const winners = e.winners.map(realName);
  text('🏆', W / 2, 190, `120px ${face}`, '#fff');
  text(winners.length ? winners.join(' & ') : 'What a night!', W / 2, 290, `800 72px 'Space Grotesk', ${face}`, '#f4c542');
  text(winners.length > 1 ? 'share the evening' : winners.length ? 'wins the evening' : '', W / 2, 350, `600 40px ${face}`, '#eef5f0');
  text(`${new Date().toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' })} · ${plural(e.games, 'game')}`, W / 2, 410, `32px ${face}`, '#cfe3d7');
  rows.forEach((r, i) => {
    const y = 470 + i * 84;
    g.fillStyle = e.winners.includes(r.id) ? 'rgba(244,197,66,.28)' : 'rgba(0,0,0,.25)';
    g.beginPath();
    g.roundRect(120, y, W - 240, 70, 18);
    g.fill();
    text(r.name, 160, y + 48, `700 38px ${face}`, '#fff', 'left', 560);
    text(`${r.tonight} won`, W - 160, y + 48, `800 38px ${face}`, '#fff', 'right', 220);
  });
  text('Card Table ♥ ♠ ♦ ♣', W / 2, H - 62, `600 32px ${face}`, '#cfe3d7');
  const blob = await new Promise((done) => cv.toBlob(done, 'image/png'));
  const file = new File([blob], 'card-night.png', { type: 'image/png' });
  if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
    try {
      await navigator.share({ files: [file], title: 'Card night' });
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'card-night.png';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('Picture saved. Drop it in your group chat!', 'info');
}

// Microphone and camera sit by your picture on a phone, in the top bar elsewhere.
function placeMedia() {
  const tall = innerWidth < 640 && innerHeight > innerWidth * 0.9;
  $('game').classList.toggle('tall', tall);
  const home = tall ? $('phoneMedia') : $('topRight');
  if ($('mediaBtns').parentElement !== home) home.prepend($('mediaBtns'));
}
placeMedia();
let resizeFrame = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => {
    placeMedia();
    render();
  });
}).observe($('stage'));
window.addEventListener('resize', () => {
  placeMedia();
  render();
});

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
      if (!sel || !micTrack) return; // only while its popup is open
      const current = micTrack?.getSettings().deviceId;
      sel.innerHTML = devices.map((d, i) => `<option value="${d.deviceId}">${escapeHtml(d.label || `Microphone ${i + 1}`)}</option>`).join('');
      if (current) sel.value = current;
      sel.classList.remove('hidden');
      sel.previousElementSibling.textContent = devices.length < 2 ? 'This is the only microphone we can see.' : 'Pick the one your friends should hear.';
      sel.onchange = pickMic;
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

  async function pickMic(e) {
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
  }

  function updateButtons() {
    const micOn = micTrack?.readyState === 'live' && micTrack.enabled;
    const camOn = camTrack?.readyState === 'live';
    for (const [id, on, what] of [['micBtn', micOn, 'microphone'], ['camBtn', camOn, 'camera']]) {
      $(id).className = `icon ${on ? 'on' : 'off'}`;
      $(id).setAttribute('aria-label', `Turn ${what} ${on ? 'off' : 'on'}`);
      $(id).title = `${what[0].toUpperCase()}${what.slice(1)} ${on ? 'on' : 'off'}`;
    }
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
    fillMicList,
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
  document.addEventListener('pointerdown', () => ctx?.state === 'suspended' && ctx.resume(), true);
  return {
    isOn: () => on,
    toggle() {
      on = !on;
      localStorage.setItem('ct-sfx', on ? '1' : '0');
      if (on) sounds.turn();
      return on;
    },
    play: (name) => { if (on) try { sounds[name]?.(); } catch { /* ignore */ } },
  };
})();

function confettiBurst(n = 60) {
  const colors = ['#f4c542', '#45d483', '#ff6b6b', '#6ea2ff', '#ffffff', '#ff9f43'];
  const host = $('fx');
  for (let i = 0; i < n; i++) {
    const p = document.createElement('i');
    p.className = 'confetti';
    const a = Math.random() * Math.PI * 2;
    const d = 140 + Math.random() * 320;
    p.style.cssText = `left:50%;top:40%;background:${colors[i % colors.length]};animation-delay:${Math.random() * 0.2}s`;
    p.style.setProperty('--x', `${Math.cos(a) * d}px`);
    p.style.setProperty('--y', `${Math.sin(a) * d - 80}px`);
    p.style.setProperty('--r', `${Math.random() * 720 - 360}deg`);
    host.appendChild(p);
    setTimeout(() => p.remove(), 2200);
  }
}

// Followed an invite link? If we know your name you sit straight down.
if (invited) {
  showInvite();
  if ($('nameInput').value) join(invited);
} else showHome();
