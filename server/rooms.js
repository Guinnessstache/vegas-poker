// Room / lobby layer: join codes, seating, pacing, timers, chat, WebRTC signaling.

import { randomBytes, randomInt, webcrypto } from 'node:crypto';
import { Table, MAX_SEATS } from './poker.js';
import { useCrypto, initialDeck, parseDeck, openCard, layout } from './mental.js';
import { handAwards } from './awards.js';
import { BOT_LEVELS, LEVEL_LABEL, makeBotProfile, pickBotName, decide, thinkTime, botLine } from './bots.js';

const SEAT_ORDER = [3, 4, 2, 5, 1, 6, 0, 7]; // best views (facing the dealer) first

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
const CODE_LEN = 5;
const DISCONNECT_REMOVE_MS = 3 * 60 * 1000;
// Quick Match lobby: once most players are ready, the rest get this long before the game starts.
export const LOBBY_LAST_CALL_MS = 20_000;
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;

export const rooms = new Map();

useCrypto(webcrypto);
// How long a player's game gets to answer a card-protocol request before the hand is called off.
export const MP_TIMEOUT_MS = 10_000;
const NEXT_STREET = { preflop: 'flop', flop: 'turn', turn: 'river', river: 'showdown' };

function makeCode() {
  for (let tries = 0; tries < 1000; tries++) {
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
  throw new Error('Could not allocate room code');
}

const clampInt = (v, min, max, dflt) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};

export function cleanName(name) {
  const n = String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
  return n || 'Player';
}

export function normalizeSettings(s = {}) {
  const bigBlind = clampInt(s.bigBlind, 2, 1_000_000, 100);
  return {
    startingStack: clampInt(s.startingStack, bigBlind * 10, 100_000_000, 10_000),
    bigBlind,
    smallBlind: Math.max(1, Math.floor(bigBlind / 2)),
    actionTime: clampInt(s.actionTime, 10, 120, 30),
    allowRebuy: s.allowRebuy !== false,
    // Keep the table filled with computer players up to this many seated players (0 = off).
    fillBots: clampInt(s.fillBots, 0, MAX_SEATS, 0),
    botLevel: BOT_LEVELS.includes(s.botLevel) ? s.botLevel : 'medium',
    // Shown in the Steam table browser (the desktop app lists it; the server just remembers it).
    listed: !!s.listed,
    // Quick Match: players gather in a ready-check lobby before anyone is dealt in.
    quickLobby: !!s.quickLobby,
  };
}

export class Room {
  constructor(io, settings) {
    this.io = io;
    this.code = makeCode();
    this.settings = normalizeSettings(settings);
    this.table = new Table({ smallBlind: this.settings.smallBlind, bigBlind: this.settings.bigBlind, maxSeats: MAX_SEATS });
    this.members = new Map(); // key -> member
    this.hostKey = null;
    this.running = false;
    this.timers = { turn: null, advance: null, next: null, bot: null, wait: null };
    this.deadline = 0;
    this.chat = [];
    this.banned = new Set(); // client keys and Steam IDs the host kicked
    this.emptySince = Date.now();
    // Quick Match lobby: nobody is dealt in (and no bots sit down) until the players are ready.
    this.inLobby = false;
    this.lobbyUntil = 0;
    if (this.settings.quickLobby) {
      this.inLobby = true;
      this.waitFill = this.settings.fillBots;
      this.settings = { ...this.settings, fillBots: 0 };
    }
    rooms.set(this.code, this);
  }

  // ---------- Quick Match lobby ----------
  lobbyHumans() { return [...this.members.values()].filter((m) => !m.bot && m.connected); }

  setReady(m, on) {
    if (!this.inLobby) return null;
    m.ready = !!on;
    this.checkLobby();
    this.broadcastRoom();
    return null;
  }

  // Start when everyone is ready or the table is full. Once most players are ready, the rest
  // get LOBBY_LAST_CALL_MS, so one player who walked away can't hold the table up.
  checkLobby() {
    if (!this.inLobby) return;
    const humans = this.lobbyHumans();
    const ready = humans.filter((m) => m.ready).length;
    if (humans.length && (ready === humans.length || humans.length >= MAX_SEATS)) { this.endLobby(); return; }
    const most = humans.length >= 2 && ready * 2 >= humans.length;
    if (most && !this.lobbyUntil) {
      this.lobbyUntil = Date.now() + LOBBY_LAST_CALL_MS;
      this.timers.wait = setTimeout(() => this.endLobby(), LOBBY_LAST_CALL_MS);
    } else if (!most && this.lobbyUntil) {
      clearTimeout(this.timers.wait);
      this.timers.wait = null;
      this.lobbyUntil = 0;
    }
  }

  // Lobby over: bots fill the empty seats and the game starts.
  endLobby() {
    if (!this.inLobby) return;
    this.inLobby = false;
    this.lobbyUntil = 0;
    clearTimeout(this.timers.wait);
    this.timers.wait = null;
    this.settings = { ...this.settings, fillBots: this.waitFill || 0 };
    this.rebalanceBots();
    if (this.table.canStart()) {
      this.running = true;
      this.systemChat('Shuffle up and deal! Bots fill any empty seats and step aside when more players join.');
    }
    this.broadcastRoom();
    this.maybeStartHand();
  }

  // ---------- membership ----------
  memberBySocket(socketId) {
    for (const m of this.members.values()) if (m.socketId === socketId) return m;
    return null;
  }
  memberByPid(pid) {
    for (const m of this.members.values()) if (m.pid === pid) return m;
    return null;
  }

  isBanned(key, steamId) { return this.banned.has(key) || (!!steamId && this.banned.has(`steam:${steamId}`)); }

  join(socket, key, name, steamId, caps = {}) {
    let m = this.members.get(key);
    if (m) {
      m.mp = Number(caps.mp) >= 1;
      // Reconnect.
      if (m.socketId && m.socketId !== socket.id) this.io.sockets.sockets.get(m.socketId)?.disconnect(true);
      m.socketId = socket.id;
      m.connected = true;
      if (name) m.name = cleanName(name);
      clearTimeout(m.removeTimer);
      if (m.seat >= 0 && this.table.seats[m.seat]) this.table.seats[m.seat].name = m.name;
    } else {
      m = {
        key,
        pid: randomBytes(6).toString('hex'),
        name: cleanName(name),
        socketId: socket.id,
        connected: true,
        seat: -1,
        bank: this.settings.startingStack, // chips held while standing
        media: { cam: false, mic: false },
        color: this.members.size % 8,
        steamId: steamId ? String(steamId).slice(0, 24) : null,
        mp: Number(caps.mp) >= 1, // this player's game can take part in the card shuffle
      };
      this.members.set(key, m);
      if (!this.hostKey) this.hostKey = key;
      // Fill the best-view seats (facing the dealer) first; a table-filling bot gives up its seat.
      let free = this.freeSeat();
      if (free < 0 && this.makeRoomForHuman()) free = this.freeSeat();
      if (free >= 0) this.sit(m, free, true);
      else m.wantsSeat = true; // seated as soon as a bot's seat frees up (end of hand)
      this.systemChat(`${m.name} joined the table.`);
      if (this.inLobby) { m.ready = false; this.checkLobby(); }
    }
    if (this.pausedEmpty) { this.pausedEmpty = false; this.running = true; this.systemChat('Welcome back — resuming.'); }
    socket.join(this.code);
    this.emptySince = 0;
    this.broadcastRoom();
    this.sendState(m);
    socket.emit('chatHistory', this.chat.slice(-50));
    this.rebalanceBots();
    this.maybeStartHand();
    return m;
  }

  sit(m, seat, quiet = false) {
    if (m.seat >= 0) {
      if (this.table.seats[m.seat]?.inHand && !this.table.handOver && this.table.street !== 'idle') return 'Cannot change seats during a hand';
      this.stand(m, true);
    }
    if (m.bank <= 0) {
      if (!this.settings.allowRebuy) return 'You are out of chips';
      m.bank = this.settings.startingStack;
    }
    if (!this.table.sit(seat, { id: m.pid, name: m.name, stack: m.bank })) return 'Seat taken';
    m.seat = seat;
    m.bank = 0;
    if (!quiet) this.systemChat(`${m.name} sat down.`);
    this.afterChange();
    this.maybeStartHand();
    return null;
  }

  stand(m, quiet = false) {
    if (m.seat < 0) return;
    const p = this.table.seats[m.seat];
    if (p) {
      m.bank = p.stack;
      this.table.stand(m.seat);
    }
    m.seat = -1;
    if (!quiet) this.systemChat(`${m.name} stood up.`);
    this.afterChange();
  }

  leave(m) {
    this.stand(m, true);
    this.members.delete(m.key);
    this.systemChat(m.bot ? `\u{1F916} ${m.name} left the table.` : `${m.name} left.`);
    this.io.to(this.code).emit('peerLeft', { pid: m.pid });
    if (this.hostKey === m.key) {
      const humans = [...this.members.values()].filter((x) => !x.bot);
      const next = humans.find((x) => x.connected) || humans[0];
      this.hostKey = next ? next.key : null;
      if (next) this.systemChat(`${next.name} is now the host.`);
    }
    if (!m.bot) this.rebalanceBots();
    if (this.inLobby) this.checkLobby();
    this.broadcastRoom();
    this.checkEmpty();
  }

  disconnect(m) {
    m.connected = false;
    m.socketId = null;
    m.media = { cam: false, mic: false };
    this.io.to(this.code).emit('peerLeft', { pid: m.pid });
    m.removeTimer = setTimeout(() => {
      if (!m.connected && this.members.get(m.key) === m) this.leave(m);
    }, DISCONNECT_REMOVE_MS);
    this.broadcastRoom();
    // If it's their turn, shorten the clock.
    if (m.seat >= 0 && this.table.toAct === m.seat) this.startTurnTimer();
    // Nobody left but bots: stop dealing until someone comes back.
    if (!this.humansConnected() && this.running) { this.running = false; this.pausedEmpty = true; }
    if (this.inLobby) { this.checkLobby(); this.broadcastRoom(); }
    this.checkEmpty();
  }

  humansConnected() { return [...this.members.values()].some((m) => m.connected && !m.bot); }

  checkEmpty() {
    if (!this.humansConnected() && !this.emptySince) this.emptySince = Date.now();
  }

  isHost(m) { return m.key === this.hostKey; }

  // ---------- computer players ----------
  freeSeat() {
    const i = SEAT_ORDER.find((s) => s < this.table.maxSeats && !this.table.seats[s]);
    return i === undefined ? -1 : i;
  }

  seatedCount() { return this.table.seats.filter((p) => p && !p.leaving).length; }
  bots() { return [...this.members.values()].filter((m) => m.bot); }
  betweenHands() { return this.table.street === 'idle' || this.table.handOver; }

  addBot(level, { auto = false } = {}) {
    const seat = this.freeSeat();
    if (seat < 0) return 'The table is full';
    level = BOT_LEVELS.includes(level) ? level : 'medium';
    const taken = new Set([...this.members.values()].map((x) => x.name));
    const pid = randomBytes(6).toString('hex');
    const m = {
      key: `bot:${pid}`, pid, name: pickBotName(taken), socketId: null, connected: true, seat: -1,
      bank: this.settings.startingStack, media: { cam: false, mic: false }, color: this.members.size % 8,
      bot: { level, auto, profile: makeBotProfile(level) },
    };
    this.members.set(m.key, m);
    this.emptySince = this.humansConnected() ? 0 : this.emptySince;
    const err = this.sit(m, seat, true);
    if (err) { this.members.delete(m.key); return err; }
    this.systemChat(`\u{1F916} ${m.name} (${LEVEL_LABEL[level]} bot) sat down.`);
    this.broadcastRoom();
    return null;
  }

  removeBot(m) {
    if (!m?.bot) return 'Not a bot';
    this.leave(m); // folds if mid-hand
    return null;
  }

  // Take an auto-fill bot out so a real player can sit (only between hands).
  makeRoomForHuman() {
    if (!this.betweenHands()) return false;
    const b = this.bots().filter((x) => x.bot.auto && x.seat >= 0).pop();
    if (!b) return false;
    this.leave(b);
    return true;
  }

  // Keep the table at `fillBots` seated players using auto bots.
  rebalanceBots() {
    const target = this.settings.fillBots;
    if (!this.betweenHands()) return; // settle after the hand
    // Freezeout: bots only fill seats before the first hand, so the game can actually end.
    const canAdd = this.settings.allowRebuy || this.table.handNumber === 0;
    // Waiting humans get seats first.
    for (const m of this.members.values()) {
      if (m.bot || !m.wantsSeat || m.seat >= 0 || !m.connected) continue;
      if (this.freeSeat() < 0 && !this.makeRoomForHuman()) break;
      m.wantsSeat = false;
      this.sit(m, this.freeSeat(), true);
    }
    const autos = () => this.bots().filter((b) => b.bot.auto);
    let guard = 0;
    while (target && canAdd && this.seatedCount() < target && this.freeSeat() >= 0 && guard++ < MAX_SEATS) {
      if (this.addBot(this.settings.botLevel, { auto: true })) break;
    }
    while (this.seatedCount() > Math.max(target, 0) && autos().length && guard++ < MAX_SEATS * 2) {
      if (!target || this.seatedCount() > target) this.leave(autos().pop()); else break;
    }
  }

  // Host removes a player (or bot). Kicked players can't rejoin this table.
  kick(m, pid) {
    if (!this.isHost(m)) return 'Only the host can remove players';
    const target = this.memberByPid(pid);
    if (!target) return 'That player already left';
    if (target === m) return 'You can\u2019t remove yourself';
    if (target.bot) return this.removeBot(target);
    this.banned.add(target.key);
    if (target.steamId) this.banned.add(`steam:${target.steamId}`);
    this.toSocket(target, 'kicked', {});
    const sock = target.socketId && this.io.sockets.sockets.get(target.socketId);
    this.leave(target);
    this.systemChat(`${target.name} was removed by the host.`);
    if (sock) setTimeout(() => sock.disconnect(true), 300);
    return null;
  }

  setListed(m, on) {
    if (!this.isHost(m)) return 'Only the host can change this';
    this.settings = { ...this.settings, listed: !!on };
    this.systemChat(on ? 'This table is now listed in Browse tables.' : 'This table is no longer listed publicly.');
    this.broadcastRoom();
    return null;
  }

  hostAddBot(m, level) {
    if (!this.isHost(m)) return 'Only the host can add bots';
    const err = this.addBot(level);
    if (!err) this.maybeStartHand();
    return err;
  }

  hostRemoveBot(m, pid) {
    if (!this.isHost(m)) return 'Only the host can remove bots';
    const b = this.memberByPid(pid);
    if (!b?.bot) return 'No such bot';
    return this.removeBot(b);
  }

  hostBotFill(m, count, level) {
    if (!this.isHost(m)) return 'Only the host can change bot settings';
    this.settings = normalizeSettings({ ...this.settings, fillBots: count, botLevel: level });
    const { fillBots, botLevel } = this.settings;
    this.systemChat(fillBots ? `Bots will keep the table at ${fillBots} players (${LEVEL_LABEL[botLevel]}).` : 'Auto-fill bots turned off.');
    if (!fillBots) for (const b of this.bots().filter((x) => x.bot.auto)) { if (this.betweenHands()) this.leave(b); else b.bot.leaveAfterHand = true; }
    this.rebalanceBots();
    this.broadcastRoom();
    this.maybeStartHand();
    return null;
  }

  botAct(m, seat, hand) {
    const t = this.table;
    if (t.toAct !== seat || t.handNumber !== hand || m.seat !== seat) return;
    let choice = null;
    try { choice = decide(t, seat, m.bot.profile); } catch (e) { console.error('[bot]', e); }
    let r = choice ? t.act(seat, choice.action, choice.amount) : { ok: false };
    if (!r.ok) {
      const legal = t.legalActions(seat);
      if (!legal) return;
      r = t.act(seat, legal.canCheck ? 'check' : 'fold');
    }
    this.afterChange();
  }

  // Achievements earned this hand, sent to each (human) player's game to unlock.
  sendAwards() {
    const t = this.table;
    let awards;
    try {
      awards = handAwards(t, {
        startingStack: this.settings.startingStack,
        isHuman: (seat) => { const m = this.memberBySeat(seat); return !!m && !m.bot; },
        botLevel: (seat) => this.memberBySeat(seat)?.bot?.level || null,
        peakSeated: this.peakSeated || 0,
      });
    } catch (e) { console.error('[awards]', e); return; }
    for (const [seat, a] of awards) {
      const m = this.memberBySeat(seat);
      if (!m || m.bot) continue;
      // Comeback: dropped under 5 big blinds, later back to a full starting stack.
      const stack = t.seats[seat]?.stack ?? 0;
      if (stack === 0) m.wasShort = false; // busting and rebuying isn't a comeback
      else if (stack < t.bb * 5) m.wasShort = true;
      if (m.wasShort && stack >= this.settings.startingStack) { a.ids.add('COMEBACK'); m.wasShort = false; }
      this.toSocket(m, 'awards', { ids: [...a.ids], stats: a.stats });
    }
  }

  // After each hand: bots that busted rebuy (or leave in a freezeout), table talk, fill seats.
  botsAfterHand(results) {
    const t = this.table;
    const bigPot = t.bb * 20;
    for (const w of results?.winners || []) {
      const m = this.memberBySeat(w.seat);
      if (m?.bot && w.amount >= bigPot && Math.random() < 0.25) this.pushChat({ pid: m.pid, name: m.name, text: botLine('win') });
    }
    for (const b of this.bots()) {
      const p = b.seat >= 0 ? t.seats[b.seat] : null;
      if (b.bot.leaveAfterHand) { this.leave(b); continue; }
      if (!p || p.stack > 0) continue;
      if (this.settings.allowRebuy) {
        p.stack = this.settings.startingStack;
        if (Math.random() < 0.4) this.pushChat({ pid: b.pid, name: b.name, text: botLine('rebuy') });
        this.systemChat(`\u{1F916} ${b.name} rebought (${this.settings.startingStack.toLocaleString()}).`);
      } else {
        this.pushChat({ pid: b.pid, name: b.name, text: botLine('bust') });
        this.leave(b);
      }
    }
    this.rebalanceBots();
  }

  // ---------- game flow ----------
  start(m) {
    if (!this.isHost(m)) return 'Only the host can start the game';
    if (this.inLobby) { this.endLobby(); return null; }
    if (!this.table.canStart()) return 'Need at least 2 seated players with chips';
    this.running = true;
    this.systemChat('The host started the game. Good luck!');
    this.broadcastRoom();
    this.maybeStartHand();
    return null;
  }

  pause(m) {
    if (!this.isHost(m)) return 'Only the host can pause';
    this.running = false;
    this.systemChat('The game will pause after this hand.');
    this.broadcastRoom();
    return null;
  }

  maybeStartHand() {
    if (!this.running || this.timers.next || this.shuffling) return;
    const t = this.table;
    if (t.street !== 'idle') return;
    if (!t.canStart()) return;
    // Two or more players at the table: their games shuffle the deck while the table pauses
    // between hands, so the host never knows the cards.
    const parts = this.mentalParticipants();
    const prep = parts.length >= 2 ? this.shuffleDeck(parts) : null;
    if (prep) this.shuffling = true;
    this.timers.next = setTimeout(() => {
      this.timers.next = null;
      if (!prep) { this.beginHand(null); return; }
      prep.then((deal) => { this.shuffling = false; this.beginHand(deal); });
    }, 1200);
  }

  beginHand(deal) {
    const t = this.table;
    if (!this.running || t.street !== 'idle' || !t.canStart()) { this.maybeStartHand(); return; }
    if (deal?.error) {
      // A player's game didn't take part: sit them out so the table can carry on.
      const m = deal.member;
      const p = m && m.seat >= 0 ? t.seats[m.seat] : null;
      if (p) {
        p.sittingOut = true;
        this.systemChat(`${m.name} couldn’t join the shuffle and was sat out.`);
        this.toSocket(m, 'toast', 'Your game couldn’t join the shuffle, so you were sat out. Click "I\'m back" to play again.');
      } else console.warn('[mp] shuffle failed:', deal.error.message);
      this.afterChange();
      this.maybeStartHand();
      return;
    }
    // Who's playing changed while shuffling: shuffle again for the new line-up.
    const parts = this.mentalParticipants();
    const same = deal ? deal.parts.length === parts.length && deal.parts.every((m, i) => m === parts[i]) : parts.length < 2;
    if (!same) { this.maybeStartHand(); return; }
    // Apply any pending blind change.
    t.sb = this.settings.smallBlind;
    t.bb = this.settings.bigBlind;
    // Sync names.
    for (const m of this.members.values()) if (m.seat >= 0 && t.seats[m.seat]) t.seats[m.seat].name = m.name;
    this.mp = null;
    if (!t.startHand({ mental: !!deal })) return;
    this.peakSeated = Math.max(this.peakSeated || 0, t.seats.filter((p) => p && p.inHand).length);
    if (deal) this.dealMental(deal);
    else this.afterChange();
  }

  // ---------- mental poker (see mental.js) ----------
  // Seated players whose own games will lock the deck this hand, in seat order.
  mentalParticipants() {
    const out = [];
    for (const seat of this.table.eligibleForHand()) {
      const m = this.memberBySeat(seat);
      if (m && !m.bot && m.connected && m.mp) out.push(m);
    }
    return out;
  }

  // Send one card-protocol request to a player's game and wait for its answer.
  ask(m, payload, timeoutMs = MP_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const fail = (why) => { const e = new Error(why); e.member = m; reject(e); };
      const attempt = () => {
        const sock = m.socketId && this.io.sockets?.sockets?.get(m.socketId);
        if (!sock) {
          if (Date.now() >= deadline) return fail(`${m.name} is not connected`);
          setTimeout(attempt, 250);
          return;
        }
        sock.timeout(Math.max(500, deadline - Date.now())).emit('mp', payload, (err, res) => {
          if (err) return fail(`${m.name}’s game didn’t answer`);
          if (!res || res.error) return fail(res?.error || 'No answer');
          resolve(res);
        });
      };
      attempt();
    });
  }

  // Every player locks and shuffles the deck in turn, then relocks each position separately.
  async shuffleDeck(parts) {
    const id = randomBytes(8).toString('hex');
    try {
      let deck = initialDeck();
      for (const op of ['p1', 'p2']) {
        for (const m of parts) {
          const r = await this.ask(m, { op, id, deck });
          try { parseDeck(r.deck); } catch (e) { e.member = m; throw e; }
          deck = r.deck;
        }
      }
      return { id, parts, d2: deck };
    } catch (error) {
      return { error, member: error.member || null };
    }
  }

  // The hand was dealt as deck positions: everyone hands over their locks for each other's
  // hole cards, each player opens their own two cards, and the host opens the bots' cards.
  dealMental(deal) {
    const t = this.table;
    const order = t.dealOrder.slice();
    const lay = layout(order.length);
    const seatOf = new Map(deal.parts.map((m) => [m, m.seat]));
    const mp = {
      id: deal.id, hand: t.handNumber, parts: deal.parts, seatOf, order, lay, d2: deal.d2,
      keys: new Map(), // position -> Map(member key -> that player's lock, hex)
      dealing: true, released: new Set(),
    };
    this.mp = mp;
    const addKey = (m, pos, hex) => {
      if (!mp.keys.has(pos)) mp.keys.set(pos, new Map());
      mp.keys.get(pos).set(m.key, hex);
    };
    const keysFor = (pos, except) => mp.parts.filter((m) => m !== except).map((m) => mp.keys.get(pos)?.get(m.key));
    mp.keysFor = keysFor;
    mp.addKey = addKey;
    const holeOf = (seat) => lay.hole(order.indexOf(seat));

    mp.dealt = (async () => {
      const answers = await Promise.all(mp.parts.map((m) => this.ask(m, { op: 'deal', id: mp.id, hand: mp.hand, d2: mp.d2, order, seat: seatOf.get(m) })));
      answers.forEach((r, i) => {
        const m = mp.parts[i];
        const own = holeOf(seatOf.get(m));
        for (let pos = 0; pos < lay.holeCount; pos++) {
          if (own.includes(pos)) continue;
          const hex = r.keys?.[pos];
          if (typeof hex !== 'string') throw Object.assign(new Error(`${m.name}’s game held back a card`), { member: m });
          addKey(m, pos, hex);
        }
      });
      // Each player gets everyone else's locks for their own two cards.
      await Promise.all(mp.parts.map((m) => {
        const keys = {};
        for (const pos of holeOf(seatOf.get(m))) keys[pos] = keysFor(pos, m);
        return this.ask(m, { op: 'hole', id: mp.id, keys });
      }));
      // Bots (and anyone whose game isn't shuffling) are dealt by the host, which can open
      // their cards with everyone's locks.
      for (const seat of order) {
        const p = t.seats[seat];
        if (!p || mp.parts.some((m) => seatOf.get(m) === seat)) continue;
        const cards = holeOf(seat).map((pos) => openCard(mp.d2[pos], keysFor(pos)));
        if (cards.some((c) => !c)) throw new Error('A card failed the shuffle check');
        holeOf(seat).forEach((pos, i) => t.known.set(pos, cards[i]));
        p.hole = cards;
      }
    })();
    mp.dealt.then(() => {
      if (this.mp !== mp) return;
      mp.dealing = false;
      this.afterChange();
    }, (e) => {
      if (this.mp !== mp) return;
      mp.dealing = false;
      this.voidMental(mp, e);
    });
  }

  // Before the next street: get the locks for its board cards (and, for a showdown or an all-in
  // run-out, the live players' own locks), open the cards, and let every game check them.
  async openForStreet(mp) {
    const t = this.table;
    await mp.dealt;
    if (this.mp !== mp || t.handOver) return false;
    const next = NEXT_STREET[t.street];
    const board = next && next !== 'showdown' ? mp.lay[next] : [];
    const canAct = t.seats.filter((q) => q && q.inHand && !q.folded && !q.allIn).length;
    const showHands = next === 'showdown' || canAct <= 1;
    const liveSeats = t.activePlayers();
    const showSeats = showHands ? liveSeats.filter((s) => t.seats[s].hole.some((c) => typeof c === 'number')) : [];
    const holeOf = (seat) => mp.lay.hole(mp.order.indexOf(seat));

    await Promise.all(mp.parts.map(async (m) => {
      const want = board.filter((pos) => !mp.keys.get(pos)?.has(m.key));
      if (showSeats.includes(mp.seatOf.get(m))) want.push(...holeOf(mp.seatOf.get(m)));
      if (!want.length) return;
      const r = await this.ask(m, { op: 'release', id: mp.id, positions: want });
      for (const pos of want) {
        const hex = r.keys?.[pos];
        if (typeof hex !== 'string') throw Object.assign(new Error(`${m.name}’s game wouldn’t open a card`), { member: m });
        mp.addKey(m, pos, hex);
      }
    }));
    if (this.mp !== mp || t.handOver) return false;

    const opened = [...board];
    for (const pos of board) {
      const card = openCard(mp.d2[pos], mp.keysFor(pos));
      if (!card) throw new Error('A board card failed the shuffle check');
      t.known.set(pos, card);
    }
    for (const seat of showSeats) {
      const cards = holeOf(seat).map((pos) => openCard(mp.d2[pos], mp.keysFor(pos)));
      if (cards.some((c) => !c)) throw new Error('A player’s cards failed the shuffle check');
      t.seats[seat].hole = cards;
      opened.push(...holeOf(seat));
    }
    // Bots' cards shown at showdown are checked by the players too.
    if (showHands) for (const seat of liveSeats) if (!showSeats.includes(seat)) opened.push(...holeOf(seat));
    // Share every lock for the cards about to be shown, so each game can check them itself.
    if (opened.length) {
      for (const m of mp.parts) {
        const keys = {};
        for (const pos of opened) keys[pos] = mp.keysFor(pos, m);
        this.ask(m, { op: 'open', id: mp.id, keys }, 3000).catch(() => {});
      }
    }
    return true;
  }

  // Players who fold hand over their board locks right away, so the board can still be dealt
  // if they leave. (Safe: anyone still in the hand holds their own locks.)
  releaseFolded() {
    const mp = this.mp;
    const t = this.table;
    if (!mp || mp.dealing || t.handOver) return;
    const board = [...mp.lay.flop, ...mp.lay.turn, ...mp.lay.river];
    for (const m of mp.parts) {
      const p = t.seats[mp.seatOf.get(m)];
      if (mp.released.has(m.key) || !(p?.folded || !p?.inHand)) continue;
      mp.released.add(m.key);
      this.ask(m, { op: 'release', id: mp.id, positions: board }, 5000).then((r) => {
        if (this.mp !== mp) return;
        for (const pos of board) if (typeof r.keys?.[pos] === 'string') mp.addKey(m, pos, r.keys[pos]);
      }, () => {});
    }
  }

  voidMental(mp, err) {
    if (this.mp !== mp) return;
    const t = this.table;
    if (t.handOver) { this.mp = null; return; } // the hand already ended (everyone else folded)
    console.warn('[mp] hand called off:', err?.message || err);
    clearTimeout(this.timers.advance);
    this.timers.advance = null;
    clearTimeout(this.timers.bot);
    this.timers.bot = null;
    const who = err?.member;
    const reason = who && !who.connected ? `${who.name} disconnected` : (err?.message || 'a card couldn’t be opened');
    t.voidHand(reason);
    this.mp = null;
    this.systemChat(`Hand cancelled (${reason}). Everyone got their bets back.`);
    this.afterChange();
  }

  act(m, action, amount) {
    if (m.seat < 0) return 'You are not seated';
    if (this.mp?.dealing) return 'Still dealing…';
    const r = this.table.act(m.seat, action, amount);
    if (!r.ok) return r.error;
    this.afterChange();
    return null;
  }

  // Run after every mutation: flush events, schedule pacing, send state.
  afterChange() {
    const t = this.table;
    const events = t.drainEvents();
    if (events.length) this.io.to(this.code).emit('events', events);

    clearTimeout(this.timers.turn);
    this.timers.turn = null;
    this.deadline = 0;

    if (t.pendingAdvance && !this.timers.advance) {
      const allInRunout = t.seats.filter((p) => p && p.inHand && !p.folded && !p.allIn).length <= 1;
      const delay = allInRunout ? 2200 : 1100;
      // Player-shuffled hand: open the next cards while the table pauses (asked after this
      // state goes out, so every game sees that betting is over before it's asked).
      const mp = this.mp && this.mp.hand === t.handNumber ? this.mp : null;
      const opening = mp ? Promise.resolve().then(() => this.openForStreet(mp)).catch((e) => { this.voidMental(mp, e); return false; }) : null;
      const go = () => { this.timers.advance = null; t.advance(); this.afterChange(); };
      this.timers.advance = setTimeout(() => {
        if (!opening) { go(); return; }
        opening.then((ok) => {
          if (ok && this.mp === mp && t.pendingAdvance && !t.handOver) go();
          else if (this.timers.advance) this.timers.advance = null;
        });
      }, delay);
    } else if (t.handOver && !this.timers.next) {
      const uncontested = t.lastResults?.uncontested;
      this.sendAwards();
      this.timers.next = setTimeout(() => {
        this.timers.next = null;
        const results = t.lastResults;
        t.endHandCleanup();
        // Bust-outs: auto-stand players with no chips if rebuys are off.
        for (const m of this.members.values()) {
          const p = m.seat >= 0 ? t.seats[m.seat] : null;
          if (m.seat >= 0 && !p) m.seat = -1; // seat was cleared (left mid-hand)
        }
        this.botsAfterHand(results);
        this.afterChange();
        this.maybeStartHand();
      }, uncontested || t.lastResults?.void ? 2800 : 6500);
    } else if (t.toAct >= 0) {
      this.startTurnTimer();
    }
    this.sendStateAll();
    if (this.mp) Promise.resolve().then(() => this.releaseFolded());
  }

  startTurnTimer() {
    const t = this.table;
    clearTimeout(this.timers.turn);
    clearTimeout(this.timers.bot);
    this.timers.bot = null;
    const seat = t.toAct;
    if (seat < 0 || this.mp?.dealing) return;
    const m = this.memberBySeat(seat);
    if (m?.bot) {
      const hand = t.handNumber;
      let delay = thinkTime(t, seat, m.bot.profile);
      if (t.street === 'preflop' && t.seats.every((q) => !q || !q.acted)) delay += 2000; // let the deal animation play
      this.timers.bot = setTimeout(() => { this.timers.bot = null; this.botAct(m, seat, hand); }, delay);
    }
    const p = t.seats[seat];
    let ms = this.settings.actionTime * 1000;
    if (t.street === 'preflop' && t.seats.every((q) => !q || !q.acted)) ms += 2500; // deal animation
    if (!m || !m.connected) ms = 6000;
    if (p?.sittingOut) ms = 1500;
    // Playing alone against bots: no shot clock. Nobody is waiting on you, and a casual player
    // should never be auto-folded while still thinking.
    const soloVsBots = m && !m.bot && m.connected && !p?.sittingOut && !this.otherHumansSeated(m);
    if (soloVsBots) {
      this.deadline = 0;
      this.turnTotal = 0;
      this.sendStateAll();
      return;
    }
    this.deadline = Date.now() + ms;
    this.turnTotal = ms;
    const hand = t.handNumber;
    this.timers.turn = setTimeout(() => {
      if (t.toAct !== seat || t.handNumber !== hand) return;
      const legal = t.legalActions(seat);
      if (!legal) return;
      t.act(seat, legal.canCheck ? 'check' : 'fold');
      if (!legal.canCheck && m && !m.bot) this.systemChat(`${m.name} ran out of time and folded.`);
      if (m && m.connected && !p.sittingOut && !legal.canCheck) {
        // Timed out facing a bet: sit them out so the table isn't held up.
        p.sittingOut = true;
        this.toSocket(m, 'toast', 'You timed out and were sat out. Click "I\'m back" to play again.');
      }
      this.afterChange();
    }, ms);
    this.sendStateAll();
  }

  otherHumansSeated(me) {
    for (const x of this.members.values()) if (x !== me && !x.bot && x.connected && x.seat >= 0) return true;
    return false;
  }

  memberBySeat(seat) {
    for (const m of this.members.values()) if (m.seat === seat) return m;
    return null;
  }

  rebuy(m) {
    if (!this.settings.allowRebuy) return 'Rebuys are disabled';
    if (m.seat < 0) { m.bank = Math.max(m.bank, this.settings.startingStack); this.afterChange(); return null; }
    const p = this.table.seats[m.seat];
    if (p.inHand && this.table.street !== 'idle' && !this.table.handOver) return 'Wait until the hand is over';
    if (p.stack >= this.settings.startingStack) return 'You already have a full stack';
    const add = this.settings.startingStack - p.stack;
    p.stack = this.settings.startingStack;
    m.wasShort = false; // topping up isn't a comeback
    this.systemChat(`${m.name} topped up (+${add.toLocaleString()}).`);
    this.afterChange();
    this.maybeStartHand();
    return null;
  }

  setSittingOut(m, value) {
    if (m.seat < 0) return 'Not seated';
    this.table.seats[m.seat].sittingOut = !!value;
    if (this.table.toAct === m.seat) this.startTurnTimer();
    this.afterChange();
    this.maybeStartHand();
    return null;
  }

  updateSettings(m, s) {
    if (!this.isHost(m)) return 'Only the host can change settings';
    const next = normalizeSettings({ ...this.settings, ...s });
    // Starting stack only affects new buy-ins / rebuys. Bot settings have their own control.
    next.fillBots = this.settings.fillBots;
    next.botLevel = this.settings.botLevel;
    next.listed = this.settings.listed;
    this.settings = next;
    this.systemChat(`Blinds are now ${next.smallBlind.toLocaleString()}/${next.bigBlind.toLocaleString()} (from next hand).`);
    this.broadcastRoom();
    return null;
  }

  // ---------- chat / media / signaling ----------
  systemChat(text) { this.pushChat({ system: true, text }); }

  pushChat(msg) {
    msg.ts = Date.now();
    this.chat.push(msg);
    if (this.chat.length > 200) this.chat.shift();
    this.io.to(this.code).emit('chat', msg);
  }

  userChat(m, text) {
    text = String(text || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 240);
    if (!text) return;
    const now = Date.now();
    if (m.lastChat && now - m.lastChat < 400) return;
    m.lastChat = now;
    this.pushChat({ pid: m.pid, name: m.name, text });
  }

  setMedia(m, media) {
    m.media = { cam: !!media?.cam, mic: !!media?.mic };
    this.broadcastRoom();
  }

  relaySignal(m, to, data) {
    const target = this.memberByPid(to);
    if (!target || !target.socketId) return;
    this.io.to(target.socketId).emit('rtc', { from: m.pid, data });
  }

  toSocket(m, ev, payload) {
    if (m.socketId) this.io.to(m.socketId).emit(ev, payload);
  }

  // ---------- broadcasting ----------
  roomInfo() {
    const host = this.members.get(this.hostKey);
    return {
      code: this.code,
      hostPid: host ? host.pid : null,
      running: this.running,
      lobby: this.inLobby,
      lobbyLeft: this.lobbyUntil ? Math.max(0, this.lobbyUntil - Date.now()) : 0,
      settings: this.settings,
      members: [...this.members.values()].map((m) => ({
        pid: m.pid, name: m.name, seat: m.seat, connected: m.connected, media: m.media, color: m.color,
        bot: m.bot ? m.bot.level : null,
        botAuto: m.bot ? !!m.bot.auto : false,
        ready: !!m.ready,
      })),
    };
  }

  broadcastRoom() { this.io.to(this.code).emit('room', this.roomInfo()); }

  sendState(m) {
    if (!m.socketId) return;
    const t = this.table;
    const p = m.seat >= 0 ? t.seats[m.seat] : null;
    this.io.to(m.socketId).emit('state', {
      table: t.publicState(),
      deadline: this.deadline,
      turnTotal: this.turnTotal || 0,
      serverNow: Date.now(),
      you: {
        pid: m.pid,
        seat: m.seat,
        isHost: this.isHost(m),
        // Player-shuffled hands: the host doesn't know your cards; your own game opened them.
        hole: p && p.inHand && p.hole.every((c) => typeof c === 'string') ? p.hole.slice() : [],
        legal: p ? t.legalActions(m.seat) : null,
        sittingOut: p ? p.sittingOut : false,
        bank: m.bank,
      },
    });
  }

  sendStateAll() { for (const m of this.members.values()) this.sendState(m); }

  destroy() {
    Object.values(this.timers).forEach(clearTimeout);
    for (const m of this.members.values()) clearTimeout(m.removeTimer);
    rooms.delete(this.code);
  }
}

// Sweep abandoned rooms.
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    if (r.emptySince && now - r.emptySince > EMPTY_ROOM_TTL_MS) r.destroy();
  }
}, 60 * 1000).unref();
