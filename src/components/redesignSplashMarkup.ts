// Markup and styles for RedesignSplash.tsx, ported 1:1 from the prototype.
// Static and trusted (no user data); {{title}} {{sub}} {{continue}} are
// filled with escaped i18n strings. Ids are rs- prefixed so the SVG defs
// cannot collide with the app's.
export const SPLASH_MARKUP = `<style>
.rs-root { position: fixed; inset: 0; z-index: 9999; overflow: hidden;
    --graphite: #151311; --deep: #0F0E0C; --copper: #D98752; --copper-hi: #F6C8A4; --bone: #EFE9DF; --stone: #A79E91;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased; }
  .rs-root * { box-sizing: border-box; }
  .rs-overlay { position: absolute; inset: 0; opacity: 0;
    background: radial-gradient(120% 90% at 50% 45%, rgba(21,19,17,.80), rgba(10,9,8,.94));
    backdrop-filter: blur(18px) saturate(.8); -webkit-backdrop-filter: blur(18px) saturate(.8); }
  .rs-halo { position: absolute; left: 50%; top: 50%; width: 900px; height: 900px; margin: -450px 0 0 -450px; opacity: 0; pointer-events: none;
    background: radial-gradient(closest-side, rgba(217,135,82,.16), rgba(217,135,82,.05) 45%, transparent 75%); }
  .rs-stage { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
  .rs-col { display: flex; flex-direction: column; align-items: center; }
  .rs-iconWrap { width: 248px; height: 248px; opacity: 0; }
  .rs-iconWrap svg { width: 100%; height: 100%; overflow: visible; display: block; }
  .rs-word { margin-top: 30px; height: 44px; }
  .rs-word svg { height: 44px; display: block; overflow: visible; }
  .rs-word path { fill: var(--bone); opacity: 0; }
  .rs-word rect { fill: var(--copper); opacity: 0; }
  .rs-stage h1 { margin: 26px 0 0; font-size: 19px; font-weight: 600; letter-spacing: -.01em; color: var(--bone); opacity: 0; }
  p.rs-sub { margin: 8px 0 0; font-size: 13.5px; line-height: 1.5; color: var(--stone); opacity: 0; text-align: center; }
  .rs-btn { margin-top: 28px; height: 38px; padding: 0 22px; border: 0; border-radius: 9px; opacity: 0;
    font: 600 13.5px/38px inherit; font-family: inherit; color: var(--deep); cursor: pointer;
    background: linear-gradient(#E39A69, var(--copper)); box-shadow: inset 0 1px 0 rgba(246,200,164,.55), 0 6px 18px -6px rgba(217,135,82,.55); }
  .rs-btn:hover { background: linear-gradient(#EBA97C, #DE905D); }
  .rs-btn:focus-visible { outline: 2px solid rgba(246,200,164,.45); outline-offset: 3px; }
  .rs-btn kbd { font: inherit; opacity: .55; margin-left: 8px; font-weight: 500; }
  /* SVG pieces that WAAPI transforms */
  #rs-oldCells, #rs-oldTile, #rs-newTile { transform-box: view-box; transform-origin: 512px 512px; }
  #rs-particles rect { transform-box: fill-box; transform-origin: center; }
  #rs-cursorWrap { transform-box: fill-box; transform-origin: left center; }</style>
<div class="rs-overlay" id="rs-overlay"></div>
<div class="rs-halo" id="rs-halo"></div>

<div class="rs-stage" id="rs-stage" role="dialog" aria-modal="true" aria-labelledby="rs-h">
  <div class="rs-col" id="rs-col">
    <div class="rs-iconWrap" id="rs-iconWrap">
      <svg id="rs-icon" viewBox="0 0 1024 1024" aria-hidden="true">
        <defs>
          <linearGradient id="rs-bezel" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#423D37"/><stop offset="1" stop-color="#1B1814"/></linearGradient>
          <linearGradient id="rs-screen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#100F0D"/><stop offset="1" stop-color="#0A0908"/></linearGradient>
          <linearGradient id="rs-sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.047"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>
          <linearGradient id="rs-metal" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="0.5" stop-color="#ECE5DA"/><stop offset="1" stop-color="#B9AF9F"/></linearGradient>
          <linearGradient id="rs-copper" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F6C8A4"/><stop offset="0.5" stop-color="#D98752"/><stop offset="1" stop-color="#B8673A"/></linearGradient>
          <linearGradient id="rs-sweepG" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F6C8A4" stop-opacity="0"/><stop offset=".8" stop-color="#F6C8A4" stop-opacity=".07"/><stop offset="1" stop-color="#F6C8A4" stop-opacity="0"/></linearGradient>
          <radialGradient id="rs-glow"><stop offset="0" stop-color="#D98752" stop-opacity="0.45"/><stop offset="1" stop-color="#D98752" stop-opacity="0"/></radialGradient>
          <clipPath id="rs-tileClip"><rect x="88" y="88" width="848" height="848" rx="201.9"/></clipPath>
          <clipPath id="rs-scrClip"><rect x="126.16" y="126.16" width="771.68" height="771.68" rx="145.75"/></clipPath>
          <filter id="rs-tileShadow" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB"><feDropShadow dx="0" dy="29.81" stdDeviation="28.16" flood-color="#000" flood-opacity="0.322"/></filter>
          <filter id="rs-scrInner" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB"><feOffset in="SourceAlpha" dy="9.94" result="o"/><feGaussianBlur in="o" stdDeviation="11.59" result="b"/><feComposite in="SourceAlpha" in2="b" operator="out" result="inv"/><feFlood flood-color="#000" flood-opacity="0.6"/><feComposite in2="inv" operator="in" result="i0"/><feOffset in="SourceAlpha" dy="-3.31" result="o2"/><feGaussianBlur in="o2" stdDeviation="1.66" result="b2"/><feComposite in="SourceAlpha" in2="b2" operator="out" result="inv2"/><feFlood flood-color="#FFF" flood-opacity="0.078"/><feComposite in2="inv2" operator="in" result="i1"/><feMerge><feMergeNode in="SourceGraphic"/><feMergeNode in="i0"/><feMergeNode in="i1"/></feMerge></filter>
          <filter id="rs-tFx" x="-50%" y="-50%" width="200%" height="200%" color-interpolation-filters="sRGB"><feDropShadow dx="0" dy="13.25" stdDeviation="11.59" flood-color="#000" flood-opacity="0.502" result="d0"/><feOffset in="SourceAlpha" dy="4.97" result="o"/><feGaussianBlur in="o" stdDeviation="1.66" result="b"/><feComposite in="SourceAlpha" in2="b" operator="out" result="inv"/><feFlood flood-color="#FFF" flood-opacity="0.69"/><feComposite in2="inv" operator="in" result="i0"/><feOffset in="SourceAlpha" dy="-6.62" result="o2"/><feGaussianBlur in="o2" stdDeviation="4.14" result="b2"/><feComposite in="SourceAlpha" in2="b2" operator="out" result="inv2"/><feFlood flood-color="#000" flood-opacity="0.349"/><feComposite in2="inv2" operator="in" result="i1"/><feMerge><feMergeNode in="d0"/><feMergeNode in="SourceGraphic"/><feMergeNode in="i0"/><feMergeNode in="i1"/></feMerge></filter>
          <filter id="rs-cFx" x="-300%" y="-700%" width="700%" height="1500%" color-interpolation-filters="sRGB"><feDropShadow dx="0" dy="0" stdDeviation="29.81" flood-color="#D98752" flood-opacity="0.667" result="d0"/><feOffset in="SourceAlpha" dy="4.97" result="o"/><feGaussianBlur in="o" stdDeviation="1.66" result="b"/><feComposite in="SourceAlpha" in2="b" operator="out" result="inv"/><feFlood flood-color="#FFF" flood-opacity="0.69"/><feComposite in2="inv" operator="in" result="i0"/><feOffset in="SourceAlpha" dy="-6.62" result="o2"/><feGaussianBlur in="o2" stdDeviation="4.14" result="b2"/><feComposite in="SourceAlpha" in2="b2" operator="out" result="inv2"/><feFlood flood-color="#000" flood-opacity="0.349"/><feComposite in2="inv2" operator="in" result="i1"/><feMerge><feMergeNode in="d0"/><feMergeNode in="SourceGraphic"/><feMergeNode in="i0"/><feMergeNode in="i1"/></feMerge></filter>
          <filter id="rs-grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 0.05 0"/></filter>
        </defs>

        <!-- OLD: warm-dark squircle (main:src-tauri/icons/icon.svg) -->
        <g id="rs-oldTile"><rect x="100" y="100" width="824" height="824" rx="180" fill="#0f0f0f" stroke="#ffffff" stroke-opacity=".06" stroke-width="3"/></g>

        <!-- NEW: graphite terminal tile (termic-pr497 src-tauri/icons/icon.svg) -->
        <g id="rs-newTile" opacity="0">
          <rect x="88" y="88" width="848" height="848" rx="201.9" fill="url(#rs-bezel)" filter="url(#rs-tileShadow)"/>
          <g clip-path="url(#rs-tileClip)">
            <rect x="88" y="88" width="848" height="848" filter="url(#rs-grain)"/>
            <rect x="89.66" y="89.66" width="844.69" height="844.69" rx="200.24" fill="none" stroke="#fff" stroke-opacity="0.22" stroke-width="3.31"/>
            <g clip-path="url(#rs-scrClip)">
              <rect x="126.16" y="126.16" width="771.68" height="771.68" fill="url(#rs-screen)" filter="url(#rs-scrInner)"/>
              <ellipse id="rs-glowE" cx="589.17" cy="620.04" rx="277.8" ry="277.8" fill="url(#rs-glow)" opacity="0"/>
              <path id="rs-scan" fill="#fff" fill-opacity="0.024" opacity="0"/>
              <rect x="126.16" y="126.16" width="771.68" height="347.26" fill="url(#rs-sheen)"/>
              <rect id="rs-sweep" x="126.16" y="0" width="771.68" height="140" fill="url(#rs-sweepG)" opacity="0"/>
            </g>
          </g>
        </g>

        <!-- OLD: pixel T, crossbar 6x2, stem 2x5, 80px cells, 5px gaps -->
        <g id="rs-oldCells" fill="#d97757"></g>
        <g id="rs-particles"></g>

        <!-- NEW: t (Monaspace Xenon 560, outlined) + copper underscore cursor -->
        <g id="rs-tWrap" opacity="0"><g transform="translate(189.76 189.76) scale(5.37067)"><path id="rs-tPath" fill="url(#rs-metal)" filter="url(#rs-tFx)"/></g></g>
        <g id="rs-cursorWrap" opacity="0"><g transform="translate(189.76 189.76) scale(5.37067)"><path id="rs-cPath" fill="url(#rs-copper)" filter="url(#rs-cFx)"/></g></g>
      </svg>
    </div>
    <div class="rs-word" id="rs-word"><svg id="rs-wordSvg" viewBox="0 -80 434 82" aria-label="termic" role="img"></svg></div>
    <h1 id="rs-h">{{title}}</h1>
    <p class="rs-sub" id="rs-sub">{{sub}}</p>
    <button class="rs-btn" id="rs-btn">{{continue}}<kbd>↵</kbd></button>
  </div>
</div>
`;
