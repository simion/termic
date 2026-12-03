// Termic logo: the "t_" mark and the "termic_" wordmark (brand v5.3, 2026-12).
//
// The t is the wordmark's own lowercase t (Monaspace Xenon, wght 560,
// outlined, so no font is loaded); the underscore is a cell-wide cursor in
// the accent colour. Same geometry as src-tauri/icons/*.svg.
//
//   <TermicMark />         square mark (welcome dialog, app bar)
//   <TermicWordmark />     "termic" set in the UI mono font (inline)
//   <TermicTypedWordmark /> outlined "termic_" for the dashboard hero,
//                          letters typed in once, cursor blinking
//
// Glyphs use currentColor; the cursor uses var(--color-accent).

import { cn } from "@/lib/utils";

/** t + underscore in the 120-unit icon grid (see src-tauri/icons/tray.svg). */
const T_PATH = "M 27.05 79.24 C 27.05 82.41 27.55 85.07 28.54 87.22 C 29.54 89.37 31.26 91.04 33.71 92.22 C 36.15 93.41 39.49 94.0 43.72 94.0 C 46.47 94.0 49.22 93.74 51.98 93.22 C 54.73 92.7 57.42 91.99 60.04 91.07 L 63.13 75.82 L 57.5 74.42 L 56.24 77.56 C 55.38 79.72 54.44 81.46 53.45 82.78 C 52.46 84.1 51.3 85.09 49.99 85.73 C 48.68 86.38 47.16 86.71 45.43 86.72 C 42.77 86.74 40.89 86.0 39.78 84.51 C 38.68 83.03 38.13 80.87 38.13 78.02 L 38.13 53.41 L 59.7 53.41 L 61.34 45.51 L 38.22 45.51 L 38.22 30.0 L 33.94 30.0 L 27.27 45.26 L 14.0 48.38 L 14.0 53.41 L 27.05 53.41 Z";
const CURSOR_PATH = "M 70 80 L 102 80 L 104 82 L 104 92 L 102 94 L 70 94 L 68 92 L 68 82 Z";

/** Square mark: t in the foreground colour, underscore in the accent. */
export function TermicMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 text-[var(--color-fg)]", className)} aria-hidden>
      <svg width={size} height={size} viewBox="12 12 96 96">
        <path d={T_PATH} fill="currentColor" />
        <path d={CURSOR_PATH} fill="var(--color-accent)" />
      </svg>
    </span>
  );
}

/** Wordmark — "termic" text. Use inline next to the mark. */
export function TermicWordmark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <span
      className={cn("inline-flex items-center font-mono font-semibold text-[var(--color-fg)]", className)}
      style={{ fontSize: size, lineHeight: 1, letterSpacing: "-0.02em" }}
      aria-hidden
    >
      <span>termic</span>
    </span>
  );
}

/** Hero combo — mark + wordmark + tagline. For the empty state. */
export function TermicHero({ className }: { className?: string }) {
  return (
    <div className={cn("flex flex-col items-center gap-4", className)}>
      <div className="flex items-center gap-4">
        <TermicMark size={56} />
        <TermicWordmark size={36} />
      </div>
      <div className="text-[12.5px] text-[var(--color-fg-faint)] uppercase tracking-[0.25em]">
        Home for your CLI coding agents
      </div>
    </div>
  );
}

// ── Typed wordmark ──────────────────────────────────────────────────────────
// "termic" outlined from Monaspace Xenon 560 at 100 units/em: one 62-unit
// cell per letter, baseline at y=0. The cursor takes the seventh cell.
const LETTERS: Array<{ ch: string; d: string }> = [
  { ch: "t", d: "M17.51 -14.57V-42.11H3.59V-47.48L17.74 -50.80L24.85 -67.08H29.42V-50.54H54.07L52.32 -42.11H29.32V-15.87Q29.32 -11.32 31.08 -8.94Q32.85 -6.57 37.11 -6.59Q39.88 -6.61 41.97 -7.64Q44.07 -8.68 45.66 -10.79Q47.25 -12.91 48.64 -16.36L49.98 -19.71L55.98 -18.22L52.69 -1.95Q48.50 -0.49 44.09 0.34Q39.68 1.17 35.28 1.17Q28.52 1.17 24.61 -0.72Q20.69 -2.62 19.10 -6.06Q17.51 -9.50 17.51 -14.57Z" },
  { ch: "e", d: "M4.76 -25.66Q4.76 -34.43 8.38 -40.91Q11.99 -47.39 18.46 -50.85Q24.93 -54.32 33.25 -54.32Q40.37 -54.32 45.46 -51.61Q50.55 -48.90 53.25 -43.40Q55.96 -37.90 55.96 -29.66V-25.85H17.26Q17.48 -20.72 19.10 -16.69Q20.98 -12.04 24.84 -9.36Q28.70 -6.68 34.45 -6.68Q38.95 -6.68 42.00 -8.22Q45.05 -9.76 46.80 -13.27L48.27 -15.90L55.07 -14.36L51.78 -2.65Q47.47 -0.76 42.92 0.22Q38.38 1.20 33.44 1.20Q24.26 1.20 17.83 -1.93Q11.39 -5.07 8.08 -11.10Q4.76 -17.13 4.76 -25.66ZM17.58 -32.47H44.14Q44.06 -36.58 42.80 -39.52Q41.45 -42.67 38.73 -44.36Q36.00 -46.05 31.99 -46.05Q27.54 -46.05 24.22 -44.02Q20.91 -41.99 19.07 -37.81Q18.03 -35.46 17.58 -32.47Z" },
  { ch: "r", d: "M6.33 -6.01 15.87 -9.79V-41.01L6.33 -42.68V-49.38L24.65 -53.93L26.25 -53.30V-44.82Q29.34 -48.51 32.93 -51.01Q37.73 -54.35 43.94 -54.35Q46.36 -54.35 48.48 -53.83Q50.61 -53.32 52.42 -52.44L55.71 -35.15L50.95 -34.00L49.11 -37.18Q47.70 -39.68 45.90 -41.03Q44.11 -42.38 42.35 -42.85Q40.60 -43.31 38.51 -43.31Q35.20 -43.31 32.40 -42.47Q29.71 -41.66 27.71 -40.58V-10.08L42.13 -6.01V0.00H6.33Z" },
  { ch: "m", d: "M22.70 -45.54Q20.80 -45.54 18.58 -44.68V-8.10L22.25 -6.01V0.00H4.12V-6.01L8.30 -8.24V-42.74L2.24 -44.93V-49.80L15.63 -53.93L17.20 -53.31V-49.06Q17.43 -49.28 17.66 -49.49Q19.97 -51.62 22.71 -52.98Q25.46 -54.35 28.38 -54.35Q31.19 -54.35 33.08 -53.00Q34.97 -51.65 35.94 -49.01Q35.95 -48.99 35.96 -48.96Q36.25 -49.24 36.54 -49.51Q38.87 -51.62 41.70 -52.98Q44.54 -54.35 47.61 -54.35Q51.63 -54.35 53.69 -51.65Q55.76 -48.95 55.76 -43.22V-8.17L59.76 -6.01V0.00H45.48V-39.74Q45.48 -42.12 45.09 -43.37Q44.69 -44.62 43.86 -45.08Q43.02 -45.54 41.55 -45.54Q39.43 -45.54 36.97 -44.50Q36.90 -44.47 36.84 -44.45Q36.91 -43.50 36.91 -42.47V-8.13L40.69 -6.01V0.00H26.63V-39.74Q26.63 -42.12 26.24 -43.37Q25.84 -44.62 25.01 -45.08Q24.17 -45.54 22.70 -45.54Z" },
  { ch: "i", d: "M7.48 -6.01 26.26 -10.30V-40.74L7.51 -43.01V-49.02L36.50 -53.93L38.07 -53.33V-10.30L56.85 -6.01V0.00H7.48ZM22.66 -70.88Q22.66 -74.38 24.95 -76.43Q27.23 -78.48 30.96 -78.48Q34.69 -78.48 36.97 -76.43Q39.26 -74.38 39.26 -70.88Q39.26 -67.35 36.97 -65.27Q34.69 -63.19 30.96 -63.19Q28.51 -63.19 26.64 -64.13Q24.76 -65.06 23.71 -66.82Q22.66 -68.57 22.66 -70.88Z" },
  { ch: "c", d: "M5.23 -26.59Q5.23 -35.43 8.95 -41.67Q12.67 -47.92 19.37 -51.13Q26.07 -54.35 34.94 -54.35Q39.68 -54.35 44.13 -53.42Q48.59 -52.49 52.78 -50.65L55.21 -36.31L48.20 -34.77L47.61 -36.40Q45.70 -41.59 42.15 -44.10Q38.59 -46.62 33.52 -46.62Q29.14 -46.62 25.60 -44.62Q22.07 -42.63 19.93 -38.13Q17.79 -33.64 17.79 -26.59Q17.79 -19.51 19.93 -15.03Q22.07 -10.55 25.60 -8.54Q29.14 -6.53 33.52 -6.53Q38.56 -6.53 42.12 -9.07Q45.67 -11.62 47.61 -16.75L48.29 -18.59L55.30 -17.08L52.78 -2.50Q48.24 -0.68 43.51 0.26Q38.79 1.20 33.99 1.20Q25.12 1.20 18.68 -2.00Q12.23 -5.21 8.73 -11.45Q5.23 -17.70 5.23 -26.59Z" },
];
const CELL = 62;

const typedStyle = `
  @keyframes termic-type-in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes termic-cursor-blink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }
  .termic-letter-in { opacity: 0; animation: termic-type-in 1ms linear forwards; }
  .termic-cursor-blink { animation: termic-cursor-blink 1.1s step-end infinite; }
  @media (prefers-reduced-motion: reduce) {
    .termic-letter-in { opacity: 1; animation: none; }
    .termic-cursor-blink { animation: none; }
  }
`;

/** Outlined "termic_" wordmark. On first mount (animate) the letters appear
 *  one per keystroke, left to right; the cursor blinks afterwards. */
export function TermicTypedWordmark({
  height = 56,
  className,
  animate = true,
  /** Delay between two typed letters in ms. */
  keystrokeMs = 70,
}: {
  height?: number;
  className?: string;
  animate?: boolean;
  keystrokeMs?: number;
}) {
  const vbW = CELL * (LETTERS.length + 1);
  const vbH = 82;
  const typedMs = LETTERS.length * keystrokeMs;
  return (
    <span className={cn("inline-block leading-none text-[var(--color-fg)]", className)} aria-label="termic" role="img">
      <style>{typedStyle}</style>
      <svg height={height} width={(height * vbW) / vbH} viewBox={`0 -80 ${vbW} ${vbH}`} aria-hidden>
        {LETTERS.map(({ ch, d }, i) => (
          <path
            key={ch + i}
            d={d}
            transform={`translate(${i * CELL} 0)`}
            fill="currentColor"
            className={animate ? "termic-letter-in" : undefined}
            style={animate ? { animationDelay: `${i * keystrokeMs}ms` } : undefined}
          />
        ))}
        <rect
          x={LETTERS.length * CELL + CELL * 0.06}
          y={-9}
          width={CELL * 0.88}
          height={9}
          fill="var(--color-accent)"
          className="termic-cursor-blink"
          style={animate ? { animationDelay: `${typedMs}ms` } : undefined}
        />
      </svg>
    </span>
  );
}
