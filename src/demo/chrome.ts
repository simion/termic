// Browser-only fixes so the demo behaves like the macOS window it imitates.

// 1. macOS window controls. In the app they are native, drawn by AppKit into
//    the space the title bar leaves free on the left; a browser has none, so
//    the demo paints decorative ones in the same spot.
const lights = document.createElement("div");
lights.setAttribute("aria-hidden", "true");
lights.style.cssText = "position:fixed;top:12px;left:13px;z-index:2147483000;display:flex;gap:8px;pointer-events:none";
for (const c of ["#ff5f57", "#febc2e", "#28c840"]) {
  const d = document.createElement("span");
  d.style.cssText = `width:12px;height:12px;border-radius:50%;background:${c};box-shadow:inset 0 0 0 .5px rgba(0,0,0,.25)`;
  lights.appendChild(d);
}
const mount = () => document.body.appendChild(lights);
if (document.body) mount(); else addEventListener("DOMContentLoaded", mount);

// 2. WebKit does not focus a <button> on click; Chromium and Firefox do. The
//    app is built against WebKit: non-modal popovers such as the command
//    palette (theme picker) close on focus-outside, so in Chromium they
//    opened and shut again within a frame. Keep buttons from taking focus on
//    mouse down, exactly as WKWebView does. Keyboard focus is untouched.
addEventListener("mousedown", (e) => {
  const el = e.target as Element | null;
  const btn = el?.closest?.("button, [role=button]");
  if (btn && !btn.closest("input, textarea, [contenteditable=true]")) e.preventDefault();
}, true);

// 3. Terminal renderer. The app defaults to WebGL, tuned for WKWebView. In
//    Chromium at devicePixelRatio 2 (any Retina screen) the WebGL terminal
//    drew nothing and the canvas renderer drew at twice the size, measured in
//    headless Chromium; the DOM renderer is correct at every ratio and plenty
//    fast for a demo. Only seeds the default: a choice made in Settings stays.
try {
  if (localStorage.getItem("terminalRenderer") === null) localStorage.setItem("terminalRenderer", "dom");
  // Older demos seeded a 14 px terminal; the app's own 13 px reads right at
  // the demo's full size. Drop that seed once (a 14 chosen since stays).
  if (localStorage.getItem("demoSeed") !== "2") {
    if (localStorage.getItem("terminalFontSize") === "14") localStorage.removeItem("terminalFontSize");
    localStorage.setItem("demoSeed", "2");
  }
  // The DOM renderer draws real text, so the app's 1 px letter spacing (made
  // for WebGL's thinner glyphs) reads loose here. Seeded only.
  if (localStorage.getItem("terminalLetterSpacing") === null) localStorage.setItem("terminalLetterSpacing", "0");
} catch { /* storage blocked: the app falls back to its own default */ }
// The app turns on subpixel smoothing for its UI text; the desktop terminal is
// a WebGL texture and never gets it, but the demo's DOM terminal would, and
// reads bold. Grayscale there, like the real terminal.
document.head.appendChild(Object.assign(document.createElement("style"), {
  textContent: ".xterm { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }",
}));

// 3b. Embedded, focus() and scrollIntoView() also scroll the host page to the
//     element: the app focusing its terminal as a task opens would yank a
//     visitor who has scrolled past the demo back to it. Never scroll for it.
if (window !== window.parent) {
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (this: HTMLElement, opts?: FocusOptions) {
    focus.call(this, { ...opts, preventScroll: true });
  };
  // scrollIntoView (the tab bar revealing a new tab) scrolls every ancestor,
  // the host page included. Scroll only the nearest scroller in the app.
  // shortcut: "nearest" alignment, no smooth option; enough for the demo.
  Element.prototype.scrollIntoView = function (this: Element) {
    const r = this.getBoundingClientRect();
    let p = this.parentElement;
    for (; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (/auto|scroll/.test(cs.overflowX + cs.overflowY)) break;
    }
    if (!p) return;
    const pr = p.getBoundingClientRect();
    if (r.left < pr.left) p.scrollLeft -= pr.left - r.left; else if (r.right > pr.right) p.scrollLeft += r.right - pr.right;
    if (r.top < pr.top) p.scrollTop -= pr.top - r.top; else if (r.bottom > pr.bottom) p.scrollTop += r.bottom - pr.bottom;
  };
}

// 4. Started from the keyboard on the website (`?kbd`): the app focuses its
//    terminal whenever a task opens, which in an iframe moves the page's focus
//    into the demo and strands a keyboard user inside 100+ controls. Ignore
//    programmatic focus until the visitor clicks or types in the demo itself.
if (new URLSearchParams(location.search).has("kbd")) {
  const focus = HTMLElement.prototype.focus;
  let engaged = false;
  HTMLElement.prototype.focus = function (this: HTMLElement, opts?: FocusOptions) {
    if (engaged) focus.call(this, opts);
  };
  const engage = (e: Event) => {
    if (!e.isTrusted || engaged) return;
    engaged = true;
    HTMLElement.prototype.focus = focus;
  };
  addEventListener("pointerdown", engage, true);
  addEventListener("keydown", engage, true);
}

// 5. crypto.randomUUID exists only in secure contexts (https, localhost). The
//    app uses it for tab ids, so the demo crashed when opened over plain http
//    on a LAN address. getRandomValues works everywhere; build an RFC 4122 v4
//    UUID from it when the native one is missing.
if (typeof crypto.randomUUID !== "function") {
  Object.defineProperty(crypto, "randomUUID", {
    configurable: true,
    value: () => {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = [...b].map(x => x.toString(16).padStart(2, "0")).join("");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    },
  });
}
