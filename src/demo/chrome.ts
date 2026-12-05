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
  // A notch above the app's 13 px default: the website shows the demo
  // slightly scaled down, and the terminal is what visitors read.
  if (localStorage.getItem("terminalFontSize") === null) localStorage.setItem("terminalFontSize", "14");
} catch { /* storage blocked: the app falls back to its own default */ }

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
