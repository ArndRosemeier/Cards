import { test } from "node:test";
import assert from "node:assert/strict";
import { Rng, type Card } from "@cards/engine";
import { Holdem, defaultConfig } from "../src/rules.ts";
import { createHoldemBot } from "../src/bot.ts";
import { bestScore, bestScoreSlow } from "../src/eval.ts";
import { Coach, handKey, handPercent, positions, openPercent, describeMade, drawsOf, HAND_ORDER } from "../src/coach.ts";
import { makeDeck } from "@cards/engine";

const H = (s: string) => s.split(" ") as Card[];

test("fast 5-7 card evaluator agrees with the exhaustive one", () => {
  const rng = new Rng(99), deck = makeDeck();
  for (let i = 0; i < 20000; i++) { const d = rng.shuffle(deck).slice(0, 5 + (i % 3)); assert.equal(bestScore(d), bestScoreSlow(d), d.join(" ")); }
});

test("ranking covers all 169 classes and orders hands sensibly", () => {
  assert.equal(new Set(HAND_ORDER).size, 169);
  assert.equal(handKey(H("SA HK")), "AKo"); assert.equal(handKey(H("S9 S7")), "97s"); assert.equal(handKey(H("S7 H7")), "77");
  assert.ok(handPercent(H("SA HA")) < handPercent(H("SK HK")));
  assert.ok(handPercent(H("SA SK")) < handPercent(H("SA HK")));
  assert.ok(handPercent(H("S7 H2")) > 90);
});

test("positions: ten seats get ten names, blinds first", () => {
  const p = positions(Array(10).fill(false), 9);
  assert.deepEqual(p.order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(p.name[0], "SB"); assert.equal(p.name[1], "BB"); assert.equal(p.name[2], "UTG"); assert.equal(p.name[9], "BTN"); assert.equal(p.name[8], "CO");
  assert.ok(openPercent(p.behind[2]!) < openPercent(p.behind[9]!));
  const hu = positions([false, false, true], 0); assert.equal(hu.name[0], "BTN/SB"); assert.equal(hu.name[1], "BB");
});

test("made hands and draws", () => {
  assert.equal(describeMade(H("SA HK"), H("DA C7 S2")), "topPair");
  assert.equal(describeMade(H("SQ HQ"), H("DJ C7 S2")), "overpair");
  assert.equal(describeMade(H("S7 H7"), H("D7 C9 S2")), "set");
  assert.equal(describeMade(H("S2 H3"), H("D9 C9 S4")), "boardPair");
  const d = drawsOf(H("SA S5"), H("S9 S2 HK")); assert.ok(d.flush); assert.equal(d.outs >= 9, true);
  const o = drawsOf(H("S8 H9"), H("DT CJ S2")); assert.equal(o.straight, "oesd");
});

test("ten players: a full hand plays out, and the coach analyses and grades every decision of seat 0", () => {
  for (const seats of [10, 2, 6]) {
    const rng = new Rng(seats * 17), bots = Array.from({ length: seats }, () => createHoldemBot());
    let { state, events } = Holdem.setup(defaultConfig, seats, rng);
    const coach = new Coach(); let decisions = 0, hero = 0;
    const feed = (evs: typeof events) => coach.observe({ events: evs, view: Holdem.view(state, 0) });
    feed(events);
    for (let step = 0; step < 4000 && state.phase !== "over"; step++) {
      const seat = Holdem.activeSeats(state)[0]!, v = Holdem.view(state, seat), legal = Holdem.legalMoves(state, seat);
      assert.ok(legal.length > 0);
      const mv = bots[seat]!.choose(v, legal, rng);
      if (seat === 0 && state.phase !== "between") {
        const a = coach.analyse(v, legal, { samples: 300 });
        assert.ok(a.options.length >= 2 && Number.isFinite(a.equity) && a.equity >= 0 && a.equity <= 1);
        assert.ok(a.options.some((o) => o.move.t === a.best.move.t));
        const g = coach.grade(a, mv); assert.ok(Number.isFinite(g.lossBB) && g.lossBB >= 0);
        decisions++; hero += g.grade === "best" || g.grade === "good" ? 1 : 0;
      }
      const r = Holdem.apply(state, seat, mv, rng); state = r.state; feed(r.events);
    }
    assert.ok(decisions > 5, `seats ${seats}: ${decisions} decisions`);
    assert.ok(coach.readOf(1) !== null);
    void hero;
  }
});

test("coach likes a premium hand in late position and folds trash early", () => {
  const rng = new Rng(3); let { state, events } = Holdem.setup(defaultConfig, 10, rng);
  const coach = new Coach(); coach.observe({ events, view: Holdem.view(state, 0) });
  // find the seat to act first (UTG) and give it hands by editing the state: aces vs. seven-deuce
  const seat = state.turn; state.hole[seat] = H("SA HA");
  let v = Holdem.view(state, seat), a = coach.analyse(v, Holdem.legalMoves(state, seat), { samples: 200 });
  assert.equal(a.chart, true); assert.equal(a.best.label, "raise"); assert.equal(a.pos, "UTG");
  state.hole[seat] = H("S7 H2");
  v = Holdem.view(state, seat); a = coach.analyse(v, Holdem.legalMoves(state, seat), { samples: 200 });
  assert.equal(a.best.label, "fold");
  assert.equal(coach.grade(a, { t: "fold" }).grade, "best");
  assert.ok(["mistake", "blunder", "inaccuracy"].includes(coach.grade(a, { t: "call" }).grade));
});
