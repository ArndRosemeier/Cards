import { makeDeck, RANKS, rankOf, suitOf, Rng, type Card } from "@cards/engine";
import { bestScore, categoryOf, HAND_NAMES } from "./eval.ts";
import type { Ev, Move, View } from "./rules.ts";

/**
 * The poker trainer's brain. It is a coach, not a bot: it never plays for anyone, it explains the position the
 * player is in (range, equity, pot odds, outs, position, stack depth), prices each legal action in expected value, and
 * grades the move the player actually made.
 *
 * The numbers come from three ideas that professional players work with:
 *  - preflop: hands are ranked, and every position has a range of how many of them it opens (tighter in front, wider on the button)
 *  - opponent ranges: every opponent is a *range* (a top-x% slice of all hands) that narrows with the actions they take,
 *    and that is tuned from how often they have actually played hands against the player
 *  - expected value: EV(call) = equity x final pot - price; EV(bet) = fold equity x pot + (1 - fold equity) x (equity when called x pot - bet),
 *    where opponents defend at the minimum defence frequency pot / (pot + bet)
 */

/** All 169 starting-hand classes, strongest first (ranked by simulated equity against two random hands). */
const ORDER = "AA KK QQ JJ TT 99 AKs 88 AQs AJs AKo AQo ATs KQs 77 KJs AJo KTs A9s ATo KQo KTo A8s QJs KJo 66 K9s A7s JTs A5s QTs A6s K8s QJo Q9s A9o A4s 55 K7s A8o A3s QTo J9s JTo K9o Q8s A2s A7o T9s K6s A5o K5s A6o J8s Q7s K8o K7o A4o Q9o T8s K4s 44 K3s J9o Q5s A3o T7s T9o A2o K2s 98s J7s Q8o K6o Q6s J8o 87s Q4s 97s Q7o K5o T8o Q3s J5s K4o T6s 33 96s 86s J6s J7o Q2s 76s K3o 98o J4s Q6o T5s Q5o J3s 22 K2o Q4o 65s T7o 97o 75s T3s 87o J2s 95s 85s J6o Q3o 74s T4s T6o 54s J5o T2s 64s 76o 94s 96o Q2o 84s 53s 86o 93s J3o 92s 65o 63s J4o 43s 83s T4o 82s T5o J2o 75o 85o 52s 95o 73s 54o 62s T3o 64o 42s 72s 94o T2o 53o 84o 74o 32s 93o 43o 63o 83o 92o 73o 82o 52o 62o 72o 42o 32o".split(" ");
const combosOfKey = (k: string) => (k.length === 2 ? 6 : k[2] === "s" ? 4 : 12);
/** where a hand class starts in the ranking, in percent of all 1326 starting hands (AA = 0, the very worst hand is near 100) */
const START = new Map<string, number>();
{ let c = 0; for (const k of ORDER) { START.set(k, (c / 1326) * 100); c += combosOfKey(k); } }

const rv = (c: Card) => RANKS.indexOf(rankOf(c)) + 2;
const RCH = (v: number) => RANKS[v - 2]!;
/** "AKs", "77", "T9o": the class of two hole cards */
export function handKey(hole: Card[]): string {
  const [a, b] = [...hole].sort((x, y) => rv(y) - rv(x)) as [Card, Card];
  if (rankOf(a) === rankOf(b)) return rankOf(a) + rankOf(b);
  return rankOf(a) + rankOf(b) + (suitOf(a) === suitOf(b) ? "s" : "o");
}
/** how deep in the ranking a hand is: 0 = the best, 100 = the worst, in percent of hands */
export const handPercent = (hole: Card[]): number => START.get(handKey(hole)) ?? 100;
/** the ranking (best first) and, for the range chart, where each class starts */
export const HAND_ORDER: readonly string[] = ORDER;
export const classStart = (key: string): number => START.get(key) ?? 100;

const ALL = makeDeck();
const COMBOS: { a: Card; b: Card; start: number }[] = [];
for (let i = 0; i < ALL.length; i++) for (let j = i + 1; j < ALL.length; j++) COMBOS.push({ a: ALL[i]!, b: ALL[j]!, start: START.get(handKey([ALL[i]!, ALL[j]!]))! });
const rangeCache = new Map<number, { a: Card; b: Card }[]>();
function rangeCombos(pct: number) {
  const key = Math.max(1, Math.min(100, Math.round(pct)));
  let r = rangeCache.get(key);
  if (!r) { r = COMBOS.filter((c) => c.start < key); rangeCache.set(key, r); }
  return r;
}

export type Pos = "SB" | "BB" | "UTG" | "UTG+1" | "UTG+2" | "MP" | "LJ" | "HJ" | "CO" | "BTN" | "BTN/SB";
/** Seats in order of acting preflop starting at the small blind, and for each seat its name and how many players act behind it. */
export function positions(out: boolean[], dealer: number): { order: number[]; name: Pos[]; behind: number[] } {
  const n = out.length, live: number[] = [];
  for (let k = 1; k <= n; k++) { const i = (dealer + k) % n; if (!out[i]) live.push(i); }
  const m = live.length, name: Pos[] = Array(n).fill("BB"), behind: number[] = Array(n).fill(0);
  if (m === 2) { name[dealer] = "BTN/SB"; behind[dealer] = 1; const bb = live.find((i) => i !== dealer)!; name[bb] = "BB"; behind[bb] = 0; return { order: [dealer, bb], name, behind }; }
  const late: Pos[] = ["BTN", "CO", "HJ", "LJ", "MP", "UTG+2", "UTG+1", "UTG"];
  const rest = live.slice(2);                                    // everybody after the blinds, in order
  name[live[0]!] = "SB"; behind[live[0]!] = 1; name[live[1]!] = "BB"; behind[live[1]!] = 0;
  rest.forEach((s, ix) => { const fromEnd = rest.length - 1 - ix; name[s] = ix === 0 && rest.length > 1 ? "UTG" : late[Math.min(fromEnd, late.length - 1)]!; behind[s] = fromEnd + 2; });
  return { order: live, name, behind };
}

/** Share of all hands a solid player opens by raising, by the number of players still to act behind. */
const OPEN_BY_BEHIND: Record<number, number> = { 1: 40, 2: 45, 3: 28, 4: 22, 5: 18, 6: 15, 7: 13, 8: 11, 9: 9 };
export const openPercent = (behind: number, headsUp = false): number => (headsUp ? 75 : OPEN_BY_BEHIND[Math.max(1, Math.min(9, behind))]!);

// ---------------------------------------------------------------- equity against ranges
export interface Opp { seat: number; pct: number; narrow: number; /** checked on this street: a weaker range that folds more */ checked?: boolean; /** observed share of bets this player folded to (null until it has faced enough of them) */ foldRate?: number | null }
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));

/** Equity of `hole` on `board` against opponents holding hands from top-`pct` ranges; `narrow` (< 1) keeps only the best part of the range on this board. */
export function rangeEquity(hole: Card[], board: Card[], opps: Opp[], rng: Rng, samples: number, tighten = 1): number {
  if (!opps.length) return 1;
  let win = 0;
  const need = 5 - board.length;
  for (let s = 0; s < samples; s++) {
    const used = new Set<Card>([...hole, ...board]);
    const picks: Card[][] = [];
    for (const o of opps) {
      const pool = rangeCombos(o.pct), k = board.length ? clamp(Math.ceil(1 / Math.max(0.08, o.narrow * tighten)), 1, 12) : 1;
      let best: Card[] | null = null, bestSc = -1;
      for (let j = 0; j < k; j++) {
        let c: { a: Card; b: Card } | null = null;
        for (let tries = 0; tries < 25; tries++) { const x = pool[rng.int(pool.length)]!; if (!used.has(x.a) && !used.has(x.b)) { c = x; break; } }
        if (!c) continue;
        const sc = board.length ? bestScore([c.a, c.b, ...board]) : 0;
        if (!best || sc > bestSc) { best = [c.a, c.b]; bestSc = sc; }
      }
      if (!best) { const rest = ALL.filter((x) => !used.has(x)); best = [rest[rng.int(rest.length)]!, rest[rng.int(rest.length)]!]; if (best[0] === best[1]) best[1] = rest[(rest.indexOf(best[0]!) + 1) % rest.length]!; }
      used.add(best[0]!); used.add(best[1]!); picks.push(best);
    }
    const rest = ALL.filter((x) => !used.has(x)), b = board.slice();
    for (let i = 0; i < need; i++) { const j = i + rng.int(rest.length - i); [rest[i], rest[j]] = [rest[j]!, rest[i]!]; b.push(rest[i]!); }
    const mine = bestScore([...hole, ...b]);
    let beaten = false, ties = 0;
    for (const p of picks) { const sc = bestScore([...p, ...b]); if (sc > mine) { beaten = true; break; } if (sc === mine) ties++; }
    if (!beaten) win += ties ? 1 / (ties + 1) : 1;
  }
  return win / samples;
}

// ---------------------------------------------------------------- hand description
export type MadeKind = "highCard" | "boardPair" | "bottomPair" | "middlePair" | "topPair" | "overpair" | "underpair" | "twoPair" | "set" | "trips" | "straight" | "flush" | "fullHouse" | "quads" | "straightFlush" | "preflop";
export function describeMade(hole: Card[], board: Card[]): MadeKind {
  if (board.length < 3) return "preflop";
  const all = [...hole, ...board], sc = bestScore(all), cat = categoryOf(sc), names = HAND_NAMES[cat]!;
  if (names === "pair") {
    const counts = new Map<number, number>(); for (const c of all) counts.set(rv(c), (counts.get(rv(c)) ?? 0) + 1);
    const p = [...counts.entries()].find(([, k]) => k === 2)![0], hv = hole.map(rv), bv = board.map(rv), bmax = Math.max(...bv);
    if (!hv.includes(p)) return "boardPair";
    if (hv[0] === hv[1]) return p > bmax ? "overpair" : "underpair";
    if (p === bmax) return "topPair";
    const distinct = [...new Set(bv)].sort((a, b) => b - a);
    return p === distinct[1] ? "middlePair" : "bottomPair";
  }
  if (names === "highCard") return "highCard";
  if (names === "twoPair") { const boardOnly = categoryOf(bestScore(board)) >= 2; return boardOnly ? "boardPair" : "twoPair"; }
  if (names === "trips") return hole[0] && hole[1] && rankOf(hole[0]) === rankOf(hole[1]) ? "set" : "trips";
  return names as MadeKind;
}
export interface Draws { flush: boolean; straight: "oesd" | "gutshot" | null; overcards: boolean; outs: number }
/** Outs: unseen cards that improve the hand using at least one hole card. */
export function drawsOf(hole: Card[], board: Card[]): Draws {
  const none: Draws = { flush: false, straight: null, overcards: false, outs: 0 };
  if (board.length < 3 || board.length > 4) return none;
  const known = new Set<Card>([...hole, ...board]), cur = bestScore([...hole, ...board]), cat = categoryOf(cur);
  let outs = 0, flush = false; const straightRanks = new Set<number>();
  for (const c of ALL) {
    if (known.has(c)) continue;
    const ns = bestScore([...hole, ...board, c]), nc = categoryOf(ns);
    if (nc <= cat || nc <= categoryOf(bestScore([...board, c]))) continue;
    // a card that only pairs the board for a weak two pair is not a real out
    if (cat === 1 && nc === 2 && describeMade(hole, board) === "boardPair") continue;
    outs++;
    if (nc === 5 && cat < 5) flush = true;
    if (nc === 4 && cat < 4) straightRanks.add(rv(c));
  }
  const bmax = Math.max(...board.map(rv)), overcards = cat === 0 && hole.every((c) => rv(c) > bmax);
  return { flush, straight: straightRanks.size >= 2 ? "oesd" : straightRanks.size === 1 ? "gutshot" : null, overcards, outs: overcards && outs === 0 ? 6 : outs };
}
export function textureOf(board: Card[]): { wet: "dry" | "medium" | "wet"; paired: boolean; flushy: boolean; connected: boolean } {
  if (board.length < 3) return { wet: "dry", paired: false, flushy: false, connected: false };
  const sc: Record<string, number> = {}; for (const c of board) sc[suitOf(c)] = (sc[suitOf(c)] ?? 0) + 1;
  const mx = Math.max(...Object.values(sc)), vs = [...new Set(board.map(rv))].sort((a, b) => a - b);
  const paired = vs.length < board.length, flushy = mx >= 3 || (mx === 2 && board.length === 3);
  const span = vs[vs.length - 1]! - vs[0]!, connected = vs.length >= 3 && span <= vs.length + 1;
  const score = (mx >= 3 ? 2 : mx === 2 ? 1 : 0) + (connected ? 2 : span <= vs.length + 2 ? 1 : 0) - (paired ? 1 : 0);
  return { wet: score >= 3 ? "wet" : score >= 1 ? "medium" : "dry", paired, flushy: mx >= 3, connected };
}

// ---------------------------------------------------------------- analysis
export type Street = "preflop" | "flop" | "turn" | "river";
export interface Note { k: string; v?: Record<string, string | number> }
export interface Option { move: Move; label: "fold" | "check" | "call" | "raise"; to?: number; /** extra chips as a fraction of the pot after calling */ size?: number; ev: number | null; evBB: number | null }
export interface Analysis {
  seat: number; hand: string; hole: Card[]; board: Card[]; street: Street;
  pos: Pos; behind: number; opponents: Opp[]; yetToAct: number; limpers: number; unopened: boolean; raisesBefore: number;
  pot: number; toCall: number; bb: number; stack: number; spr: number; effBB: number;
  /** equity against the estimated ranges, and against random hands */
  equity: number; equityRandom: number; need: number | null; mdf: number | null;
  handPct: number; openPct: number | null;
  made: MadeKind; draws: Draws; texture: ReturnType<typeof textureOf>; inPosition: boolean;
  options: Option[]; best: Option; margin: number; close: boolean;
  /** the verdict came from the opening chart instead of the EV model */
  chart: boolean;
  notes: Note[];
}
export type GradeName = "best" | "good" | "inaccuracy" | "mistake" | "blunder";
export interface Grade { grade: GradeName; lossBB: number; chosen: Option; best: Option; notes: Note[]; analysis: Analysis }

interface Stat { hands: number; vpip: number; pfr: number; bets: number; calls: number; faced: number; folded: number }
const sameMove = (a: Move, b: Move) => a.t === b.t && (a.t !== "raise" || (b as { to: number }).to === a.to);

export class Coach {
  private stats = new Map<number, Stat>();
  private ranges = new Map<number, { pct: number; narrow: number; acted: boolean; checked?: boolean }>();
  private streetBet = false; private pot = 0; private pre = true; private raises = 0; private limps = 0;
  private dealer = 0; private out: boolean[] = []; private you = 0; private vp = new Set<number>(); private pf = new Set<number>();
  private seed = 1;

  private stat(seat: number): Stat { let s = this.stats.get(seat); if (!s) { s = { hands: 0, vpip: 0, pfr: 0, bets: 0, calls: 0, faced: 0, folded: 0 }; this.stats.set(seat, s); } return s; }
  /** Observed habits of a seat (null until it has played a few hands). Percent values. */
  readOf(seat: number): { hands: number; vpip: number; pfr: number; af: number | null } | null {
    const s = this.stats.get(seat); if (!s || s.hands < 1) return null;
    return { hands: s.hands, vpip: Math.round((100 * s.vpip) / s.hands), pfr: Math.round((100 * s.pfr) / s.hands), af: s.calls ? Math.round((10 * s.bets) / s.calls) / 10 : s.bets ? 99 : null };
  }
  /** how often this player folded when facing a bet after the flop (null with fewer than 5 such spots) */
  private foldRate(seat: number): number | null { const s = this.stats.get(seat); return s && s.faced >= 5 ? s.folded / s.faced : null; }
  reset() { this.stats.clear(); this.ranges.clear(); }

  /** Feed every update the table delivers (events are what the player could see). */
  observe(u: { events: Ev[]; view: View }) {
    const v = u.view; this.you = typeof v.you === "number" ? v.you : 0; this.out = v.out.slice(); this.dealer = v.dealer;
    for (const ev of u.events) {
      if (ev.t === "newHand") {
        this.pot = 0; this.streetBet = false; this.pre = true; this.raises = 0; this.limps = 0; this.vp = new Set(); this.pf = new Set(); this.dealer = ev.dealer; this.seed = (ev.hand * 7919 + 13) >>> 0;
        this.ranges.clear(); for (let i = 0; i < v.out.length; i++) this.ranges.set(i, { pct: 100, narrow: 1, acted: false });
      } else if (ev.t === "dealHole") this.stat(ev.seat).hands++;
      else if (ev.t === "blind") this.pot += ev.amount;
      else if (ev.t === "community") { this.pre = false; this.streetBet = false; for (const r of this.ranges.values()) r.checked = false; }
      else if (ev.t === "act") this.onAct(ev);
    }
  }
  private onAct(ev: Extract<Ev, { t: "act" }>) {
    const st = this.stat(ev.seat), r = this.ranges.get(ev.seat) ?? { pct: 100, narrow: 1, acted: false }; this.ranges.set(ev.seat, r);
    const potBefore = Math.max(1, this.pot); this.pot += ev.amount; r.acted = true;
    const { name, behind } = positions(this.out, this.dealer), hu = this.out.filter((o) => !o).length === 2;
    if (this.pre) {
      if (ev.action === "call") {
        if (!this.vp.has(ev.seat)) { this.vp.add(ev.seat); st.vpip++; }
        if (this.raises === 0) { this.limps++; r.pct = Math.min(r.pct, 55); } else r.pct = Math.min(r.pct, this.raises >= 2 ? 9 : 22);
      } else if (ev.action === "raise" || ev.action === "allin") {
        if (!this.vp.has(ev.seat)) { this.vp.add(ev.seat); st.vpip++; }
        if (ev.action === "raise" || ev.to > 0) { this.raises++; if (!this.pf.has(ev.seat)) { this.pf.add(ev.seat); st.pfr++; } }
        const base = this.raises === 1 ? openPercent(behind[ev.seat] ?? 3, hu) : this.raises === 2 ? 8 : this.raises === 3 ? 3.5 : 2;
        const obs = st.hands >= 15 && this.raises === 1 ? clamp((100 * st.pfr) / st.hands, 6, 60) : base;
        r.pct = Math.min(r.pct, this.raises === 1 ? Math.round(0.5 * base + 0.5 * obs) : base);
        void name;
      }
    } else {
      if (ev.seat !== this.you && this.streetBet) { st.faced++; if (ev.action === "fold") st.folded++; }
      if (ev.action === "raise" || ev.action === "allin") this.streetBet = true;
    }
    if (!this.pre && ev.seat !== this.you) {
      if (ev.action === "check") r.checked = true;
      else if (ev.action === "raise" || ev.action === "allin") {
        st.bets++; const f = ev.amount / potBefore;
        r.narrow *= ev.action === "allin" ? 0.4 : f < 0.4 ? 0.72 : f < 0.8 ? 0.56 : f < 1.3 ? 0.44 : 0.32;
      } else if (ev.action === "call") { st.calls++; r.narrow *= 0.68; }
    }
    r.narrow = Math.max(0.1, r.narrow);
  }

  analyse(view: View, legal: Move[], opts: { samples?: number } = {}): Analysis {
    const me = view.you as number, hole = view.hand.slice(), board = view.community.slice(), n = view.stacks.length;
    const street: Street = board.length === 0 ? "preflop" : board.length === 3 ? "flop" : board.length === 4 ? "turn" : "river";
    const { name, behind } = positions(view.out, view.dealer), pos = name[me]!;
    const liveCount = view.out.filter((o) => !o).length, headsUp = liveCount === 2;
    const bb = view.bb, pot = view.pot, toCall = Math.min(view.toCall, view.stacks[me]!), stack = view.stacks[me]!;
    const maxBet = Math.max(0, ...view.bets), unopened = street === "preflop" && maxBet <= bb;
    const inHand = view.inHand.map((x, i) => x && !view.out[i] && i !== me);
    const opponents: Opp[] = []; let yetToAct = 0;
    for (let i = 0; i < n; i++) {
      if (!inHand[i]) continue;
      const r = this.ranges.get(i) ?? { pct: 100, narrow: 1, acted: false };
      const acted = street === "preflop" ? r.acted : true;   // post-flop everybody left counts
      if (acted) opponents.push({ seat: i, pct: r.pct, narrow: street === "preflop" ? 1 : r.narrow, checked: street !== "preflop" && !!r.checked, foldRate: this.foldRate(i) });
      else yetToAct++;
    }
    // postflop opponents who have not bet or called this hand keep their preflop range; all-in-for-less cases are ignored
    const effOpp = Math.max(0, ...inHand.map((x, i) => (x ? view.stacks[i]! + view.bets[i]! : 0)));
    const effBB = Math.min(stack + view.bets[me]!, effOpp || stack + view.bets[me]!) / bb;
    const rng = Rng.fromSeed(`${this.seed}:${hole.join("")}:${board.join("")}:${pot}`);
    const baseSamples = opts.samples ?? 1600, optSamples = Math.max(250, Math.round(baseSamples / 3.2));
    const equity = opponents.length ? rangeEquity(hole, board, opponents, rng, baseSamples) : 1;
    const equityRandom = inHand.some(Boolean) ? rangeEquity(hole, board, Array.from({ length: Math.max(1, Math.min(opponents.length || 1, 9)) }, (_, i) => ({ seat: i, pct: 100, narrow: 1 })), rng, Math.round(baseSamples / 2)) : 1;
    const handPct = handPercent(hole.length === 2 ? hole : ["C2", "D3"] as Card[]);
    const made = describeMade(hole, board), draws = drawsOf(hole, board), texture = textureOf(board);
    const order = positions(view.out, view.dealer).order, ixMe = order.indexOf(me);
    // post-flop the small blind acts first and the button last
    const opposAfter = opponents.filter((o) => order.indexOf(o.seat) > ixMe).length;
    const inPosition = opponents.length > 0 && opposAfter === 0;
    const ipFrac = opponents.length ? 1 - opposAfter / opponents.length : 1;
    const R = street === "river" ? 1 : 0.84 + 0.12 * ipFrac;
    const need = toCall > 0 ? toCall / (pot + toCall) : null;
    const spr = pot > 0 ? stack / pot : 99;
    const limpers = view.bets.filter((b, i) => b === bb && order.indexOf(i) > 1).length;
    const raisesBefore = street === "preflop" ? this.raises : 0;
    const openPct = street === "preflop" ? openPercent(behind[me]!, headsUp) : null;

    const options: Option[] = [];
    const chartMode = unopened && street === "preflop";
    const add = (move: Move, label: Option["label"], ev: number | null, to?: number, size?: number) => options.push({ move, label, to, size, ev, evBB: ev === null ? null : Math.round((ev / bb) * 100) / 100 });
    // when every opponent still in the hand is all-in nobody can answer a raise: raising is the same as calling, so it is not offered
    const someoneCanAct = opponents.some((o) => !view.allIn[o.seat]) || yetToAct > 0 || inHand.some((x, i) => x && !view.allIn[i] && !opponents.some((o) => o.seat === i));
    const raises = someoneCanAct ? legal.filter((m): m is Extract<Move, { t: "raise" }> => m.t === "raise") : [];
    const fold = legal.find((m) => m.t === "fold"), check = legal.find((m) => m.t === "check"), call = legal.find((m) => m.t === "call");
    const myBet = view.bets[me]!;
    const evCall = (): number => (R * equity * (pot + toCall)) - toCall;
    const evRaise = (to: number): { ev: number; size: number } => {
      const I = to - myBet, r = Math.max(1, I - toCall), P = pot;
      const mdf = clamp((P + toCall) / (P + toCall + r), 0.05, 0.95), nOpp = Math.max(1, opponents.length || 1);
      const allIn = to >= myBet + stack;
      // opponents fold less often than theory asks (a real range keeps its good hands), and players still to act can wake up behind
      // opponents fold a little less often than theory asks (a real range keeps its good hands); a player who just checked has a weaker
      // range and folds more; players still to act can wake up behind. All of it only moves the fold chance by a few points.
      let pFold = Math.pow(0.85, yetToAct);
      for (const o of opponents.length ? opponents : [{ checked: false, foldRate: null as number | null }]) {
        let f = (1 - mdf) * (o.checked ? 1.2 : 0.92);
        if (o.foldRate != null) f = 0.5 * f + 0.5 * o.foldRate;                  // what this player has actually done against bets
        pFold *= clamp(f, 0.03, 0.97);
      }
      const callers = pFold < 0.999 ? Math.max(1, (nOpp * mdf) / (1 - pFold)) : 1;
      const eqC = opponents.length ? rangeEquity(hole, board, opponents, rng, optSamples, mdf) : 1;
      const Rr = allIn || street === "river" ? 1 : Math.min(1, R + 0.05);
      return { ev: pFold * P + (1 - pFold) * (Rr * eqC * (P + I + callers * r) - I), size: r / (P + toCall) };
    };
    if (fold) add(fold, "fold", 0);
    if (check) add(check, "check", chartMode ? null : R * equity * pot);
    if (call) add(call, "call", chartMode ? null : evCall());
    for (const r of raises) {
      if (chartMode) add(r, "raise", null, r.to, (r.to - myBet - toCall) / (pot + toCall));
      else { const e = evRaise(r.to); add(r, "raise", e.ev, r.to, e.size); }
    }

    // verdict
    const notes: Note[] = [];
    let best: Option;
    let margin = 0;
    if (chartMode) {
      const inRange = handPct < openPct!;
      const isBBcheck = !!check && pos === "BB";
      const isoPct = Math.max(8, Math.round(openPct! * 0.45));
      const want: "raise" | "check" | "fold" = isBBcheck ? (limpers > 0 && handPct < isoPct ? "raise" : "check") : inRange ? "raise" : check ? "check" : "fold";
      const sizeBB = (pos === "SB" || headsUp ? 3 : 2.5) + limpers;
      const target = raises.length ? raises.reduce((b, r) => (Math.abs(r.to - sizeBB * bb) < Math.abs(b.to - sizeBB * bb) ? r : b)) : null;
      best = want === "raise" && target ? options.find((o) => o.label === "raise" && o.to === target.to)! : want === "check" || !fold ? (options.find((o) => o.label === "check") ?? options[0]!) : options.find((o) => o.label === "fold")!;
      margin = Math.abs(handPct - (isBBcheck ? isoPct : openPct!));
      notes.push({ k: "chartOpen", v: { pos, open: openPct!, top: Math.round(handPct * 10) / 10 } });
      if (limpers) notes.push({ k: "limpers", v: { n: limpers, size: sizeBB } });
      if (margin < 2.5) notes.push({ k: "borderline" });
      if (pos === "SB" && !inRange && call && handPct < openPct! + 25) notes.push({ k: "sbComplete" });
    } else {
      // overbets are priced like any bet, but the model assumes opponents keep defending against them, so they are not recommended
      // unless the stacks are shallow (then the big bet is simply all-in)
      const sane = (o: Option) => o.label !== "raise" || (o.size ?? 0) <= 1.05 || spr <= 2.2;
      const ranked = options.filter((o) => o.ev !== null && !Number.isNaN(o.ev) && sane(o)).sort((a, b) => b.ev! - a.ev!);
      best = ranked[0] ?? options[0]!;
      const passive = ranked.find((o) => o.label !== "raise");
      if (best.label === "raise" && passive && best.ev! - passive.ev! < Math.max(0.15 * bb, 0.02 * pot)) best = passive;
      const second = ranked.find((o) => o !== best);
      margin = second ? (best.ev! - second.ev!) / bb : 99;
    }
    const close = margin < (chartMode ? 2.5 : Math.max(0.3, (0.04 * pot) / bb));

    // explanations
    if (street === "preflop" && !chartMode) {
      notes.push({ k: "facing", v: { raises: Math.max(1, raisesBefore), to: Math.round((maxBet / bb) * 10) / 10 } });
      for (const o of opponents.slice(0, 3)) notes.push({ k: "oppRange", v: { seat: o.seat, pct: Math.round(o.pct) } });
    }
    if (street !== "preflop") {
      notes.push({ k: "made", v: { kind: made } });
      if (draws.outs && (draws.flush || draws.straight || draws.overcards)) notes.push({ k: "draw", v: { outs: draws.outs, eq: Math.round(Math.min(draws.outs * (street === "flop" ? 4 : 2), 100) - (street === "flop" && draws.outs > 8 ? draws.outs - 8 : 0)), flush: draws.flush ? 1 : 0, str: draws.straight ?? "", over: draws.overcards ? 1 : 0 } });
      notes.push({ k: "texture", v: { wet: texture.wet, paired: texture.paired ? 1 : 0, flushy: texture.flushy ? 1 : 0 } });
    }
    if (need !== null) notes.push({ k: "odds", v: { need: Math.round(need * 100), eq: Math.round(equity * 100) } });
    else if (!chartMode) notes.push({ k: "eq", v: { eq: Math.round(equity * 100) } });
    if (toCall === 0 && street !== "preflop" && raises.length) { const half = 0.5 / 1.5, three = 0.75 / 1.75; notes.push({ k: "bluffOdds", v: { half: Math.round(half * 100), three: Math.round(three * 100) } }); }
    if (street !== "preflop" && !chartMode && best.label === "raise" && equity < 0.3) {
      const fr = opponents.map((o) => o.foldRate).filter((x): x is number => x != null);
      notes.push({ k: "bluff", v: { need: Math.round(((best.to ?? 0) - myBet - toCall) / (pot + (best.to ?? 0) - myBet) * 100), seen: fr.length ? Math.round((100 * fr.reduce((a, b) => a + b, 0)) / fr.length) : -1 } });
    }
    if (toCall > 0 && street !== "preflop") notes.push({ k: "mdf", v: { mdf: Math.round(((pot - toCall) / pot) * 100) } });
    if (street !== "preflop" && opponents.length === 1) notes.push({ k: "headsUp" });
    if (street === "preflop" && liveCount - 1 - (inHand.filter(Boolean).length) >= 3) notes.push({ k: "foldedAround", v: { n: liveCount - 1 - inHand.filter(Boolean).length } });
    if (opponents.length > 1 && !chartMode) notes.push({ k: "multiway", v: { n: opponents.length } });
    if (!chartMode) notes.push({ k: inPosition ? "ip" : "oop" });
    if (spr < 2 && street !== "preflop") notes.push({ k: "sprLow", v: { spr: Math.round(spr * 10) / 10 } });
    else if (spr > 10 && street !== "preflop") notes.push({ k: "sprHigh", v: { spr: Math.round(spr) } });
    if (effBB <= 12 && street === "preflop") notes.push({ k: "short", v: { bb: Math.round(effBB) } });
    if (yetToAct > 0 && street === "preflop" && !chartMode) notes.push({ k: "behind", v: { n: yetToAct } });
    return { seat: me, hand: handKey(hole), hole, board, street, pos, behind: behind[me]!, opponents, yetToAct, limpers, unopened, raisesBefore, pot, toCall, bb, stack, spr, effBB, equity, equityRandom, need, mdf: toCall > 0 ? (pot - toCall) / pot : null, handPct, openPct, made, draws, texture, inPosition, options, best, margin, close, chart: chartMode, notes };
  }

  /** Grade a move the player made in the situation `a` described. */
  grade(a: Analysis, move: Move): Grade {
    const chosen = a.options.find((o) => sameMove(o.move, move))
      ?? (move.t === "raise" ? a.options.find((o) => o.label === "call") ?? a.options.find((o) => o.label === "check") : undefined)   // a raise nobody can answer is a call
      ?? a.options[0]!;
    const notes: Note[] = [];
    let loss = 0;
    if (a.chart) {
      const raise = chosen.label === "raise", limp = chosen.label === "call", pass = chosen.label === "fold" || chosen.label === "check";
      const inR = a.handPct < (a.openPct ?? 0);
      const bestRaise = a.best.label === "raise";
      const dist = bestRaise === raise ? 0 : Math.max(0, a.margin);
      if (a.best.label === chosen.label && (!raise || !chosen.to || !a.best.to || Math.abs(chosen.to - a.best.to) <= a.bb * 1.6)) loss = 0;
      else if (raise && bestRaise) { loss = 0.2; notes.push({ k: "sizeOff", v: { size: Math.round(((a.best.to ?? 0) / a.bb) * 10) / 10 } }); }
      else if (limp) { loss = inR ? 0.35 : 0.5; notes.push({ k: inR ? "limpInRange" : "limpOut" }); }
      else if (raise && !bestRaise) { loss = dist <= 2.5 ? 0 : dist <= 8 ? 0.25 : dist <= 20 ? 0.6 : 0.9; notes.push({ k: "tooLoose" }); }
      else if (pass && bestRaise) { loss = dist <= 2.5 ? 0 : dist <= 8 ? 0.2 : 0.5; notes.push({ k: "tooTight" }); }
      void inR;
    } else {
      const e = chosen.ev ?? 0, b = a.best.ev ?? 0;
      loss = Math.max(0, (b - e) / a.bb);
      if (chosen.label === "raise" && a.best.label === "raise") loss *= 0.5;      // the size of a bet matters less than whether to bet
      if (loss > 0 && chosen.label === "fold") notes.push({ k: "foldedEV" });
      if (loss > 0 && chosen.label === "call" && a.best.label === "fold") notes.push({ k: "calledEV" });
      if (loss > 0 && chosen.label === "call" && a.best.label === "raise") notes.push({ k: "tooPassive" });
      if (loss > 0 && chosen.label === "raise" && a.best.label !== "raise") notes.push({ k: "tooAggressive" });
      if (loss > 0 && chosen.label === "check" && a.best.label === "raise") notes.push({ k: "missedBet" });
      if (chosen.label === "raise" && a.best.label === "raise" && loss > 0) notes.push({ k: "sizeOff", v: { size: Math.round(((a.best.to ?? 0) / a.bb) * 10) / 10 } });
    }
    const tol = (x: number) => Math.max(x, (a.chart ? 0 : (0.04 * a.pot) / a.bb));
    const grade: GradeName = loss <= 0.001 && sameMove(a.best.move, chosen.move) ? "best" : loss <= tol(0.15) ? "good" : loss <= tol(0.5) ? "inaccuracy" : loss <= Math.max(1.6, (0.3 * a.pot) / a.bb) ? "mistake" : "blunder";
    const sizing = !a.chart && chosen.label === "raise" && a.best.label === "raise";
    return { grade: sizing && (grade === "mistake" || grade === "blunder") ? "inaccuracy" : grade, lossBB: Math.round(loss * 100) / 100, chosen, best: a.best, notes, analysis: a };
  }
}
