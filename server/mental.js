// "Mental poker": the players' own games shuffle and deal the cards, so the host's PC
// (which runs the table) never knows anyone's hole cards or the next board card.
//
// Shared by the host's server and every player's game (served to the browser at /shared/mental.js).
//
// How it works (commutative encryption on the ristretto255 elliptic-curve group):
//   Each card is a fixed point C on the curve. "Locking" a card with a secret number k means
//   computing k·C. Locks commute (a·b·C = b·a·C), so they can be added and removed in any order,
//   and without k nobody can tell which card k·C is.
//   1. Shuffle: every player in turn locks all 52 cards with one secret `a` and shuffles them.
//   2. Relock:  every player in turn removes `a` and puts a separate secret on each position `b[i]`.
//      Now each card position can be opened on its own, and only when every player opens it.
//   3. Dealing: to give you position i, everyone else sends you their b[i]. Only you hold the last
//      one, so only you see the card. The flop, turn and river are opened by everyone at once.
// A player never gives out the lock on their own hole cards (until they show them at showdown),
// so a modified host can't see them no matter what it asks for.

import { ristretto255, ristretto255_hasher } from './vendor/ristretto.js';

const Point = ristretto255.Point;
const Fn = Point.Fn;
const ORDER = Fn.ORDER;

export const DECK_SIZE = 52;
const RANKS = '23456789TJQKA';
const SUITS = 'shdc';
export const CARD_NAMES = [];
for (const r of RANKS) for (const s of SUITS) CARD_NAMES.push(r + s);

let cryptoImpl = globalThis.crypto;
// Node 18 has no global WebCrypto; the server passes node:crypto's webcrypto in.
export function useCrypto(c) { cryptoImpl = c; }

function randomBytes(n) {
  if (!cryptoImpl?.getRandomValues) throw new Error('No secure random source');
  return cryptoImpl.getRandomValues(new Uint8Array(n));
}

// Uniform secret in [1, ORDER-1] (64 random bytes reduced: bias is negligible).
export function randomScalar() {
  let x = 0n;
  for (const b of randomBytes(64)) x = (x << 8n) | BigInt(b);
  return (x % (ORDER - 1n)) + 1n;
}

function randomIndex(max) { // uniform integer in [0, max)
  const lim = Math.floor(0x100000000 / max) * max;
  for (;;) {
    const v = new DataView(randomBytes(4).buffer).getUint32(0);
    if (v < lim) return v % max;
  }
}

export const scalarToHex = (k) => k.toString(16).padStart(64, '0');
export function scalarFromHex(h) {
  if (typeof h !== 'string' || !/^[0-9a-f]{1,64}$/.test(h)) throw new Error('Bad key');
  const k = BigInt('0x' + h);
  if (k <= 0n || k >= ORDER) throw new Error('Bad key');
  return k;
}

// Card points: hashed from fixed labels, so nobody knows any relation between two cards.
let cardPoints = null;
let cardByHex = null;
function cards() {
  if (!cardPoints) {
    const enc = new TextEncoder();
    cardPoints = CARD_NAMES.map((_, i) => ristretto255_hasher.hashToCurve(enc.encode(`poker-night-live/card/${i}`)));
    cardByHex = new Map(cardPoints.map((p, i) => [p.toHex(), CARD_NAMES[i]]));
  }
  return cardPoints;
}

// The starting (unlocked) deck, as hex points.
export function initialDeck() { return cards().map((p) => p.toHex()); }

// Parse and sanity-check a deck from someone else: 52 distinct valid points.
export function parseDeck(hexes) {
  if (!Array.isArray(hexes) || hexes.length !== DECK_SIZE) throw new Error('Bad deck size');
  if (new Set(hexes).size !== DECK_SIZE) throw new Error('Deck has duplicate cards');
  return hexes.map((h) => {
    if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)) throw new Error('Bad card');
    const p = Point.fromHex(h);
    if (p.equals(Point.ZERO)) throw new Error('Bad card');
    return p;
  });
}

// A player's secrets for one hand.
export function newHandKeys() {
  return { a: randomScalar(), b: Array.from({ length: DECK_SIZE }, randomScalar) };
}

// Step 1: lock every card with `a`, then shuffle.
export function lockAndShuffle(deckHex, a) {
  const out = parseDeck(deckHex).map((p) => p.multiply(a).toHex());
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Step 2: swap the shuffle lock `a` for a separate lock b[i] on each position (no shuffling).
export function relock(deckHex, a, b) {
  const aInv = Fn.inv(a);
  return parseDeck(deckHex).map((p, i) => p.multiply(Fn.mul(aInv, b[i])).toHex());
}

// Open one position with every player's lock for it. Returns the card ("As") or null if the
// keys don't fit (a missing or tampered key, or a tampered deck).
export function openCard(pointHex, keys) {
  let k = 1n;
  for (const key of keys) k = Fn.mul(k, typeof key === 'bigint' ? key : scalarFromHex(key));
  let p;
  try { p = Point.fromHex(pointHex); } catch { return null; }
  cards();
  return cardByHex.get(p.multiply(Fn.inv(k)).toHex()) || null;
}

// Which deck positions each card goes to, for a hand dealt to `n` players in `order`.
// Cards come off the top one at a time like a real deal: one each round the table, twice,
// then burn-and-turn for the flop, turn and river.
export function layout(n) {
  return {
    hole: (k) => [k, n + k],                   // the k-th player dealt to (left of the button first)
    holeCount: 2 * n,
    flop: [2 * n + 1, 2 * n + 2, 2 * n + 3],   // 2n is the burn card
    turn: [2 * n + 5],
    river: [2 * n + 7],
  };
}
