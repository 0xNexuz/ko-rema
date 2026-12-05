"use client";

import { usePrefersReducedMotion } from "@/lib/motion";

/**
 * The trade as a paper collage: one hand puts collateral in at the exit,
 * the other takes USDC out. Used as the divider above the borrow form.
 */

function Defs({ id }: { id: string }) {
  return (
    <defs>
      <pattern id={`${id}-dots`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(30)">
        <rect width="5" height="5" fill="#a9a9a6" />
        <circle cx="2.5" cy="2.5" r="1.25" fill="#4a4a48" />
      </pattern>
      <pattern id={`${id}-dots-dark`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(30)">
        <rect width="5" height="5" fill="#6f6f6c" />
        <circle cx="2.5" cy="2.5" r="1.5" fill="#2a2a29" />
      </pattern>
    </defs>
  );
}

const OPEN_HAND =
  "M150 68 L215 72 C235 66 250 52 262 40 C270 30 286 34 284 48 C283 60 276 68 270 78 L330 81 C365 81 395 75 418 66 C431 61 438 73 427 81 C400 100 360 113 320 119 C290 125 250 125 215 121 L150 127 Z";
const OPEN_SLEEVE = "M-40 54 L156 64 L156 131 L-40 142 Z";

function OpenHand({ id }: { id: string }) {
  return (
    <g>
      <path d={`${OPEN_SLEEVE} ${OPEN_HAND}`} fill="#fff" stroke="#fff" strokeWidth="11" strokeLinejoin="round" />
      <path d={OPEN_HAND} fill={`url(#${id}-dots)`} />
      <path d="M272 78 C262 84 250 86 238 84 M330 81 C352 88 380 86 404 76" fill="none" stroke="#3a3a39" strokeWidth="2" strokeLinecap="round" />
      <path d={OPEN_SLEEVE} fill="#161616" />
      <path d="M132 63 L156 64 L156 131 L132 132 Z" fill="#2c2c2c" />
    </g>
  );
}

const PINCH_HAND =
  "M286 38 L214 42 C172 42 132 54 102 75 C85 87 70 103 61 119 C56 128 66 133 73 126 C86 113 101 101 120 95 C111 107 101 119 96 132 C93 141 103 144 108 136 C122 116 142 102 168 98 C196 112 236 114 286 110 Z";
const PINCH_CUFF = "M300 34 L470 14 L470 126 L300 113 Z";
const PINCH_WATCH = "M274 36 L302 34 L302 113 L274 112 Z";

function PinchHand({ id }: { id: string }) {
  return (
    <g>
      <path
        d={`${PINCH_HAND} ${PINCH_CUFF} ${PINCH_WATCH}`}
        fill="#fff"
        stroke="#fff"
        strokeWidth="11"
        strokeLinejoin="round"
      />
      <path d={PINCH_HAND} fill={`url(#${id}-dots)`} />
      <path
        d="M168 98 C182 92 198 90 214 92 M120 95 C132 86 146 80 162 78"
        fill="none"
        stroke="#3a3a39"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path d={PINCH_CUFF} fill="#f1f1ee" />
      <path d="M300 34 L318 32 L318 114 L300 113 Z" fill="#d5d5d1" />
      <path d={PINCH_WATCH} fill={`url(#${id}-dots-dark)`} />
      <rect x="279" y="58" width="18" height="32" rx="3" fill="#dcdcd8" stroke="#2a2a29" strokeWidth="2" />
    </g>
  );
}

function Coin({ label, r = 22 }: { label: string; r?: number }) {
  return (
    <g>
      <circle cx={r * 0.16} cy={r * 0.2} r={r} fill="#121212" />
      <circle r={r} fill="#f7c948" stroke="#121212" strokeWidth={r * 0.14} />
      <text
        y={r * 0.38}
        textAnchor="middle"
        className="font-sans"
        fontSize={r * 1.05}
        fontWeight="800"
        fill="#121212"
      >
        {label}
      </text>
    </g>
  );
}

function Door() {
  return (
    <g>
      <rect x="-40" y="-52" width="80" height="104" fill="#4f8f82" stroke="#fff" strokeWidth="6" />
      <rect x="-17" y="-32" width="34" height="56" fill="#dcf0f2" />
      <polygon points="-17,24 17,24 34,42 -4,42" fill="#f4f8f6" />
      <rect x="-13" y="-46" width="26" height="9" fill="#2c6557" stroke="#fff" strokeWidth="1.2" />
    </g>
  );
}

function Mover({
  path,
  begin,
  dur,
  still,
  children,
}: {
  path: string;
  begin: string;
  dur: string;
  still: boolean;
  children: React.ReactNode;
}) {
  if (still) return null;
  return (
    <g opacity="0">
      {children}
      <animateMotion dur={dur} begin={begin} repeatCount="indefinite" path={path} calcMode="spline" keyTimes="0;1" keySplines="0.4 0 0.6 1" />
      <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.82;1" dur={dur} begin={begin} repeatCount="indefinite" />
    </g>
  );
}

const WORD = {
  className: "font-sans",
  fontWeight: 800,
  fill: "#121212",
  style: { fontStretch: "125%", fontVariationSettings: "'wdth' 125" },
} as const;

export function BorrowBand() {
  const reduced = usePrefersReducedMotion();
  const label =
    "Collage: a hand drops a collateral coin toward an exit door, and a second hand receives a USDC coin on the other side.";

  return (
    <div className="box relative overflow-hidden bg-borrow">
      {/* Desktop and tablet */}
      <svg viewBox="0 0 1200 300" className="hidden w-full sm:block" role="img" aria-label={label}>
        <Defs id="bbd" />
        <path
          d="M 330 96 C 430 20, 500 200, 600 150 S 760 300, 850 236"
          fill="none"
          stroke="#121212"
          strokeWidth="1.6"
        />
        <text x="56" y="118" fontSize="68" {...WORD}>
          Deposit
        </text>
        <text x="866" y="262" fontSize="68" {...WORD}>
          Borrow
        </text>
        <g className="float">
          <g transform="translate(690 8) rotate(-17 80 150)">
            <PinchHand id="bbd" />
            <g transform="translate(84 152)">
              <Coin label="H" />
            </g>
          </g>
        </g>
        <g transform="translate(600 150)">
          <Door />
        </g>
        <Mover path="M 742 144 C 700 130, 660 134, 612 150" begin="0s" dur="5s" still={reduced}>
          <Coin label="H" r={17} />
        </Mover>
        <Mover path="M 588 156 C 520 150, 440 170, 372 196" begin="2.5s" dur="5s" still={reduced}>
          <Coin label="$" r={17} />
        </Mover>
        <g className="float" style={{ ["--d" as string]: "-2.5s" }}>
          <g transform="translate(0 150)">
            <OpenHand id="bbd" />
            <g transform="translate(352 52)">
              <Coin label="$" />
            </g>
          </g>
        </g>
      </svg>

      {/* Phone */}
      <svg viewBox="0 0 400 330" className="w-full sm:hidden" role="img" aria-label={label}>
        <Defs id="bbm" />
        <path
          d="M 150 62 C 210 40, 150 130, 200 165 S 300 240, 262 286"
          fill="none"
          stroke="#121212"
          strokeWidth="1.4"
        />
        <text x="20" y="62" fontSize="36" {...WORD}>
          Deposit
        </text>
        <text x="216" y="306" fontSize="36" {...WORD}>
          Borrow
        </text>
        <g className="float">
          <g transform="translate(232 12) scale(0.52) rotate(-17 80 150)">
            <PinchHand id="bbm" />
            <g transform="translate(84 152)">
              <Coin label="H" />
            </g>
          </g>
        </g>
        <g transform="translate(200 165) scale(0.8)">
          <Door />
        </g>
        <Mover path="M 262 100 C 240 110, 222 130, 206 160" begin="0s" dur="5s" still={reduced}>
          <Coin label="H" r={11} />
        </Mover>
        <Mover path="M 192 172 C 170 185, 160 200, 150 222" begin="2.5s" dur="5s" still={reduced}>
          <Coin label="$" r={11} />
        </Mover>
        <g className="float" style={{ ["--d" as string]: "-2.5s" }}>
          <g transform="translate(-30 200) scale(0.56)">
            <OpenHand id="bbm" />
            <g transform="translate(352 52)">
              <Coin label="$" />
            </g>
          </g>
        </g>
      </svg>
    </div>
  );
}
