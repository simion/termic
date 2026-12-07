// One-time "Termic has a new look" splash: the old block-pixel T shatters and
// re-forms as the t_ mark. Shown once per machine to installs that existed
// before the redesign (gate in dialogs/Dialogs.tsx, flag `brand_v5_seen`).
// Ported from the WAAPI prototype; everything runs on element.animate, so no
// animation library and nothing left running after unmount.

import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { SPLASH_MARKUP } from "./redesignSplashMarkup";

// ── geometry (from src-tauri/icons/icon.svg and the old Blockmark) ──────────
const T_PATH = "M 27.05 79.24 C 27.05 82.41 27.55 85.07 28.54 87.22 C 29.54 89.37 31.26 91.04 33.71 92.22 C 36.15 93.41 39.49 94.0 43.72 94.0 C 46.47 94.0 49.22 93.74 51.98 93.22 C 54.73 92.7 57.42 91.99 60.04 91.07 L 63.13 75.82 L 57.5 74.42 L 56.24 77.56 C 55.38 79.72 54.44 81.46 53.45 82.78 C 52.46 84.1 51.3 85.09 49.99 85.73 C 48.68 86.38 47.16 86.71 45.43 86.72 C 42.77 86.74 40.89 86.0 39.78 84.51 C 38.68 83.03 38.13 80.87 38.13 78.02 L 38.13 53.41 L 59.7 53.41 L 61.34 45.51 L 38.22 45.51 L 38.22 30.0 L 33.94 30.0 L 27.27 45.26 L 14.0 48.38 L 14.0 53.41 L 27.05 53.41 Z";
const C_PATH = "M 70 80 L 102 80 L 104 82 L 104 92 L 102 94 L 70 94 L 68 92 L 68 82 Z";
const G = { tx: 189.76, s: 5.37067 }; // glyph grid (120 units) -> icon space (1024)
const LETTERS = [
  "M17.51 -14.57V-42.11H3.59V-47.48L17.74 -50.80L24.85 -67.08H29.42V-50.54H54.07L52.32 -42.11H29.32V-15.87Q29.32 -11.32 31.08 -8.94Q32.85 -6.57 37.11 -6.59Q39.88 -6.61 41.97 -7.64Q44.07 -8.68 45.66 -10.79Q47.25 -12.91 48.64 -16.36L49.98 -19.71L55.98 -18.22L52.69 -1.95Q48.50 -0.49 44.09 0.34Q39.68 1.17 35.28 1.17Q28.52 1.17 24.61 -0.72Q20.69 -2.62 19.10 -6.06Q17.51 -9.50 17.51 -14.57Z",
  "M4.76 -25.66Q4.76 -34.43 8.38 -40.91Q11.99 -47.39 18.46 -50.85Q24.93 -54.32 33.25 -54.32Q40.37 -54.32 45.46 -51.61Q50.55 -48.90 53.25 -43.40Q55.96 -37.90 55.96 -29.66V-25.85H17.26Q17.48 -20.72 19.10 -16.69Q20.98 -12.04 24.84 -9.36Q28.70 -6.68 34.45 -6.68Q38.95 -6.68 42.00 -8.22Q45.05 -9.76 46.80 -13.27L48.27 -15.90L55.07 -14.36L51.78 -2.65Q47.47 -0.76 42.92 0.22Q38.38 1.20 33.44 1.20Q24.26 1.20 17.83 -1.93Q11.39 -5.07 8.08 -11.10Q4.76 -17.13 4.76 -25.66ZM17.58 -32.47H44.14Q44.06 -36.58 42.80 -39.52Q41.45 -42.67 38.73 -44.36Q36.00 -46.05 31.99 -46.05Q27.54 -46.05 24.22 -44.02Q20.91 -41.99 19.07 -37.81Q18.03 -35.46 17.58 -32.47Z",
  "M6.33 -6.01 15.87 -9.79V-41.01L6.33 -42.68V-49.38L24.65 -53.93L26.25 -53.30V-44.82Q29.34 -48.51 32.93 -51.01Q37.73 -54.35 43.94 -54.35Q46.36 -54.35 48.48 -53.83Q50.61 -53.32 52.42 -52.44L55.71 -35.15L50.95 -34.00L49.11 -37.18Q47.70 -39.68 45.90 -41.03Q44.11 -42.38 42.35 -42.85Q40.60 -43.31 38.51 -43.31Q35.20 -43.31 32.40 -42.47Q29.71 -41.66 27.71 -40.58V-10.08L42.13 -6.01V0.00H6.33Z",
  "M22.70 -45.54Q20.80 -45.54 18.58 -44.68V-8.10L22.25 -6.01V0.00H4.12V-6.01L8.30 -8.24V-42.74L2.24 -44.93V-49.80L15.63 -53.93L17.20 -53.31V-49.06Q17.43 -49.28 17.66 -49.49Q19.97 -51.62 22.71 -52.98Q25.46 -54.35 28.38 -54.35Q31.19 -54.35 33.08 -53.00Q34.97 -51.65 35.94 -49.01Q35.95 -48.99 35.96 -48.96Q36.25 -49.24 36.54 -49.51Q38.87 -51.62 41.70 -52.98Q44.54 -54.35 47.61 -54.35Q51.63 -54.35 53.69 -51.65Q55.76 -48.95 55.76 -43.22V-8.17L59.76 -6.01V0.00H45.48V-39.74Q45.48 -42.12 45.09 -43.37Q44.69 -44.62 43.86 -45.08Q43.02 -45.54 41.55 -45.54Q39.43 -45.54 36.97 -44.50Q36.90 -44.47 36.84 -44.45Q36.91 -43.50 36.91 -42.47V-8.13L40.69 -6.01V0.00H26.63V-39.74Q26.63 -42.12 26.24 -43.37Q25.84 -44.62 25.01 -45.08Q24.17 -45.54 22.70 -45.54Z",
  "M7.48 -6.01 26.26 -10.30V-40.74L7.51 -43.01V-49.02L36.50 -53.93L38.07 -53.33V-10.30L56.85 -6.01V0.00H7.48ZM22.66 -70.88Q22.66 -74.38 24.95 -76.43Q27.23 -78.48 30.96 -78.48Q34.69 -78.48 36.97 -76.43Q39.26 -74.38 39.26 -70.88Q39.26 -67.35 36.97 -65.27Q34.69 -63.19 30.96 -63.19Q28.51 -63.19 26.64 -64.13Q24.76 -65.06 23.71 -66.82Q22.66 -68.57 22.66 -70.88Z",
  "M5.23 -26.59Q5.23 -35.43 8.95 -41.67Q12.67 -47.92 19.37 -51.13Q26.07 -54.35 34.94 -54.35Q39.68 -54.35 44.13 -53.42Q48.59 -52.49 52.78 -50.65L55.21 -36.31L48.20 -34.77L47.61 -36.40Q45.70 -41.59 42.15 -44.10Q38.59 -46.62 33.52 -46.62Q29.14 -46.62 25.60 -44.62Q22.07 -42.63 19.93 -38.13Q17.79 -33.64 17.79 -26.59Q17.79 -19.51 19.93 -15.03Q22.07 -10.55 25.60 -8.54Q29.14 -6.53 33.52 -6.53Q38.56 -6.53 42.12 -9.07Q45.67 -11.62 47.61 -16.75L48.29 -18.59L55.30 -17.08L52.78 -2.50Q48.24 -0.68 43.51 0.26Q38.79 1.20 33.99 1.20Q25.12 1.20 18.68 -2.00Q12.23 -5.21 8.73 -11.45Q5.23 -17.70 5.23 -26.59Z",
];
const CELL = 62;
const NS = "http://www.w3.org/2000/svg";
const T = { dim: 0, iconIn: 250, cellsIn: 420, inhale: 1120, shatter: 1350, tile: 1450, sweep: 1850,
            land: 2620, glyph: 2600, cursor: 2560, blink: 3000, lift: 3080, type: 3400, h1: 3900, sub: 4080, btn: 4300 };
const BLINK = 1100;
const BLINK_KF = [{ opacity: 1 }, { opacity: 1, offset: .5 }, { opacity: 0, offset: .5 }, { opacity: 0 }]; // hard on/off, like a terminal
const EASE_OUT = "cubic-bezier(.16,1,.3,1)", EASE_IO = "cubic-bezier(.65,0,.35,1)";

const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
function rng(seed: number) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

/** Builds the SVG pieces inside `root` and starts the animation. Returns the
 *  ms at which the last element settles. */
function play(root: HTMLElement, reduced: boolean): number {
  const $ = (id: string) => root.querySelector<HTMLElement & SVGElement>(`#rs-${id}`)!;
  const svgEl = (tag: string, attrs: Record<string, string | number>, parent: Element) => {
    const e = document.createElementNS(NS, tag) as SVGElement;
    for (const k in attrs) e.setAttribute(k, String(attrs[k]));
    parent.appendChild(e);
    return e;
  };
  const A = (el: Element, kf: Keyframe[], o: KeyframeAnimationOptions) => el.animate(kf, { fill: "forwards", easing: "linear", ...o });
  const fadeUp = (el: Element, at: number, dur = 520, dy = 10) => A(el, [{ opacity: 0, transform: `translateY(${dy}px)` }, { opacity: 1, transform: "none" }], { delay: at, duration: dur, easing: EASE_OUT });

  $("tPath").setAttribute("d", T_PATH);
  $("cPath").setAttribute("d", C_PATH);
  let scan = ""; for (let y = 126.16; y < 897; y += 10) scan += `M126.16 ${y.toFixed(2)}h771.68v2h-771.68z`;
  $("scan").setAttribute("d", scan);

  const OLD: { x: number; y: number; col: number }[] = [];
  for (let r = 0; r < 2; r++) for (let c = 0; c < 6; c++) OLD.push({ x: 259.5 + c * 85, y: 217 + r * 85, col: c });
  for (let r = 2; r < 7; r++) for (let c = 2; c < 4; c++) OLD.push({ x: 259.5 + c * 85, y: 217 + r * 85, col: c });
  const oldRects = OLD.map(o => svgEl("rect", { x: o.x, y: o.y, width: 80, height: 80, rx: 14, opacity: 0, style: "transform-box:fill-box;transform-origin:center" }, $("oldCells")));

  LETTERS.forEach((d, i) => svgEl("path", { d, transform: `translate(${i * CELL} 0)` }, $("wordSvg")));
  const wordCursor = svgEl("rect", { x: 6 * CELL + CELL * 0.06, y: -9, width: CELL * 0.88, height: 9 }, $("wordSvg"));

  if (reduced) { // prefers-reduced-motion: no movement, one crossfade
    const X = 700, D = 600;
    A($("overlay"), [{ opacity: 0 }, { opacity: 1 }], { duration: 300 });
    A($("iconWrap"), [{ opacity: 0 }, { opacity: 1 }], { duration: 300 });
    oldRects.forEach(r => A(r, [{ opacity: 1 }, { opacity: 1 }], { duration: 1 }));
    A($("oldCells"), [{ opacity: 1 }, { opacity: 0 }], { delay: X, duration: D });
    A($("oldTile"), [{ opacity: 1 }, { opacity: 0 }], { delay: X, duration: D });
    for (const id of ["newTile", "tWrap", "cursorWrap", "scan", "glowE", "halo"]) A($(id), [{ opacity: 0 }, { opacity: 1 }], { delay: X, duration: D });
    $("wordSvg").querySelectorAll("path,rect").forEach(e => A(e, [{ opacity: 0 }, { opacity: 1 }], { delay: X + 200, duration: D }));
    for (const id of ["h", "sub", "btn"]) A($(id), [{ opacity: 0 }, { opacity: 1 }], { delay: X + 300, duration: D });
    return X + 300 + D;
  }

  // particles: each old cell splits 3x3; they land on a pixel grid inside the
  // new t and cursor, which then resolves into the vector glyph
  const rand = rng(497);
  const SUB = 3, SUBGAP = 2.5, SUBSZ = (80 - SUBGAP * (SUB - 1)) / SUB;
  const sources: { x: number; y: number }[] = [];
  OLD.forEach(o => { for (let i = 0; i < SUB; i++) for (let j = 0; j < SUB; j++) sources.push({ x: o.x + j * (SUBSZ + SUBGAP), y: o.y + i * (SUBSZ + SUBGAP) }); });
  const ctx = document.createElement("canvas").getContext("2d")!;
  const tP = new Path2D(T_PATH), cP = new Path2D(C_PATH);
  const targetsFor = (step: number) => {
    const out: { x: number; y: number; cur: boolean }[] = [];
    for (let y = 330; y < 720; y += step) for (let x = 250; x < 760; x += step) {
      const u = (x - G.tx) / G.s, v = (y - G.tx) / G.s;
      if (ctx.isPointInPath(tP, u, v)) out.push({ x, y, cur: false });
      else if (ctx.isPointInPath(cP, u, v)) out.push({ x, y, cur: true });
    }
    return out;
  };
  let STEP = 12; let targets = targetsFor(STEP);
  while (targets.length > sources.length) targets = targetsFor(STEP += 0.5);
  const key = (p: { x: number; y: number }) => p.y + p.x * 0.35;
  const srcSorted = sources.slice().sort((a, b) => key(a) - key(b));
  const tgtSorted = targets.slice().sort((a, b) => key(a) - key(b));
  const clamp = (v: number) => Math.min(860, Math.max(164, v)); // keep the burst inside the tile
  const parts = srcSorted.map((s, i) => {
    const t = tgtSorted[Math.floor(i * tgtSorted.length / srcSorted.length)];
    const el = svgEl("rect", { x: s.x, y: s.y, width: SUBSZ, height: SUBSZ, rx: 4, fill: "#d97757", opacity: 0 }, $("particles"));
    const cx = s.x + SUBSZ / 2, cy = s.y + SUBSZ / 2;
    const dx = cx - 512, dy = cy - 512, len = Math.hypot(dx, dy) || 1, push = 45 + rand() * 75;
    return { el, t,
      sx: clamp(cx + dx / len * push + (rand() - .5) * 70) - cx, sy: clamp(cy + dy / len * push + (rand() - .5) * 60) - cy,
      rot: (rand() < .5 ? -1 : 1) * (40 + rand() * 120),
      tx: t.x - cx, ty: t.y - cy, ts: (STEP * 0.94) / SUBSZ,
      jitter: rand() };
  });

  // icon starts centred in the viewport, then rises into the final column
  const col = $("col").getBoundingClientRect(), ic = $("iconWrap").getBoundingClientRect();
  const lift = (col.top + col.height / 2) - (ic.top + ic.height / 2);

  A($("overlay"), [{ opacity: 0 }, { opacity: 1 }], { delay: T.dim, duration: 520, easing: "ease-out" });
  A($("iconWrap"), [{ opacity: 0, transform: `translateY(${lift}px) scale(.94)` }, { opacity: 1, transform: `translateY(${lift}px) scale(1)` }], { delay: T.iconIn, duration: 560, easing: EASE_OUT });
  A($("iconWrap"), [{ transform: `translateY(${lift}px)` }, { transform: "none" }], { delay: T.lift, duration: 720, easing: EASE_IO, composite: "replace" });
  // old cells pop in column by column (the old Blockmark draw-in, as a nod)
  oldRects.forEach((r, i) => A(r, [{ opacity: 0, transform: "scale(.4)" }, { opacity: 1, transform: "scale(1.08)", offset: .6 }, { opacity: 1, transform: "scale(1)" }],
    { delay: T.cellsIn + OLD[i].col * 45 + (i >= 12 ? 60 : 0) + Math.floor(i / 6) % 2 * 20, duration: 320, easing: "cubic-bezier(.34,1.56,.64,1)" }));
  // inhale + warm up, then the cells give way to particles
  A($("oldCells"), [{ transform: "scale(1)", fill: "#d97757" }, { transform: "scale(.965)", fill: "#E8946E", offset: .7 }, { transform: "scale(1)", fill: "#F0A27F" }], { delay: T.inhale, duration: T.shatter - T.inhale, easing: EASE_IO });
  A($("oldCells"), [{ opacity: 1 }, { opacity: 0 }], { delay: T.shatter, duration: 40 });
  parts.forEach(p => {
    const lead = p.jitter * 110, dur = 1020 + p.jitter * 120;
    const endFill = p.t.cur ? "#D98752" : "#EFE9DF";
    A(p.el, [
      { opacity: 1, fill: "#F0A27F", transform: "translate(0,0) rotate(0deg) scale(1)", easing: "cubic-bezier(.2,.75,.3,1)" },
      { opacity: 1, fill: "#E39069", transform: `translate(${p.sx}px,${p.sy}px) rotate(${p.rot}deg) scale(.7)`, offset: .34, easing: "cubic-bezier(.55,0,.15,1)" },
      { opacity: 1, fill: endFill, transform: `translate(${p.tx}px,${p.ty}px) rotate(0deg) scale(${p.ts})` },
    ], { delay: T.shatter + lead * .35, duration: dur - lead * .35 });
    // cursor pixels hand over left to right, in step with the cursor's wipe
    const out = p.t.cur ? T.cursor + 40 + (p.t.x - 555) / 193 * 300 : T.land + 80 + p.jitter * 120;
    A(p.el, [{ opacity: 1 }, { opacity: 0 }], { delay: out, duration: p.t.cur ? 120 : 300, easing: "ease-in" });
  });
  // tile: old squircle -> graphite terminal tile (824 -> 848 = scale .972 -> 1)
  A($("oldTile"), [{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(1.029)" }], { delay: T.tile, duration: 700, easing: EASE_IO });
  A($("newTile"), [{ opacity: 0, transform: "scale(.972)" }, { opacity: 1, transform: "scale(1)" }], { delay: T.tile, duration: 700, easing: EASE_IO });
  A($("scan"), [{ opacity: 0 }, { opacity: 1 }], { delay: T.sweep, duration: 500 });
  A($("sweep"), [{ opacity: 1, transform: "translateY(0px)" }, { opacity: 1, transform: "translateY(900px)" }], { delay: T.sweep, duration: 820, easing: "cubic-bezier(.4,0,.6,1)" });
  A($("glowE"), [{ opacity: 0 }, { opacity: 1 }], { delay: T.cursor + 100, duration: 700, easing: "ease-out" });
  A($("halo"), [{ opacity: 0, transform: "scale(.85)" }, { opacity: 1, transform: "scale(1)" }], { delay: T.tile + 300, duration: 1600, easing: EASE_OUT });
  // pixel t resolves into the vector t; cursor slides in from the left
  A($("tWrap"), [{ opacity: 0 }, { opacity: 1 }], { delay: T.glyph, duration: 420, easing: "ease-out" });
  A($("cursorWrap"), [{ opacity: 1, transform: "scaleX(0)" }, { opacity: 1, transform: "scaleX(1)" }], { delay: T.cursor, duration: 380, easing: "cubic-bezier(.3,0,.2,1)" });
  // brand rule: never the t without its underscore, so the icon cursor stays solid; only the wordmark blinks
  $("wordSvg").querySelectorAll("path").forEach((p, i) => A(p, [{ opacity: 0 }, { opacity: 1 }], { delay: T.type + i * 70, duration: 1 }));
  A(wordCursor, [{ opacity: 0 }, { opacity: 1 }], { delay: T.type + 6 * 70, duration: 1 });
  const wcBlink = T.blink + BLINK * Math.ceil((T.type + 6 * 70 - T.blink) / BLINK);
  A(wordCursor, BLINK_KF, { delay: wcBlink, duration: BLINK, iterations: Infinity });
  fadeUp($("h"), T.h1); fadeUp($("sub"), T.sub); fadeUp($("btn"), T.btn);
  return T.btn + 600;
}

export function RedesignSplash({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation("dialogs");
  const ref = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    const root = ref.current!;
    root.innerHTML = SPLASH_MARKUP
      .replace("{{title}}", esc(t("redesignSplash.title")))
      .replace("{{sub}}", esc(t("redesignSplash.sub")))
      .replace("{{continue}}", esc(t("redesignSplash.continue")));
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const btn = root.querySelector<HTMLButtonElement>("#rs-btn")!;
    // A one-time animation nobody saw is wasted: it waits, invisible (every
    // piece starts at opacity 0), until the window is on screen and the user
    // moves the mouse over it or presses a key.
    const LOOK = ["pointermove", "pointerdown", "wheel"] as const;
    let started = false, focusTimer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      if (started || document.visibilityState !== "visible") return;
      started = true;
      for (const ev of LOOK) window.removeEventListener(ev, start, true);
      focusTimer = setTimeout(() => btn.focus({ preventScroll: true }), play(root, reduced));
    };
    for (const ev of LOOK) window.addEventListener(ev, start, true);
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      for (const id of ["overlay", "stage", "halo"]) {
        const el = root.querySelector(`#rs-${id}`)!;
        el.animate([{ opacity: getComputedStyle(el).opacity }, { opacity: 0 }], { duration: 320, easing: "ease-in", fill: "forwards" });
      }
      setTimeout(() => done.current(), 320);
    };
    btn.addEventListener("click", close);
    // Swallow keys so nothing behind the splash reacts; Enter/Escape dismiss.
    // Before it has played, a key only starts it.
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (!started) { e.preventDefault(); start(); return; }
      if (e.key === "Escape" || e.key === "Enter") { e.preventDefault(); close(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(focusTimer);
      for (const ev of LOOK) window.removeEventListener(ev, start, true);
      window.removeEventListener("keydown", onKey, true);
      root.getAnimations({ subtree: true }).forEach(a => a.cancel());
    };
  }, [t]);

  return <div ref={ref} className="rs-root" data-testid="redesign-splash" />;
}
