// X Poker — live server for a private game among friends.
// Play money is tracked for settling up; the server never holds or moves real money.
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');

// ---------- settings (set these in Render → Environment) ----------
const SECRET = process.env.SECRET || 'change-me';                 // any long random text
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin';               // password for the /admin page
const LK_URL = process.env.LIVEKIT_URL || '';                     // wss://....livekit.cloud
const LK_KEY = process.env.LIVEKIT_API_KEY || '';
const LK_SECRET = process.env.LIVEKIT_API_SECRET || '';
// PLAYERS = "Erez:erez@mail.com, Moti:moti@mail.com, ..." (up to 9, in seat order)
const ROSTER = (process.env.PLAYERS || '')
  .split(',').map(s => s.trim()).filter(Boolean).slice(0, 9)
  .map((s, i) => { const [name, email] = s.split(':').map(x => (x || '').trim()); return { seat: i, name: name || 'Player ' + (i + 1), email: (email || '').toLowerCase() }; });

const SB = 50, BB = 100, MIN_BUYIN = 5000, MAX_BUY = 100000; // cents
const TURN_MS = 15000;
const N = ROSTER.length;

const tokenFor = email => crypto.createHmac('sha256', SECRET).update(email).digest('hex').slice(0, 24);
const seatByToken = t => { const r = ROSTER.find(r => tokenFor(r.email) === t); return r ? r.seat : -1; };
const ACTIVE = new Set([0]); // seats the host has put at the table; everyone else is hidden and their link waits
const KICKED = new Set();     // seats the host removed (for the message they see)
const HOST = 0;             // the first player in PLAYERS is the host (can kick from the table)

// ---------- web ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use('/lk', express.static(path.join(__dirname, 'node_modules/livekit-client/dist')));

app.get('/admin', (req, res) => {
  if (req.query.key !== ADMIN_KEY) return res.status(403).send('Wrong key');
  const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
  const esc = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const k = encodeURIComponent(req.query.key);
  const btn = r => r.seat === HOST ? '<small>host</small>' : !ACTIVE.has(r.seat)
    ? `<form method=post action="/admin/kick?key=${k}&seat=${r.seat}&back=1"><button style="background:#16a34a">Add to table</button></form>`
    : `<form method=post action="/admin/kick?key=${k}&seat=${r.seat}" onsubmit="return confirm('Kick ${esc(r.name).replace(/'/g, '')} from the table?')"><button>Kick</button></form>`;
  const rows = ROSTER.map(r => `<tr><td>${r.seat + 1}</td><td>${esc(r.name)}${ACTIVE.has(r.seat) ? ' <b style="color:#4ade80">(at the table)</b>' : ' <span style="opacity:.6">(not at the table)</span>'}</td><td>${esc(r.email)}</td><td><input readonly value="${base}/?t=${tokenFor(r.email)}" onclick="this.select()"></td><td>${btn(r)}</td></tr>`).join('');
  res.send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>X Poker invites</title>
<style>body{font:15px system-ui;background:#140a2e;color:#fff;padding:24px}table{border-collapse:collapse;width:100%}td,th{padding:8px;border-bottom:1px solid #fff2;text-align:left}input{width:100%;font:13px monospace;padding:6px}button{background:#dc2626;color:#fff;border:0;border-radius:8px;padding:7px 14px;font-weight:700;cursor:pointer}form{margin:0}</style>
<h2>X Poker — personal invite links</h2><p>Send each player only their own link. Anyone with a link plays as that person.</p>
<table><tr><th>#</th><th>Name</th><th>Email</th><th>Link</th><th></th></tr>${rows}</table>
<p style="opacity:.7;font-size:13px">Only players you add are at the table; everyone else is hidden and their link waits. Add to table lets them in with their link. Kick removes them right away (folds their hand, cuts their video, hides their seat). Their buy-ins stay in Settle up.</p>`);
});

app.post('/admin/kick', (req, res) => {
  if (String(req.query.key || '').trim() !== String(ADMIN_KEY).trim()) return res.status(403).send('Wrong key');
  const seat = Number(req.query.seat);
  if (!Number.isInteger(seat) || seat < 0 || seat >= N) return res.status(400).send('Bad seat');
  if (req.query.back === '1') addToTable(seat); else kick(seat);
  res.redirect('/admin?key=' + encodeURIComponent(req.query.key));
});

app.get('/api/lk-token', async (req, res) => {
  const seat = seatByToken(String(req.query.t || ''));
  if (seat < 0) return res.status(403).json({ error: 'bad link' });
  if (!ACTIVE.has(seat)) return res.status(403).json({ error: 'not at the table' });
  if (!LK_URL || !LK_KEY || !LK_SECRET) return res.json({ error: 'video not set up' });
  const at = new AccessToken(LK_KEY, LK_SECRET, { identity: 'seat' + seat, name: ROSTER[seat].name, ttl: '12h' });
  at.addGrant({ roomJoin: true, room: 'xpoker', canPublish: true, canSubscribe: true });
  res.json({ url: LK_URL, token: await at.toJwt() });
});

const server = http.createServer(app);
const io = new Server(server);

// ---------- poker ----------
const P = ROSTER.map(r => ({ ...r, chips: 0, bought: 0, rebuys: 0, pending: 0, online: 0, hole: [], bet: 0, total: 0, folded: true, allIn: false, acted: false, inHand: false, last: '', show: false, startChips: 0, sitOut: false, pre: '' }));
const S = { handNo: 0, dealer: -1, actor: -1, street: 0, curBet: 0, minR: BB, board: [], deck: [], running: false, dealing: false, msg: 'Waiting for players to buy in', winners: [], turnEnds: 0, paid: {} };
const CHAT = [];
let turnTimer = null, flowTimer = null;

function eval5(cs) {
  const r = cs.map(c => c.r).sort((a, b) => b - a), fl = cs.every(c => c.s === cs[0].s);
  const cnt = {}; r.forEach(x => cnt[x] = (cnt[x] || 0) + 1);
  const g = Object.entries(cnt).map(([k, v]) => [v, +k]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const u = [...new Set(r)]; let st = -1;
  if (u.length === 5) { if (u[0] - u[4] === 4) st = u[0]; else if (u[0] === 12 && u[1] === 3) st = 3; }
  if (st >= 0 && fl) return [8, st];
  if (g[0][0] === 4) return [7, g[0][1], g[1][1]];
  if (g[0][0] === 3 && g[1][0] === 2) return [6, g[0][1], g[1][1]];
  if (fl) return [5, ...r];
  if (st >= 0) return [4, st];
  if (g[0][0] === 3) return [3, ...g.map(x => x[1])];
  if (g[0][0] === 2 && g[1][0] === 2) return [2, ...g.map(x => x[1])];
  if (g[0][0] === 2) return [1, ...g.map(x => x[1])];
  return [0, ...r];
}
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? -1) - (b[i] ?? -1); if (d) return d; } return 0; };
function bestHand(cs) {
  let b = null, bc = null; const n = cs.length;
  for (let a = 0; a < n; a++) for (let c = a + 1; c < n; c++) for (let d = c + 1; d < n; d++) for (let e = d + 1; e < n; e++) for (let f = e + 1; f < n; f++) {
    const h = [cs[a], cs[c], cs[d], cs[e], cs[f]], s = eval5(h); if (!b || cmp(s, b) > 0) { b = s; bc = h; }
  }
  return { s: b, cards: bc };
}
const HN = ['High card', 'Pair', 'Two pair', 'Three of a kind', 'Straight', 'Flush', 'Full house', 'Four of a kind', 'Straight flush'];
const money = c => '$' + (c / 100).toFixed(2).replace(/\.00$/, '');

const nextSeat = (i, f) => { for (let k = 1; k <= N; k++) { const j = (i + k + N) % N; if (f(P[j])) return j; } return -1; };
const inHand = p => p.inHand && !p.folded;
const canAct = p => inHand(p) && !p.allIn;
const pot = () => P.reduce((s, p) => s + p.total, 0);
const put = (p, a) => { a = Math.min(a, p.chips); p.chips -= a; p.bet += a; p.total += a; if (p.chips === 0) p.allIn = true; };

function shuffle() {
  S.deck = []; for (let s = 0; s < 4; s++) for (let r = 0; r < 13; r++) S.deck.push({ r, s });
  for (let i = S.deck.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [S.deck[i], S.deck[j]] = [S.deck[j], S.deck[i]]; }
}

function maybeStart() {
  if (S.running) return;
  const ready = P.filter(p => (p.chips + p.pending) > 0 && p.online > 0 && !p.sitOut).length;
  if (ready < 2) { S.msg = 'Waiting for at least 2 players with chips'; broadcast(); return; }
  clearTimeout(flowTimer); S.running = true; S.msg = 'Next hand starting…'; broadcast();
  flowTimer = setTimeout(newHand, 2500);
}

function newHand() {
  P.forEach(p => { if (p.pending) { p.chips += p.pending; p.pending = 0; } });
  const players = P.filter(p => p.chips > 0 && p.online > 0 && !p.sitOut);
  if (players.length < 2) { S.running = false; S.actor = -1; S.msg = 'Waiting for at least 2 players with chips'; broadcast(); return; }
  S.inPlay = true; S.handNo++; S.board = []; S.street = 0; S.winners = []; S.curBet = BB; S.minR = BB;
  P.forEach(p => Object.assign(p, { hole: [], bet: 0, total: 0, allIn: false, acted: false, show: false, last: '', pre: '', inHand: p.chips > 0 && p.online > 0 && !p.sitOut, startChips: p.chips }));
  P.forEach(p => { p.folded = !p.inHand; });
  shuffle();
  S.dealer = nextSeat(S.dealer, p => p.inHand);
  const heads = players.length === 2;
  const sb = heads ? S.dealer : nextSeat(S.dealer, p => p.inHand), bb = nextSeat(sb, p => p.inHand);
  put(P[sb], SB); put(P[bb], BB); P[sb].last = 'SB'; P[bb].last = 'BB';
  for (let k = 0; k < 2; k++) for (let i = 1; i <= N; i++) { const p = P[(S.dealer + i) % N]; if (p.inHand) p.hole.push(S.deck.pop()); }
  S.actor = -1; S.dealing = true; S.msg = 'Dealing…'; broadcast();
  const ms = players.length * 2 * 90 + 700;
  flowTimer = setTimeout(() => { S.dealing = false; S.actor = nextSeat(bb, canAct); S.msg = ''; turn(); }, ms);
}

function turn() {
  clearTimeout(turnTimer);
  if (S.actor < 0) return broadcast();
  S.turnEnds = Date.now() + TURN_MS;
  const who = S.actor, hand = S.handNo, ap = P[who], owe = S.curBet - ap.bet;
  // pre-selected boxes and sit out: act for the player right away
  let auto = '';
  if (ap.sitOut || ap.pre === 'checkfold') auto = owe > 0 ? 'fold' : 'check';
  else if (ap.pre === 'check') { if (owe > 0) ap.pre = ''; else auto = 'check'; }
  else if (ap.pre === 'callany') auto = owe > 0 ? 'call' : 'check';
  broadcast();
  if (auto) { turnTimer = setTimeout(() => { if (S.actor === who && S.handNo === hand) act(who, auto); }, 600); return; }
  turnTimer = setTimeout(() => {
    if (S.actor !== who || S.handNo !== hand) return;
    const p = P[who]; act(who, S.curBet > p.bet ? 'fold' : 'check');
  }, TURN_MS);
}

function act(i, type, to) {
  if (i !== S.actor || S.dealing) return;
  clearTimeout(turnTimer);
  const p = P[i], call = S.curBet - p.bet;
  if (type === 'check' && call > 0) type = 'call';
  if (type === 'fold') { p.folded = true; p.last = 'Fold'; S.msg = `${p.name} folds`; }
  else if (type === 'check') { p.last = 'Check'; S.msg = `${p.name} checks`; }
  else if (type === 'call') { put(p, call); p.last = p.allIn ? 'All in' : 'Call'; S.msg = p.allIn ? `${p.name} calls all in` : `${p.name} calls ${money(call)}`; }
  else if (type === 'raise') {
    const max = p.bet + p.chips; to = Math.round(Number(to) || 0);
    to = Math.min(Math.max(to, Math.min(S.curBet + S.minR, max)), max);
    if (to <= S.curBet && to < max) return turn();
    const inc = to - S.curBet, wasBet = S.curBet === 0; put(p, to - p.bet);
    if (p.bet > S.curBet) { if (inc >= S.minR) S.minR = inc; S.curBet = p.bet; P.forEach(q => { if (q !== p && canAct(q)) q.acted = false; }); }
    p.last = p.allIn ? 'All in' : wasBet ? 'Bet' : 'Raise';
    S.msg = p.allIn ? `${p.name} goes all in for ${money(p.bet)}` : `${p.name} ${wasBet ? 'bets' : 'raises to'} ${money(p.bet)}`;
  } else return turn();
  p.acted = true; advance();
}

function advance() {
  const live = P.filter(inHand);
  if (live.length === 1) return finishFold(live[0]);
  const ca = P.filter(canAct);
  if (ca.every(p => p.acted && p.bet === S.curBet)) { S.actor = -1; broadcast(); flowTimer = setTimeout(nextStreet, 800); return; }
  S.actor = nextSeat(S.actor, p => canAct(p) && !(p.acted && p.bet === S.curBet)); turn();
}

function nextStreet() {
  P.forEach(p => { p.bet = 0; p.acted = false; if (p.pre !== 'checkfold') p.pre = ''; if (inHand(p) && !p.allIn) p.last = ''; });
  S.curBet = 0; S.minR = BB; S.street++;
  if (S.street === 1) S.board.push(S.deck.pop(), S.deck.pop(), S.deck.pop());
  else if (S.street <= 3) S.board.push(S.deck.pop());
  else return showdown();
  S.msg = ['', 'Flop', 'Turn', 'River'][S.street];
  if (P.filter(canAct).length <= 1) { S.actor = -1; broadcast(); flowTimer = setTimeout(nextStreet, 1300); return; }
  S.actor = nextSeat(S.dealer, canAct); turn();
}

function finishFold(w) { const amt = pot(); w.chips += amt; S.actor = -1; S.msg = `${w.name} wins ${money(amt)}`; endHand([{ seat: w.seat, amt }]); }

function showdown() {
  S.actor = -1; const live = P.filter(inHand);
  live.forEach(p => { p.show = true; const b = bestHand([...p.hole, ...S.board]); p.score = b.s; p.bc = b.cards; });
  const levels = [...new Set(P.filter(p => p.total > 0).map(p => p.total))].sort((a, b) => a - b);
  let prev = 0; const won = new Map();
  levels.forEach(l => {
    const amt = P.reduce((s, p) => s + Math.max(0, Math.min(p.total, l) - prev), 0);
    const el = live.filter(p => p.total >= l);
    if (el.length && amt) {
      let top = el[0].score; el.forEach(p => { if (cmp(p.score, top) > 0) top = p.score; });
      const ws = el.filter(p => cmp(p.score, top) === 0), share = Math.floor(amt / ws.length);
      ws.forEach((w, k) => { const a = share + (k === 0 ? amt - share * ws.length : 0); w.chips += a; won.set(w, (won.get(w) || 0) + a); });
    }
    prev = l;
  });
  const ws = [...won.keys()];
  S.msg = ws.map(w => `${w.name} wins ${money(won.get(w))} · ${HN[w.score[0]]}`).join('  ·  ');
  S.winCards = ws[0] ? ws[0].bc : [];
  endHand(ws.map(w => ({ seat: w.seat, amt: won.get(w) })));
}

function endHand(winners) {
  clearTimeout(turnTimer);
  P.forEach(p => { p.bet = 0; });
  S.winners = winners; S.actor = -1; S.inPlay = false; broadcast();
  S.running = false;
  flowTimer = setTimeout(() => { S.winCards = []; maybeStart(); }, 5000);
}

// ---------- state for each player ----------
function view(seat) {
  return {
    you: seat, handNo: S.handNo, dealer: S.dealer, actor: S.actor, street: S.street, curBet: S.curBet, minR: S.minR,
    board: S.board, pot: pot(), msg: S.msg, winners: S.winners, winCards: S.winCards || [], dealing: S.dealing,
    running: !!S.inPlay, turnLeft: S.actor >= 0 ? Math.max(0, S.turnEnds - Date.now()) : 0, sb: SB, bb: BB, minBuyin: MIN_BUYIN, paid: S.paid,
    seats: P.map(p => ({
      name: p.name, email: p.email, chips: p.chips, bought: p.bought, rebuys: p.rebuys, pending: p.pending, online: p.online > 0,
      bet: p.bet, total: p.total, folded: p.folded, allIn: p.allIn, inHand: p.inHand, last: p.last, startChips: p.startChips, active: ACTIVE.has(p.seat), sitOut: p.sitOut, pre: p.seat === seat ? p.pre : '',
      hole: (p.seat === seat || p.show) ? p.hole : (p.inHand && !p.folded ? p.hole.map(() => 'back') : []),
    })),
  };
}
function broadcast() { for (const [, s] of io.of('/').sockets) if (s.data.seat >= 0) s.emit('state', view(s.data.seat)); }

// ---------- kick ----------
function kick(seat) {
  if (seat === HOST || !ACTIVE.has(seat)) return;
  const p = P[seat];
  ACTIVE.delete(seat); KICKED.add(seat); p.sitOut = true; p.pre = '';
  if (S.inPlay && inHand(p)) {
    if (S.actor === seat && !S.dealing) act(seat, 'fold');
    else {
      p.folded = true; p.last = 'Fold';
      const live = P.filter(inHand);
      if (live.length === 1 && S.actor >= 0) { clearTimeout(turnTimer); finishFold(live[0]); }
    }
  }
  S.msg = `${p.name} was removed from the table`;
  for (const [, s] of io.of('/').sockets) if (s.data.seat === seat) { s.emit('kicked'); s.disconnect(true); }
  p.online = 0;
  if (LK_URL && LK_KEY && LK_SECRET) {
    try { new RoomServiceClient(LK_URL.replace(/^wss?:/, 'https:'), LK_KEY, LK_SECRET).removeParticipant('xpoker', 'seat' + seat).catch(() => {}); } catch (e) {}
  }
  broadcast();
}
function addToTable(seat) {
  if (ACTIVE.has(seat)) return;
  ACTIVE.add(seat); KICKED.delete(seat);
  P[seat].sitOut = false; S.msg = `${P[seat].name} joined the table list`; broadcast(); maybeStart();
}

// ---------- connections ----------
io.use((socket, next) => {
  const seat = seatByToken(String(socket.handshake.auth?.t || ''));
  if (seat < 0) return next(new Error('bad link'));
  if (!ACTIVE.has(seat)) return next(new Error(KICKED.has(seat) ? 'kicked' : 'not seated'));
  socket.data.seat = seat; next();
});

io.on('connection', socket => {
  const seat = socket.data.seat, p = P[seat];
  p.online++;
  socket.emit('hello', { seat, roster: ROSTER.map(r => ({ name: r.name })), video: !!(LK_URL && LK_KEY && LK_SECRET) });
  broadcast(); maybeStart();

  socket.on('act', m => { if (m && typeof m.type === 'string') act(seat, m.type, m.to); });

  socket.on('buyin', m => {
    const amt = Math.round((Number(m && m.dollars) || 0) * 100);
    if (!(amt > 0) || amt > MAX_BUY) return;
    if (p.bought === 0 && amt < MIN_BUYIN) return socket.emit('note', 'The first buy-in is at least $50.');
    if (p.bought > 0) p.rebuys++;
    p.bought += amt;
    if (S.inPlay && p.inHand && !p.folded) p.pending += amt; else { p.chips += amt; p.startChips += amt; }
    S.msg = `${p.name} ${p.rebuys ? 'rebuys' : 'buys in'} for ${money(amt)}`;
    broadcast(); maybeStart();
  });

  socket.emit('chatlog', CHAT);
  socket.on('chat', m => {
    const t = String((m && m.t) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!t) return;
    const msg = { seat, name: p.name, t, at: Date.now() };
    CHAT.push(msg); if (CHAT.length > 60) CHAT.shift();
    io.emit('chat', msg);
  });

  socket.on('kick', m => { if (seat === HOST && m && Number.isInteger(m.seat)) kick(m.seat); });

  socket.on('sitout', m => {
    p.sitOut = !!(m && m.val); S.msg = p.sitOut ? `${p.name} sits out` : `${p.name} is back`;
    if (p.sitOut && S.actor === seat && !S.dealing) act(seat, S.curBet > p.bet ? 'fold' : 'check'); else broadcast();
    maybeStart();
  });

  socket.on('pre', m => {
    const v = m && typeof m.val === 'string' ? m.val : '';
    p.pre = ['checkfold', 'check', 'callany'].includes(v) ? v : '';
    if (p.pre && S.actor === seat && !S.dealing) turn(); else broadcast();
  });

  socket.on('react', m => {
    if (!m || typeof m.e !== 'string' || m.e.length > 12) return;
    const to = Number.isInteger(m.to) && m.to >= 0 && m.to < N ? m.to : seat;
    io.emit('react', { from: seat, to, e: m.e });
  });

  socket.on('paid', m => {
    if (!m || typeof m.key !== 'string' || m.key.length > 40) return;
    S.paid[m.key] = !!m.val; broadcast();
  });

  socket.on('disconnect', () => { if (ACTIVE.has(seat)) p.online = Math.max(0, p.online - 1); broadcast(); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`X Poker on :${PORT} with ${N} seats`));
