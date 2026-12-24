import { Coach, classStart, openPercent, positions, type Analysis, type Grade, type GradeName, type Move, type Note, type Option, type Street, type View, type Ev } from "@cards/holdem";
import type { Update } from "@cards/net";
import { tt, cardText, esc } from "./trainerText.ts";

export type TrainerMode = "off" | "coach" | "quiz";
interface Entry { t: number; hand: number; st: Street; pos: string; hk: string; g: GradeName; loss: number; did: string; lab: string; best: string; tags: string[]; sess: number }
const KEY = "cards.trainer.v1";
interface Store { mode: TrainerMode; log: Entry[] }
function load(): Store { try { const s = JSON.parse(localStorage.getItem(KEY) ?? "null"); if (s && Array.isArray(s.log)) return { mode: s.mode ?? "off", log: s.log }; } catch { /* storage unavailable or damaged */ } return { mode: "off", log: [] }; }
let store = load();
const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ mode: store.mode, log: store.log.slice(-600) })); } catch { /* storage unavailable */ } };
export const getTrainerMode = (): TrainerMode => store.mode;
export function setTrainerMode(m: TrainerMode) { store.mode = m; save(); window.dispatchEvent(new CustomEvent("cards:trainer")); }
const SESSION = Date.now();

const GRADE_ICON: Record<GradeName, string> = { best: "★", good: "✓", inaccuracy: "?!", mistake: "✗", blunder: "✗✗" };
const bb1 = (x: number) => (Math.round(x * 10) / 10).toString();
const neg = (x: number) => (x < 0.05 ? "0" : "−" + bb1(x));
const sign = (x: number) => (x >= 0 ? "+" : "−") + bb1(Math.abs(x));

export function describeOption(o: Option, a: Analysis): string {
  switch (o.label) {
    case "fold": return tt("fold");
    case "check": return tt("check");
    case "call": return `${tt("call")} ${a.toCall}`;
    default: {
      const verb = a.toCall > 0 || a.street === "preflop" ? tt("raiseTo") : tt("betTo");
      const pct = o.size !== undefined && a.street !== "preflop" ? ` (${Math.round(o.size * 100)}${tt("pctPot")})` : a.street === "preflop" ? ` (${bb1((o.to ?? 0) / a.bb)} BB)` : "";
      return `${verb} ${o.to}${pct}`;
    }
  }
}

function noteText(n: Note, names: string[], you: number): string {
  const v = { ...(n.v ?? {}) } as Record<string, string | number>;
  switch (n.k) {
    case "made": return tt("m_" + v.kind);
    case "draw": { const d: string[] = []; if (v.flush) d.push(tt("dFlush")); if (v.str === "oesd") d.push(tt("dOesd")); else if (v.str === "gutshot") d.push(tt("dGut")); if (v.over) d.push(tt("dOver")); return tt("draw", { ...v, d: d.join(" + ") }); }
    case "texture": return [tt(v.wet === "wet" ? "texWet" : v.wet === "medium" ? "texMed" : "texDry"), v.paired ? tt("texPaired") : ""].filter(Boolean).join(" ");
    case "oppRange": return tt("oppRange", { ...v, name: Number(v.seat) === you ? tt("you") : names[Number(v.seat)] ?? "" });
    case "bluff": return tt(Number(v.seen) < 0 ? "bluff0" : "bluff", v);
    default: return tt(n.k, v);
  }
}
const noteOrder = ["chartOpen", "limpers", "borderline", "sbComplete", "facing", "oppRange", "made", "draw", "texture", "odds", "eq", "mdf", "bluffOdds", "multiway", "headsUp", "foldedAround", "ip", "oop", "sprLow", "sprHigh", "short", "behind"];

/** The coach panel next to the table: facts, equity bar, EV of every action, advice; feedback after the move; hand review; session tally. */
export class TrainerUI {
  private coach = new Coach();
  private col = document.createElement("div"); private el = document.createElement("div"); private fb = document.createElement("div");
  private analysis: Analysis | null = null; private key = ""; private pending = 0; private reveal = false; private open: boolean;
  private handLog: Grade[] = []; private lastHand = -1; private view: View | null = null; private names: string[] = []; private you = 0;
  private sessionGrades: Grade[] = [];
  private readonly on = () => { this.render(); this.onMode?.(); };
  onMode: (() => void) | null = null;
  constructor(private ui: HTMLElement, private portrait: boolean) {
    this.open = !portrait;
    this.el.className = "coach"; this.fb.className = "coachfb"; this.fb.hidden = true;
    this.col.className = "coachcol"; this.col.append(this.el, this.fb); ui.append(this.col);
    window.addEventListener("cards:trainer", this.on);
    this.render();
    active = this;
  }
  destroy() { window.removeEventListener("cards:trainer", this.on); window.clearTimeout(this.pending); this.col.remove(); if (active === this) active = null; }
  get mode() { return getTrainerMode(); }
  readOf(seat: number) { return this.coach.readOf(seat); }
  context() { return { analysis: this.analysis, view: this.view, you: this.you }; }

  observe(u: Update<View, Move, Ev>) {
    this.coach.observe(u); this.view = u.view; this.you = u.view.you as number; this.names = u.seats.map((s) => s.name);
    if (u.view.handNo !== this.lastHand) { this.lastHand = u.view.handNo; this.handLog = []; this.fb.hidden = true; }
  }
  /** It is the player's turn: compute the analysis (after a short pause so that the table can draw first). */
  turn(view: View, legal: Move[]) {
    if (this.mode === "off") return;
    const key = `${view.handNo}|${view.community.length}|${view.bets.join(",")}|${view.stacks[view.you as number]}`;
    if (key === this.key && this.analysis) return;
    this.key = key; this.analysis = null; this.reveal = false; this.render();
    window.clearTimeout(this.pending);
    this.pending = window.setTimeout(() => {
      try { this.analysis = this.coach.analyse(view, legal); } catch (e) { console.error("trainer", e); this.analysis = null; }
      this.render();
    }, 60);
  }
  /** The player is no longer on the move. */
  idle() { window.clearTimeout(this.pending); if (this.analysis && this.key) { /* keep showing the last facts */ } this.key = this.analysis ? this.key : ""; this.renderHeader(); }
  /** The player made `move`: grade it against the analysis of that moment. */
  moved(move: Move) {
    const a = this.analysis; if (this.mode === "off" || !a) return;
    const g = this.coach.grade(a, move); this.handLog.push(g); this.sessionGrades.push(g);
    store.log.push({ t: Date.now(), hand: this.lastHand, st: a.street, pos: a.pos, hk: a.hand, g: g.grade, loss: g.lossBB, did: describeOption(g.chosen, a), lab: g.chosen.label, best: describeOption(g.best, a), tags: g.notes.map((n) => n.k), sess: SESSION });
    save(); this.key = ""; this.analysis = null; this.showFeedback(g); this.render();
  }
  handEnd() { this.renderHeader(); }

  private tally() {
    const g = this.sessionGrades, n = g.length; if (!n) return "";
    const good = g.filter((x) => x.grade === "best" || x.grade === "good").length, loss = g.reduce((s, x) => s + x.lossBB, 0);
    return `${tt("session")}: ${n} ${tt("decisions")} · ${Math.round((100 * good) / n)}% ${tt("accuracy")} · −${bb1(loss)} BB`;
  }
  private showFeedback(g: Grade) {
    const a = g.analysis, bad = g.grade === "inaccuracy" || g.grade === "mistake" || g.grade === "blunder";
    const reasons = [...g.notes, ...a.notes.filter((n) => bad && (n.k === "odds" || n.k === "made" || n.k === "chartOpen" || n.k === "draw"))].slice(0, 3);
    this.fb.className = `coachfb g-${g.grade}`;
    this.fb.innerHTML = `<div class="fbhead"><span class="fbicon">${GRADE_ICON[g.grade]}</span><b>${tt(g.grade)}</b>${g.lossBB > 0 ? `<span class="fbloss">${tt("lost", { x: bb1(g.lossBB) })}</span>` : ""}<button class="fbx" aria-label="${tt("close")}">×</button></div>
      <div class="fbline">${tt("youPlayed")}<b>${esc(describeOption(g.chosen, a))}</b>${bad || this.mode === "quiz" ? ` · ${tt("betterWas")}<b>${esc(describeOption(g.best, a))}</b>` : ""}</div>
      ${reasons.length ? `<ul>${reasons.map((n) => `<li>${esc(noteText(n, this.names, this.you))}</li>`).join("")}</ul>` : ""}
      ${this.mode === "quiz" ? this.optionTable(a, g.best) : ""}`;
    this.fb.hidden = false;
    (this.fb.querySelector(".fbx") as HTMLButtonElement).onclick = () => { this.fb.hidden = true; };
    window.clearTimeout(this.fbTimer); if (this.mode === "coach" && !bad) this.fbTimer = window.setTimeout(() => { this.fb.hidden = true; }, 6500);
  }
  private fbTimer = 0;

  private optionTable(a: Analysis, best: Option): string {
    const rows = a.options.filter((o) => o.label !== "raise" || o === best || a.options.filter((x) => x.label === "raise").length <= 4 || this.priceWorthShowing(o, a));
    return `<table class="evt"><caption>${a.chart ? tt("chartVerdict") : tt("evTable")}</caption>${rows.map((o) => {
      const ev = o.evBB === null || a.chart ? "—" : sign(o.evBB);
      return `<tr class="${o === best ? "best" : ""}"><td>${o === best ? "★ " : ""}${esc(describeOption(o, a))}</td><td class="n ${o.evBB !== null && o.evBB < 0 ? "neg" : "pos"}">${ev}</td></tr>`;
    }).join("")}</table>`;
  }
  private priceWorthShowing(o: Option, a: Analysis) { const rs = a.options.filter((x) => x.label === "raise"); return o === rs[0] || o === rs[rs.length - 1] || (o.size !== undefined && [0.5, 0.75, 1].some((f) => Math.abs((o.size ?? 0) - f) < 0.12)); }

  private renderHeader() { const h = this.el.querySelector(".chead .sess"); if (h) h.textContent = this.tally(); }
  private render() {
    const mode = this.mode; this.col.hidden = mode === "off"; if (mode === "off") { this.fb.hidden = true; return; }
    const a = this.analysis, quiz = mode === "quiz", hide = quiz && !this.reveal;
    const head = `<div class="chead"><b>🎓 ${tt("title")} · ${tt(quiz ? "modeQuizS" : "modeCoachS")}</b>${a ? `<span class="cpos">${a.pos}</span>` : ""}<span class="sess">${esc(this.tally())}</span><button class="cmin" aria-label="toggle">${this.open ? "▾" : "▸"}</button></div>`;
    let body = "";
    if (!a) body = `<div class="cwait">${this.key ? tt("thinking") : tt("waiting")}</div>${this.reviewHtml()}`;
    else {
      const need = a.need, eq = Math.round(a.equity * 100);
      const cards = a.hole.map(cardText).join(" ");
      const facts = `<div class="cfacts"><span>${tt("hand")} <b>${cards}</b> <small>${a.hand} · ${tt("top")} ${bb1(a.handPct)}%</small></span><span>${tt("pot")} <b>${a.pot}</b></span><span>${tt("stack")} <b>${bb1(a.stack / a.bb)} BB</b></span><span>${tt("spr")} <b>${a.spr > 50 ? "∞" : bb1(a.spr)}</b></span><span>${tt("opps")} <b>${a.opponents.length + a.yetToAct}</b></span></div>`;
      const bar = a.chart ? "" : `<div class="ceq"><div class="cbar"><i style="width:${eq}%"></i>${need !== null ? `<em style="left:${Math.round(need * 100)}%"></em>` : ""}</div><div class="cbl"><span>${tt("equity")} <b>${hide ? "?" : eq + "%"}</b></span>${need !== null ? `<span>${tt("need")} <b>${Math.round(need * 100)}%</b></span>` : ""}</div></div>`;
      if (hide) body = `${facts}<div class="cquiz">${tt("quizHide")}</div><button class="btn small cshow">${tt("showAdvice")}</button>`;
      else {
        const notes = a.notes.slice().sort((x, y) => noteOrder.indexOf(x.k) - noteOrder.indexOf(y.k));
        body = `${facts}${bar}<div class="crec">${tt("rec")}: <b>${esc(describeOption(a.best, a))}</b>${a.close ? `<small>${tt("closeCall")}</small>` : ""}</div>
          ${this.optionTable(a, a.best)}<ul class="cnotes">${notes.map((n) => `<li>${esc(noteText(n, this.names, this.you))}</li>`).join("")}</ul>
          <div class="cbtns"><button class="btn small cchart">${tt("chart")}</button></div>`;
      }
    }
    const hint = this.compact(a, hide);
    this.el.className = "coach" + (this.open ? "" : " min") + (this.portrait ? " portrait" : "");
    this.el.innerHTML = head + (this.open ? `<div class="cbody">${body}</div>` : hint);
    (this.el.querySelector(".cmin") as HTMLButtonElement).onclick = () => { this.open = !this.open; this.render(); };
    (this.el.querySelector(".cshow") as HTMLButtonElement | null)?.addEventListener("click", () => { this.reveal = true; this.render(); });
    (this.el.querySelector(".cchart") as HTMLButtonElement | null)?.addEventListener("click", () => showRangeChart(this.ui));
  }
  private compact(a: Analysis | null, hide: boolean): string {
    if (!a) return "";
    return `<div class="cmini">${hide ? tt("quizHide").slice(0, 40) + "…" : `<b>${esc(describeOption(a.best, a))}</b> · ${tt("equity")} ${Math.round(a.equity * 100)}%${a.need !== null ? ` / ${tt("need")} ${Math.round(a.need * 100)}%` : ""}`}</div>`;
  }
  private reviewHtml(): string {
    if (!this.handLog.length) return "";
    return `<div class="crev"><b>${tt("review")}</b>${this.handLog.map((g) => `<div class="g-${g.grade}"><span class="fbicon">${GRADE_ICON[g.grade]}</span> ${tt(g.analysis.street)} · ${esc(describeOption(g.chosen, g.analysis))}${g.grade === "best" || g.grade === "good" ? "" : ` → ${esc(describeOption(g.best, g.analysis))}`}</div>`).join("")}</div>`;
  }
}
let active: TrainerUI | null = null;
/** width (px) the landscape table gives up on the left while the coach panel is shown */
export const trainerGutter = (portrait: boolean, screenW: number): number => (!portrait && getTrainerMode() !== "off" && screenW >= 900 ? 320 : 0);
export const activeTrainer = () => active;

// ---------------------------------------------------------------- opening chart
const RK = ["A", "K", "Q", "J", "T", "9", "8", "7", "6", "5", "4", "3", "2"];
export function showRangeChart(host: HTMLElement) {
  const ctx = active?.context(), a = ctx?.analysis ?? null, v = ctx?.view ?? null;
  const n = v ? v.out.filter((o) => !o).length : 9, hu = n === 2;
  const dealer = v ? v.dealer : 0, out = v ? v.out : Array(Math.max(n, 3)).fill(false);
  const p = positions(out, dealer);
  const seatsByOrder = p.order.map((s) => ({ name: p.name[s]!, pct: openPercent(p.behind[s]!, hu) }));
  const mine = a ? a.pos : null;
  let selName = mine && seatsByOrder.some((s) => s.name === mine) ? mine : seatsByOrder[seatsByOrder.length - 1]!.name;
  const o = document.createElement("div"); o.className = "rules-overlay";
  const draw = () => {
    const sel = seatsByOrder.find((s) => s.name === selName)!, hk = a ? a.hand : "";
    let cells = "";
    for (let i = 0; i < 13; i++) for (let j = 0; j < 13; j++) {
      const key = i === j ? RK[i]! + RK[j]! : i < j ? RK[i]! + RK[j]! + "s" : RK[j]! + RK[i]! + "o", st = classStart(key);
      const cls = st < sel.pct - 0.01 ? (st > sel.pct - 3 ? "edge" : "in") : st < sel.pct + 3 ? "edge" : "";
      cells += `<div class="${cls}${key === hk ? " me" : ""}" title="${key}">${key}</div>`;
    }
    o.innerHTML = `<div class="rules chartbox"><h2>${tt("chartTitle")}</h2>
      <div class="seg" id="cp">${seatsByOrder.map((s) => `<button class="${s.name === selName ? "sel" : ""}" data-p="${s.name}">${s.name}</button>`).join("")}</div>
      <div class="sub">${esc(selName)}: ${tt("chartPct", { p: sel.pct })}</div>
      <div class="rgrid">${cells}</div><p class="chelp">${tt("chartHelp")}</p>
      <div class="btns"><button class="btn primary" id="x">${tt("close")}</button></div></div>`;
    o.querySelectorAll<HTMLButtonElement>("#cp button").forEach((b) => (b.onclick = () => { selName = b.dataset.p as typeof selName; draw(); }));
    (o.querySelector("#x") as HTMLButtonElement).onclick = () => o.remove();
  };
  draw(); host.append(o);
}

// ---------------------------------------------------------------- report
export function showTrainerReport(host: HTMLElement) {
  const log = store.log, o = document.createElement("div"); o.className = "rules-overlay";
  const n = log.length, good = log.filter((e) => e.g === "best" || e.g === "good").length, loss = log.reduce((s, e) => s + e.loss, 0);
  const group = (key: (e: Entry) => string) => { const m = new Map<string, { n: number; good: number; loss: number }>(); for (const e of log) { const k = key(e), r = m.get(k) ?? { n: 0, good: 0, loss: 0 }; r.n++; if (e.g === "best" || e.g === "good") r.good++; r.loss += e.loss; m.set(k, r); } return m; };
  const rowsOf = (m: Map<string, { n: number; good: number; loss: number }>, label: (k: string) => string, order?: string[]) =>
    [...m.entries()].sort((a, b) => (order ? order.indexOf(a[0]) - order.indexOf(b[0]) : b[1].n - a[1].n)).map(([k, r]) => `<tr><td>${esc(label(k))}</td><td>${r.n}</td><td>${Math.round((100 * r.good) / r.n)}%</td><td>${neg(r.loss)}</td></tr>`).join("");
  const byHandPre = new Map<string, { vpip: boolean; pfr: boolean }>();
  for (const e of log.filter((x) => x.st === "preflop")) { const k = `${e.sess}:${e.hand}`, r = byHandPre.get(k) ?? { vpip: false, pfr: false }; if (e.lab === "call" || e.lab === "raise") r.vpip = true; if (e.lab === "raise") r.pfr = true; byHandPre.set(k, r); }
  const hands = byHandPre.size, vpip = [...byHandPre.values()].filter((r) => r.vpip).length, pfr = [...byHandPre.values()].filter((r) => r.pfr).length;
  const tags = new Map<string, number>(); for (const e of log) for (const t of new Set(e.tags)) if (t.startsWith("too") || t.endsWith("EV") || t === "missedBet" || t.startsWith("limp") || t === "sizeOff") tags.set(t, (tags.get(t) ?? 0) + 1);
  const leaks = [...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  const worst = log.filter((e) => e.loss > 0).sort((a, b) => b.loss - a.loss).slice(0, 5);
  const posOrder = ["UTG", "UTG+1", "UTG+2", "MP", "LJ", "HJ", "CO", "BTN", "BTN/SB", "SB", "BB"];
  o.innerHTML = `<div class="rules reportbox"><h2>🎓 ${tt("title")} · ${tt("report")}</h2>${!n ? `<div class="sub">${tt("rEmpty")}</div>` : `
    <div class="rstats"><div><b>${n}</b><span>${tt("rDecisions")}</span></div><div><b>${Math.round((100 * good) / n)}%</b><span>${tt("rAccuracy")}</span></div><div><b>${neg(loss)}</b><span>${tt("rLoss")} (BB)</span></div><div><b>${bb1(loss / n)}</b><span>BB ${tt("rAvg")}</span></div>
    ${hands >= 5 ? `<div><b>${Math.round((100 * vpip) / hands)}%</b><span>${tt("rVpip")}</span></div><div><b>${Math.round((100 * pfr) / hands)}%</b><span>${tt("rPfr")}</span></div>` : ""}</div>
    ${hands >= 5 ? `<p class="chelp">${tt("rHint")}</p>` : ""}
    <h3>${tt("rStreet")}</h3><table class="stats"><tr><th></th><th>#</th><th>✓</th><th>BB</th></tr>${rowsOf(group((e) => e.st), (k) => tt(k), ["preflop", "flop", "turn", "river"])}</table>
    <h3>${tt("rPos")}</h3><table class="stats"><tr><th></th><th>#</th><th>✓</th><th>BB</th></tr>${rowsOf(group((e) => e.pos), (k) => k, posOrder)}</table>
    ${leaks.length ? `<h3>${tt("rLeaks")}</h3><ul>${leaks.map(([k, c]) => `<li>${esc(tt("L_" + k))} <small>(${c}×)</small></li>`).join("")}</ul>` : ""}
    ${worst.length ? `<h3>${tt("rWorst")}</h3><table class="stats">${worst.map((e) => `<tr><td>${esc(e.hk)} · ${e.pos} · ${tt(e.st)}</td><td>${esc(e.did)} → ${esc(e.best)}</td><td>−${bb1(e.loss)}</td></tr>`).join("")}</table>` : ""}`}
    <div class="btns">${n ? `<button class="btn" id="rs">${tt("reset")}</button>` : ""}<button class="btn primary" id="x">${tt("close")}</button></div></div>`;
  (o.querySelector("#x") as HTMLButtonElement).onclick = () => o.remove();
  (o.querySelector("#rs") as HTMLButtonElement | null)?.addEventListener("click", () => { store.log = []; save(); o.remove(); showTrainerReport(host); });
  host.append(o);
}

/** Popup from the 🎓 HUD button: mode, chart, report. */
export function showTrainerMenu(host: HTMLElement) {
  host.querySelector(".trainermenu")?.remove();
  const m = document.createElement("div"); m.className = "trainermenu rules-overlay";
  const draw = () => {
    const mode = getTrainerMode();
    m.innerHTML = `<div class="rules"><h2>🎓 ${tt("menuTitle")}</h2><div class="seg" id="tm">${(["off", "coach", "quiz"] as const).map((k) => `<button class="${k === mode ? "sel" : ""}" data-m="${k}">${k === "off" ? tt("off") : tt(k === "coach" ? "modeCoachS" : "modeQuizS")}</button>`).join("")}</div>
      <p class="chelp">${mode === "quiz" ? tt("modeQuiz") : mode === "coach" ? tt("modeCoach") : ""}</p><p class="chelp">${tt("menuHelp")}</p>
      <div class="btns" style="gap:8px;flex-wrap:wrap"><button class="btn" id="tc">${tt("chart")}</button><button class="btn" id="tr">${tt("report")}</button><button class="btn primary" id="x">${tt("close")}</button></div></div>`;
    m.querySelectorAll<HTMLButtonElement>("#tm button").forEach((b) => (b.onclick = () => { setTrainerMode(b.dataset.m as TrainerMode); draw(); }));
    (m.querySelector("#tc") as HTMLButtonElement).onclick = () => showRangeChart(host);
    (m.querySelector("#tr") as HTMLButtonElement).onclick = () => showTrainerReport(host);
    (m.querySelector("#x") as HTMLButtonElement).onclick = () => m.remove();
  };
  draw(); host.append(m);
}
