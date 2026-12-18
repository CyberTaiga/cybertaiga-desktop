/**
 * Decorative, inline SVG illustrations. All are aria-hidden: they carry no meaning that
 * isn't also in text. Colours come from CSS classes (styles.css, .ill-*) so they follow
 * the light/dark theme; no inline styles (the CSP has no 'unsafe-inline').
 */

function Pine({ x, y, h, cls = 'ill-tree' }: { x: number; y: number; h: number; cls?: string }) {
  const w = h * 0.42;
  const tier = (top: number, bottom: number, half: number) => `${x},${y + top} ${x - half},${y + bottom} ${x + half},${y + bottom}`;
  return (
    <g className={cls}>
      <rect className="ill-trunk" x={x - h * 0.03} y={y + h * 0.88} width={h * 0.06} height={h * 0.12} />
      <polygon points={tier(0, h * 0.45, w * 0.55)} />
      <polygon points={tier(h * 0.2, h * 0.68, w * 0.78)} />
      <polygon points={tier(h * 0.42, h * 0.9, w)} />
    </g>
  );
}

/** Hills, pines and a sun. Used on the results header and the organization setup page. */
export function Landscape({ className = '', variant = 'wide' }: { className?: string; variant?: 'wide' | 'corner' }) {
  if (variant === 'corner') {
    return (
      <svg className={`ill ${className}`} viewBox="0 0 300 220" aria-hidden="true" focusable="false">
        <circle className="ill-sun" cx="128" cy="120" r="34" />
        <path className="ill-hill-far" d="M0 170 C 70 120, 150 130, 230 175 L 300 205 L 300 220 L 0 220 Z" />
        <Pine x={44} y={60} h={140} />
        <Pine x={86} y={100} h={100} cls="ill-tree-mid" />
        <path className="ill-hill-near" d="M0 200 C 90 165, 200 175, 300 215 L 300 220 L 0 220 Z" />
      </svg>
    );
  }
  return (
    <svg className={`ill ${className}`} viewBox="0 0 340 110" aria-hidden="true" focusable="false">
      <path className="ill-hill-far" d="M20 110 L120 42 L170 70 L225 30 L340 96 L340 110 Z" />
      <path className="ill-hill-mid" d="M0 110 C 80 78, 170 70, 250 86 L 340 96 L340 110 Z" />
      <Pine x={250} y={22} h={78} />
      <Pine x={280} y={6} h={96} />
      <Pine x={312} y={32} h={66} />
      <Pine x={228} y={54} h={44} cls="ill-tree-mid" />
      <path className="ill-hill-near" d="M120 110 C 200 92, 280 90, 340 98 L340 110 Z" />
    </svg>
  );
}

/** A laptop with a refresh symbol, among hills. "Check this computer". */
export function LaptopScene({ className = '' }: { className?: string }) {
  return (
    <svg className={`ill ${className}`} viewBox="0 0 300 230" aria-hidden="true" focusable="false">
      <circle className="ill-sun" cx="190" cy="70" r="38" />
      <path className="ill-hill-far" d="M0 150 C 60 90, 150 80, 260 130 L 300 150 L 300 230 L 0 230 Z" />
      <Pine x={40} y={30} h={130} />
      <Pine x={78} y={60} h={90} cls="ill-tree-mid" />
      <path className="ill-hill-mid" d="M0 190 C 70 160, 140 170, 200 190 L 0 230 Z" />
      <g transform="translate(78 78) rotate(-6)">
        <rect className="ill-frame" x="0" y="0" width="150" height="104" rx="8" />
        <rect className="ill-screen" x="9" y="9" width="132" height="86" rx="3" />
        <g className="ill-sync" fill="none" strokeWidth="7" strokeLinecap="round">
          <path d="M53 44 A 24 24 0 0 1 95 38" />
          <path d="M97 60 A 24 24 0 0 1 55 66" />
        </g>
        <polygon className="ill-sync-head" points="100,26 102,46 84,40" />
        <polygon className="ill-sync-head" points="50,78 48,58 66,64" />
      </g>
      <path className="ill-base" d="M64 194 L 250 178 L 262 192 L 74 210 Z" />
    </svg>
  );
}

/** Three abstract people. "Set up an organization". */
export function PeopleScene({ className = '' }: { className?: string }) {
  return (
    <svg className={`ill ${className}`} viewBox="0 0 300 230" aria-hidden="true" focusable="false">
      <circle className="ill-halo" cx="150" cy="118" r="98" />
      {/* left */}
      <path className="ill-person-a" d="M28 230 C 30 170, 60 150, 86 150 C 112 150, 140 170, 142 230 Z" />
      <circle className="ill-skin" cx="86" cy="112" r="30" />
      <path className="ill-hair-dark" d="M56 108 C 52 78, 92 66, 112 88 C 104 84, 92 90, 84 86 C 76 96, 66 98, 60 116 Z" />
      <circle className="ill-glasses" cx="98" cy="112" r="8" fill="none" strokeWidth="3" />
      {/* right */}
      <path className="ill-person-c" d="M178 230 C 180 178, 206 160, 230 160 C 254 160, 280 178, 282 230 Z" />
      <circle className="ill-skin" cx="230" cy="126" r="27" />
      <path className="ill-hair-warm" d="M204 124 C 200 96, 232 88, 254 104 C 258 116, 256 126, 252 134 C 248 116, 236 108, 214 112 Z" />
      <circle className="ill-hair-warm" cx="244" cy="92" r="11" />
      {/* centre, in front */}
      <path className="ill-person-b" d="M92 230 C 94 160, 124 136, 156 136 C 188 136, 218 160, 220 230 Z" />
      <circle className="ill-skin" cx="156" cy="94" r="34" />
      <path className="ill-hair-dark" d="M122 92 C 118 52, 176 44, 194 80 C 190 92, 184 98, 182 104 C 176 84, 152 74, 128 106 Z" />
    </svg>
  );
}

/** A monitor with a confirmation tick, a plant and books. "Finished updating?" */
export function MonitorScene({ className = '' }: { className?: string }) {
  return (
    <svg className={`ill ${className}`} viewBox="0 0 320 200" aria-hidden="true" focusable="false">
      <rect className="ill-shelf" x="20" y="180" width="280" height="6" rx="3" />
      {/* plant */}
      <path className="ill-pot" d="M38 140 L 70 140 L 64 180 L 44 180 Z" />
      <path className="ill-leaf" d="M54 140 C 30 120, 30 96, 40 84 C 56 100, 58 120, 54 140 Z" />
      <path className="ill-leaf" d="M54 140 C 70 112, 84 104, 96 104 C 92 124, 76 136, 54 140 Z" />
      <path className="ill-leaf-dark" d="M54 140 C 50 110, 58 86, 68 74 C 76 96, 66 120, 54 140 Z" />
      {/* monitor */}
      <rect className="ill-frame" x="98" y="20" width="134" height="110" rx="8" />
      <rect className="ill-screen" x="108" y="30" width="114" height="90" rx="3" />
      <rect className="ill-window" x="118" y="40" width="94" height="66" rx="4" />
      <rect className="ill-window-bar" x="118" y="40" width="94" height="12" rx="4" />
      <circle className="ill-dot" cx="126" cy="46" r="2.2" />
      <circle className="ill-dot" cx="133" cy="46" r="2.2" />
      <circle className="ill-dot" cx="140" cy="46" r="2.2" />
      <path className="ill-stand" d="M154 130 L 176 130 L 182 172 L 148 172 Z" />
      <rect className="ill-frame" x="132" y="170" width="66" height="10" rx="4" />
      {/* tick badge */}
      <circle className="ill-badge" cx="196" cy="94" r="17" />
      <path className="ill-badge-tick" d="M187 94 L 194 101 L 206 87" fill="none" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
      {/* books */}
      <rect className="ill-book-a" x="246" y="166" width="54" height="14" rx="2" />
      <rect className="ill-book-b" x="250" y="152" width="48" height="14" rx="2" />
      <rect className="ill-book-c" x="244" y="140" width="52" height="12" rx="2" />
    </svg>
  );
}

export type StatusKind = 'current' | 'now' | 'routine' | 'unchecked';

/**
 * Status symbol. Each status has its own shape as well as its own colour, so colour is
 * never the only signal; the text label next to it always carries the meaning.
 */
export function StatusShape({ kind, size = 56, className = '' }: { kind: StatusKind; size?: number; className?: string }) {
  return (
    <svg className={`shape shape-${kind} ${className}`} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      {kind === 'current' && <circle cx="50" cy="50" r="48" />}
      {kind === 'now' && <polygon points="50,2 98,50 50,98 2,50" />}
      {kind === 'routine' && <path d="M2 82 A 48 48 0 0 1 98 82 Z" />}
      {kind === 'unchecked' && <rect x="6" y="6" width="88" height="88" rx="6" strokeWidth="6" />}
    </svg>
  );
}

export function CheckBadge({ className = '' }: { className?: string }) {
  return (
    <svg className={`check-badge ${className}`} width="64" height="64" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <circle cx="32" cy="32" r="30" />
      <path d="M19 33 L 28 42 L 46 23" fill="none" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ArrowLeft() {
  return (
    <svg className="arrow" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M20 12 H 5 M 11 5 L 4 12 L 11 19" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
