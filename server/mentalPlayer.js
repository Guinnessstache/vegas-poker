// A player's side of the card protocol (see mental.js). Runs inside each player's own game,
// never on the host, so the secrets here never leave this player's PC except as the rules allow:
//   - locks for OTHER players' hole cards: given out when the hand is dealt
//   - locks for board cards: only once betting on the street before is over (or after we fold)
//   - locks for OUR OWN hole cards: only at showdown, when we're showing them anyway
// The host decides when to ask, but this code checks the table itself before answering.

import { newHandKeys, lockAndShuffle, relock, parseDeck, openCard, layout, scalarToHex } from './mental.js';

export const MP_VERSION = 1;
const NEXT_STREET = { preflop: 'flop', flop: 'turn', turn: 'river', river: 'showdown' };

export class MentalPlayer {
  /**
   * @param {object} o
   * @param {() => any} o.getState  the latest table state this game received ({ table, you })
   * @param {(text: string) => void} [o.onWarn]  a card check failed
   */
  constructor({ getState, onWarn } = {}) {
    this.getState = getState;
    this.onWarn = onWarn || (() => {});
    this.hands = new Map(); // id -> hand
    this.byNumber = new Map(); // table hand number -> hand
  }

  hand(id) {
    const h = this.hands.get(id);
    if (!h) throw new Error('Unknown hand');
    return h;
  }

  // Keep only the last few hands.
  remember(id, h) {
    this.hands.set(id, h);
    while (this.hands.size > 3) this.hands.delete(this.hands.keys().next().value);
  }

  handle(msg) {
    if (!msg || typeof msg.id !== 'string') throw new Error('Bad request');
    switch (msg.op) {
      case 'p1': { // lock everything with our shuffle key and shuffle
        if (this.hands.has(msg.id)) throw new Error('Already shuffled');
        const h = { keys: newHandKeys(), stage: 1 };
        this.remember(msg.id, h);
        return { deck: lockAndShuffle(msg.deck, h.keys.a) };
      }
      case 'p2': { // swap the shuffle key for one key per card position
        const h = this.hand(msg.id);
        if (h.stage !== 1) throw new Error('Out of order');
        h.stage = 2;
        return { deck: relock(msg.deck, h.keys.a, h.keys.b) };
      }
      case 'deal': return this.deal(msg);
      case 'hole': return this.hole(msg);
      case 'release': return this.release(msg);
      case 'open': return this.open(msg);
      default: throw new Error('Unknown request');
    }
  }

  // The hand is starting: learn our seat's card positions and give out our locks for everyone
  // else's hole cards (bots' included).
  deal({ id, hand, d2, order, seat }) {
    const h = this.hand(id);
    if (h.stage !== 2) throw new Error('Out of order');
    parseDeck(d2);
    const k = Array.isArray(order) ? order.indexOf(seat) : -1;
    if (k < 0 || order.length < 2 || order.length > 10) throw new Error('Not in this hand');
    const lay = layout(order.length);
    Object.assign(h, { stage: 3, handNumber: hand, d2, order: order.slice(), seat, lay, mine: lay.hole(k), cards: null, opened: new Map() });
    this.byNumber.set(hand, h);
    while (this.byNumber.size > 3) this.byNumber.delete(this.byNumber.keys().next().value);
    const keys = {};
    for (let pos = 0; pos < lay.holeCount; pos++) if (!h.mine.includes(pos)) keys[pos] = scalarToHex(h.keys.b[pos]);
    return { keys };
  }

  // Everyone else's locks for our two cards arrived: open them.
  hole({ id, keys }) {
    const h = this.hand(id);
    if (h.stage !== 3) throw new Error('Out of order');
    const cards = h.mine.map((pos) => {
      const others = keys?.[pos];
      if (!Array.isArray(others)) return null;
      return openCard(h.d2[pos], [...others, h.keys.b[pos]]);
    });
    if (cards.some((c) => !c) || cards[0] === cards[1]) {
      this.onWarn('Your cards failed the shuffle check. The host\u2019s game may have been modified.');
      throw new Error('Hole cards failed verification');
    }
    h.cards = cards;
    return { ok: true };
  }

  // The host asks for our locks on some positions. Check the table before giving each one.
  release({ id, positions }) {
    const h = this.hand(id);
    if (h.stage !== 3 || !Array.isArray(positions)) throw new Error('Out of order');
    const t = this.getState()?.table;
    if (!t || t.handNumber !== h.handNumber) throw new Error('Out of sync');
    const me = t.seats?.[h.seat];
    const out = !me || !me.inHand || me.folded;
    const bettingOver = t.toAct === -1;
    const canAct = t.seats.filter((q) => q && q.inHand && !q.folded && !q.allIn).length;
    const next = NEXT_STREET[t.street];
    const { lay } = h;
    const board = new Set([...lay.flop, ...lay.turn, ...lay.river]);
    // Board cards: the next street once its betting is done, or all of them once we're out.
    const boardOk = out ? board : new Set(bettingOver && lay[next] ? lay[next] : []);
    // Our own cards: only for a showdown (river betting done, or an all-in run-out).
    const showOk = !out && bettingOver && (t.street === 'river' || canAct <= 1);
    const keys = {};
    const refused = [];
    for (const pos of positions) {
      const p = Number(pos);
      let ok;
      if (h.mine.includes(p)) ok = showOk;
      else if (p >= 0 && p < lay.holeCount) ok = true;
      else ok = boardOk.has(p);
      if (ok) keys[p] = scalarToHex(h.keys.b[p]);
      else refused.push(p);
    }
    return { keys, refused };
  }

  // The host shares every lock for cards that are now face up, so we can check them ourselves.
  open({ id, keys }) {
    const h = this.hand(id);
    for (const [pos, list] of Object.entries(keys || {})) {
      const p = Number(pos);
      if (!Array.isArray(list) || !(p >= 0 && p < 52)) continue;
      const card = openCard(h.d2[p], [...list, h.keys.b[p]]);
      h.opened.set(p, card); // null = didn't open: caught when the card is shown
    }
    return { ok: true };
  }

  // Our hole cards for this table hand number, if this hand was dealt by the protocol.
  holeFor(handNumber) {
    return this.byNumber.get(handNumber)?.cards || null;
  }

  // Compare cards the host shows us with the cards we opened ourselves. Returns a warning or null.
  check(handNumber, ev) {
    const h = this.byNumber.get(handNumber);
    if (!h) return null;
    const bad = 'A card shown doesn\u2019t match the shuffle. The host\u2019s game may have been modified.';
    if (ev.type === 'board') {
      const pos = h.lay[ev.street];
      if (!pos) return null;
      const ok = pos.every((p, i) => h.opened.get(p) === ev.cards[i]);
      return ok ? null : bad;
    }
    if (ev.type === 'showdown' || ev.type === 'reveal') {
      for (const hand of ev.hands || []) {
        const k = h.order.indexOf(hand.seat);
        if (k < 0) return bad;
        const want = h.lay.hole(k).map((p) => (hand.seat === h.seat ? h.cards?.[h.mine.indexOf(p)] : h.opened.get(p)));
        if (!want.every((c, i) => c && c === hand.cards?.[i])) return bad;
      }
    }
    return null;
  }
}
