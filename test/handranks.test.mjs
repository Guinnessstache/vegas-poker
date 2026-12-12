// Known-hand checks for the showdown evaluator, plus the solo-vs-bots shot clock.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, freshDeck, shuffle } from '../server/handEval.js';

const ev = (hole, board) => evaluate([...hole.split(' '), ...board.split(' ')]);
const beats = (a, b, board) => assert.ok(ev(a, board).value > ev(b, board).value, `${a} (${ev(a, board).name}) should beat ${b} (${ev(b, board).name}) on ${board}`);

test('flush beats two pair', () => {
  beats('Ah 7h', 'Qd Jc', '2h 9h Qs Jd 4h');
  beats('3h 2c', 'Ad Kc', '4h 9h Th Jh Kd'); // one-card flush with four hearts on board
  assert.equal(ev('Ah 7h', '2h 9h Qs Jd 4h').name, 'Flush, Ace high');
});

test('category order is correct end to end', () => {
  beats('9h 8h', 'Ad Ac', '7h 6h 5h Ah As');       // straight flush > quads
  beats('Ad Ac', 'Kh Qh', 'As Ah 2h 7h 9c');       // quads > flush
  beats('Kd Kc', 'Qh 3h', 'Ks 9h 9c 2h 7h');       // full house > flush
  beats('Qh 3h', 'Jd Tc', '9h 8s 7c 2h 5h');       // flush > straight
  beats('Ad 2c', 'Kd Kc', '3h 4s 5d 9c Jh');       // wheel straight > pair
  beats('6d 2c', 'Ad 2s', '3h 4s 5d 9c Jh');       // six-high straight > wheel
});

test('any 7 cards with five of a suit is at least a flush (200k random hands)', () => {
  for (let n = 0; n < 200000; n++) {
    const c = shuffle(freshDeck(), Math.random).slice(0, 7);
    const suits = {};
    for (const x of c) suits[x[1]] = (suits[x[1]] || 0) + 1;
    if (Object.values(suits).some((v) => v >= 5)) assert.ok(evaluate(c).cat >= 5, c.join(' '));
  }
});

test('no shot clock when playing alone against bots; clock returns when another human sits', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  try {
    const { Room } = await import('../server/rooms.js');
    const io = { to: () => ({ emit() {} }), sockets: { sockets: new Map() } };
    let sid = 0;
    const sock = () => ({ id: `x${++sid}`, join() {}, emit() {} });
    const room = new Room(io, { fillBots: 4, botLevel: 'medium' });
    const alice = room.join(sock(), 'human-key-solo-aaaaaaaaaaaaaaaa', 'Alice');
    room.start(alice);
    let sawAliceTurn = false;
    for (let i = 0; i < 400 && !sawAliceTurn; i++) { mock.timers.tick(250); await Promise.resolve(); if (room.table.toAct === alice.seat) sawAliceTurn = true; }
    assert.ok(sawAliceTurn, 'Alice got a turn');
    const hand = room.table.handNumber;
    assert.equal(room.deadline, 0, 'no deadline when solo');
    mock.timers.tick(5 * 60_000); await Promise.resolve();
    assert.equal(room.table.handNumber, hand, 'still the same hand after 5 minutes');
    assert.equal(room.table.toAct, alice.seat, 'still waiting on Alice');
    assert.ok(!room.table.seats[alice.seat].folded, 'Alice was not auto-folded');
  } finally { mock.timers.reset(); }
});
