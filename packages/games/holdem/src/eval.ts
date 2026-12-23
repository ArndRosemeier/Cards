import { RANKS, rankOf, suitOf, type Card } from "@cards/engine";

export const HAND_NAMES = ["highCard", "pair", "twoPair", "trips", "straight", "flush", "fullHouse", "quads", "straightFlush"] as const;
const rv = (c: Card) => RANKS.indexOf(rankOf(c)) + 2; // 2..14

/** Score of exactly 5 cards: higher is better. category * 15^5 + tie-break ranks. */
export function score5(cards: Card[]): number {
  const vals = cards.map(rv).sort((a, b) => b - a);
  const flush = cards.every((c) => suitOf(c) === suitOf(cards[0]!));
  const uniq = [...new Set(vals)];
  let high = 0;
  if (uniq.length === 5) { if (vals[0]! - vals[4]! === 4) high = vals[0]!; else if (vals[0] === 14 && vals[1] === 5) high = 5; }
  const straight = high > 0;
  const counts = new Map<number, number>(); for (const v of vals) counts.set(v, (counts.get(v) ?? 0) + 1);
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const kick = (arr: number[]) => arr.reduce((a, v) => a * 15 + v, 0);
  const pack = (cat: number, ranks: number[]) => cat * 15 ** 5 + kick(ranks.concat([0, 0, 0, 0, 0]).slice(0, 5));
  if (straight && flush) return pack(8, [high]);
  if (groups[0]![1] === 4) return pack(7, [groups[0]![0], groups[1]![0]]);
  if (groups[0]![1] === 3 && groups[1]![1] === 2) return pack(6, [groups[0]![0], groups[1]![0]]);
  if (flush) return pack(5, vals);
  if (straight) return pack(4, [high]);
  if (groups[0]![1] === 3) return pack(3, [groups[0]![0], groups[1]![0], groups[2]![0]]);
  if (groups[0]![1] === 2 && groups[1]![1] === 2) return pack(2, [groups[0]![0], groups[1]![0], groups[2]![0]]);
  if (groups[0]![1] === 2) return pack(1, [groups[0]![0], groups[1]![0], groups[2]![0], groups[3]![0]]);
  return pack(0, vals);
}
/** Reference implementation (every 5-card subset); the fast path below must give identical scores. */
export function bestScoreSlow(cards: Card[]): number {
  if (cards.length === 5) return score5(cards);
  let best = -1; const n = cards.length;
  const pick: Card[] = [];
  const rec = (start: number) => {
    if (pick.length === 5) { const s = score5(pick); if (s > best) best = s; return; }
    for (let i = start; i < n; i++) { pick.push(cards[i]!); rec(i + 1); pick.pop(); }
  };
  rec(0);
  return best;
}
const pack5 = (cat: number, r: number[]) => cat * 759375 + ((((r[0] ?? 0) * 15 + (r[1] ?? 0)) * 15 + (r[2] ?? 0)) * 15 + (r[3] ?? 0)) * 15 + (r[4] ?? 0);
const SUIT_IX: Record<string, number> = { C: 0, S: 1, H: 2, D: 3 };
/** highest straight (top card, 5 = wheel) in a rank bitmask (bit r = rank r, 2..14), or 0 */
function straightHigh(mask: number): number {
  const m = mask | ((mask >> 14) & 1 ? 2 : 0);   // an ace also counts as rank 1 (bit 1)
  for (let hi = 14; hi >= 5; hi--) { const run = 0b11111 << (hi - 4); if ((m & run) === run) return hi; }
  return 0;
}
/** Best 5-card score from 5..7 cards (counting, no subset enumeration). */
export function bestScore(cards: Card[]): number {
  const n = cards.length;
  if (n === 5) return score5(cards);
  if (n < 5) return bestScoreSlow(cards);
  const cnt = new Array<number>(15).fill(0), suitMask = [0, 0, 0, 0], suitN = [0, 0, 0, 0];
  let all = 0;
  for (let i = 0; i < n; i++) {
    const c = cards[i]!, v = rv(c), s = SUIT_IX[c[0]!]!;
    cnt[v]!++; suitMask[s]! |= 1 << v; suitN[s]!++; all |= 1 << v;
  }
  // flush / straight flush
  let fm = 0;
  for (let s = 0; s < 4; s++) if (suitN[s]! >= 5) fm = suitMask[s]!;
  if (fm) { const sf = straightHigh(fm); if (sf) return pack5(8, [sf]); }
  let quad = 0, trip = 0, trip2 = 0, pair = 0, pair2 = 0, pair3 = 0;
  for (let v = 14; v >= 2; v--) {
    const k = cnt[v]!;
    if (k === 4) quad = v;
    else if (k === 3) { if (!trip) trip = v; else if (!trip2) trip2 = v; }
    else if (k === 2) { if (!pair) pair = v; else if (!pair2) pair2 = v; else if (!pair3) pair3 = v; }
  }
  const top = (skip: (v: number) => boolean, want: number): number[] => {
    const out: number[] = [];
    for (let v = 14; v >= 2 && out.length < want; v--) if (cnt[v]! > 0 && !skip(v)) out.push(v);
    return out;
  };
  if (quad) return pack5(7, [quad, top((v) => v === quad, 1)[0]!]);
  if (trip && (trip2 || pair)) return pack5(6, [trip, Math.max(trip2, pair)]);
  if (fm) { const r: number[] = []; for (let v = 14; v >= 2 && r.length < 5; v--) if (fm & (1 << v)) r.push(v); return pack5(5, r); }
  const st = straightHigh(all);
  if (st) return pack5(4, [st]);
  if (trip) return pack5(3, [trip, ...top((v) => v === trip, 2)]);
  if (pair && pair2) return pack5(2, [pair, pair2, top((v) => v === pair || v === pair2, 1)[0]!]);
  if (pair) return pack5(1, [pair, ...top((v) => v === pair, 3)]);
  return pack5(0, top(() => false, 5));
}
export const categoryOf = (score: number) => Math.floor(score / 15 ** 5);
