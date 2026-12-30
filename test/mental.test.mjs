// Mental poker: players' games shuffle and deal, so the host never knows their hole cards.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import * as M from '../server/mental.js';
import { MentalPlayer } from '../server/mentalPlayer.js';

M.useCrypto(webcrypto);

test('a deck shuffled by three players opens only with every lock', () => {
  const players = [M.newHandKeys(), M.newHandKeys(), M.newHandKeys()];
  let d = M.initialDeck();
  for (const p of players) d = M.lockAndShuffle(d, p.a);
  for (const p of players) d = M.relock(d, p.a, p.b);
  const seen = new Set();
  for (let i = 0; i < 52; i++) {
    const c = M.openCard(d[i], players.map((p) => p.b[i]));
    assert.ok(c, `position ${i} opens`);
    seen.add(c);
    assert.equal(M.openCard(d[i], players.slice(1).map((p) => p.b[i])), null, 'missing one lock: nothing');
  }
  assert.equal(seen.size, 52, 'every card exactly once');
  assert.notDeepEqual(M.initialDeck(), d);
});

test('tampered decks are rejected', () => {
  const d = M.initialDeck();
  assert.throws(() => M.parseDeck(d.slice(1)), /size/);
  assert.throws(() => M.parseDeck([...d.slice(1), d[0]].map((x, i) => (i === 5 ? d[0] : x))), /duplicate/);
  assert.throws(() => M.parseDeck(d.map((x, i) => (i === 3 ? 'zz' + x.slice(2) : x))), /Bad card/);
});

// One player's game, answering the host the way main.js does.
function seatedPlayer(seat, n, order, street = 'preflop', toAct = 0, folded = false) {
  const seats = order.map((s) => ({ seat: s, inHand: true, folded: s === seat && folded, allIn: false }));
  const full = [];
  for (const s of seats) full[s.seat] = s;
  const state = { table: { handNumber: 1, street, toAct, seats: full } };
  return { state, player: new MentalPlayer({ getState: () => state }) };
}

test('a player never gives out the lock on their own cards before showdown', () => {
  const order = [2, 5, 7];
  const ps = order.map((s) => seatedPlayer(s, 3, order));
  let d = M.initialDeck();
  for (const { player } of ps) d = player.handle({ op: 'p1', id: 'h', deck: d }).deck;
  for (const { player } of ps) d = player.handle({ op: 'p2', id: 'h', deck: d }).deck;
  ps.forEach(({ player }, k) => player.handle({ op: 'deal', id: 'h', hand: 1, d2: d, order, seat: order[k] }));
  const lay = M.layout(3);
  const me = ps[1];
  // A modified host asks for everything mid-hand: own cards and the unseen board are refused.
  const all = Array.from({ length: 52 }, (_, i) => i);
  const r = me.player.handle({ op: 'release', id: 'h', positions: all });
  for (const p of lay.hole(1)) assert.ok(r.refused.includes(p), `own card ${p} refused`);
  for (const p of [...lay.flop, ...lay.turn, ...lay.river]) assert.ok(r.refused.includes(p), `board ${p} refused while betting`);
  // Betting over: the flop opens, but still not the turn or our own cards.
  me.state.table.toAct = -1;
  const f = me.player.handle({ op: 'release', id: 'h', positions: [...lay.flop, ...lay.turn, ...lay.hole(1)] });
  assert.deepEqual(Object.keys(f.keys).map(Number).sort((a, b) => a - b), lay.flop);
  // River betting over: now we show.
  me.state.table.street = 'river';
  const s = me.player.handle({ op: 'release', id: 'h', positions: lay.hole(1) });
  assert.deepEqual(Object.keys(s.keys).map(Number), lay.hole(1));
  // Folded players give up their board locks, never their own cards.
  const folder = ps[2];
  folder.state.table.seats[7].folded = true;
  const fr = folder.player.handle({ op: 'release', id: 'h', positions: [...lay.turn, ...lay.river, ...lay.hole(2)] });
  assert.deepEqual(Object.keys(fr.keys).map(Number).sort((a, b) => a - b), [...lay.turn, ...lay.river]);
});

// ---------------- full table: host server + 3 players' games + bots ----------------
function makeNet() {
  const clients = new Map();
  const io = {
    to(target) {
      return { emit(ev, data) { for (const c of clients.values()) if (c.id === target || c.rooms.has(target)) c.recv(ev, data); } };
    },
    sockets: { sockets: new Map() },
  };
  let n = 0;
  const add = (name, { silentAfter = Infinity } = {}) => {
    const c = { id: `s${++n}`, name, rooms: new Set(), state: null, warns: [], answered: 0, silentAfter };
    c.player = new MentalPlayer({ getState: () => c.state, onWarn: (t) => c.warns.push(t) });
    c.recv = (ev, data) => {
      if (ev === 'state') c.state = data;
      if (ev === 'events') for (const e of data) {
        const w = c.player.check(c.state?.table.handNumber, e);
        if (w) c.warns.push(w);
      }
    };
    const sock = {
      id: c.id,
      join(code) { c.rooms.add(code); },
      emit() {},
      timeout(ms) {
        return {
          emit(_ev, payload, cb) {
            if (c.answered++ >= c.silentAfter) { setTimeout(() => cb(new Error('timeout')), ms); return; } // this game went quiet
            Promise.resolve().then(() => {
              let r;
              try { r = c.player.handle(payload); } catch (e) { r = { error: e.message }; }
              cb(null, r);
            });
          },
        };
      },
    };
    io.sockets.sockets.set(c.id, sock);
    c.sock = sock;
    clients.set(c.id, c);
    return c;
  };
  return { io, add };
}

const flush = () => new Promise((r) => setImmediate(r));
const KEY = (n) => `mental-key-${n}-xxxxxxxxxxxxxxxxxxxx`;

async function run(room, ms, humans, onTick = () => {}) {
  for (let t = 0; t < ms; t += 100) {
    for (let i = 0; i < 6; i++) await flush();
    onTick();
    const seat = room.table.toAct;
    const h = humans.find((m) => m.seat === seat && seat >= 0);
    if (h && !room.mp?.dealing) {
      const l = room.table.legalActions(seat);
      if (l) room.act(h, l.canCheck ? 'check' : 'call');
    }
    mock.timers.tick(100);
  }
}

test('players shuffle and deal: the host never holds a player\u2019s cards before showdown', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { Room } = await import('../server/rooms.js');
    const net = makeNet();
    const room = new Room(net.io, { fillBots: 5, botLevel: 'medium', startingStack: 100000, bigBlind: 100, allowRebuy: false });
    const cs = [net.add('Ann'), net.add('Bob'), net.add('Cat')];
    const ms = cs.map((c, i) => room.join(c.sock, KEY(i), c.name, null, { mp: 1 }));
    assert.equal(room.bots().length, 2);
    const total = () => room.table.seats.reduce((s, p) => s + (p ? p.stack + p.totalBet : 0), 0);
    const chips = total();
    room.start(ms[0]);
    let checked = 0;
    let shown = 0;
    await run(room, 300_000, ms, () => {
      const t = room.table;
      const mp = room.mp;
      if (!mp || mp.dealing || t.handOver || t.street === 'idle') return;
      for (const m of ms) {
        const p = t.seats[m.seat];
        if (!p?.inHand) continue;
        const c = cs[ms.indexOf(m)];
        const mine = c.player.holeFor(t.handNumber);
        assert.ok(mine && mine.length === 2, 'each player opened their own cards');
        assert.deepEqual(c.state.you.hole, [], 'the host never sends a player their cards');
        if (p.hole.every((x) => typeof x === 'number')) {
          // Host hasn't been shown them: it has every lock but the owner's.
          const pos = mp.lay.hole(mp.order.indexOf(m.seat));
          for (const q of pos) assert.ok(!mp.keys.get(q)?.has(m.key), 'host never got the owner\u2019s own lock');
          checked++;
        } else {
          assert.deepEqual(p.hole, mine, 'shown cards are the ones the player opened');
          shown++;
        }
      }
      // Bots' cards are opened by the host and are real, distinct cards.
      for (const b of room.bots()) {
        const p = t.seats[b.seat];
        if (p?.inHand) assert.ok(p.hole.every((x) => typeof x === 'string'));
      }
    });
    assert.ok(room.table.handNumber >= 10, `hands played: ${room.table.handNumber}`);
    assert.ok(checked > 100 && shown > 0, `checked ${checked}, shown ${shown}`);
    for (const c of cs) assert.deepEqual(c.warns, [], `${c.name}: no card check failed`);
    assert.equal(total(), chips, 'no chips created or lost');
  } finally { mock.timers.reset(); }
});

test('a player whose game goes quiet mid-hand: the hand is called off and bets come back', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { Room } = await import('../server/rooms.js');
    const net = makeNet();
    const room = new Room(net.io, { fillBots: 0, startingStack: 10000, bigBlind: 100 });
    // Bob's game answers the shuffle (p1, p2) and the deal (deal, hole), then stops.
    const cs = [net.add('Ann'), net.add('Bob', { silentAfter: 4 })];
    const ms = cs.map((c, i) => room.join(c.sock, KEY(10 + i), c.name, null, { mp: 1 }));
    room.start(ms[0]);
    const chat = [];
    const orig = room.systemChat.bind(room);
    room.systemChat = (t) => { chat.push(t); orig(t); };
    await run(room, 30_000, ms, () => {});
    assert.ok(chat.some((t) => /Hand cancelled/.test(t)), chat.join(' | '));
    const stacks = room.table.seats.filter(Boolean).map((p) => p.stack + p.totalBet);
    assert.equal(stacks.reduce((a, b) => a + b, 0), 20000, 'everyone got their bets back');
  } finally { mock.timers.reset(); }
});

test('solo against bots: no shuffle protocol, dealt as before', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { Room } = await import('../server/rooms.js');
    const net = makeNet();
    const room = new Room(net.io, { fillBots: 4 });
    const c = net.add('Ann');
    const m = room.join(c.sock, KEY(20), 'Ann', null, { mp: 1 });
    room.start(m);
    await run(room, 20_000, [m]);
    assert.ok(room.table.handNumber >= 1);
    assert.equal(room.mp, null);
    assert.equal(c.state.you.hole.length === 2 || !room.table.seats[m.seat].inHand, true);
  } finally { mock.timers.reset(); }
});
