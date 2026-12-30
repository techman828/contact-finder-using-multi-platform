/**
 * The storybook valley behind the page headers: daylight in light mode, moonlight in dark mode.
 * Purely decorative. All colours come from the --scene-* variables in globals.css.
 */
const VIEW = {
  hero: '0 100 1440 300',
  band: '780 90 640 290',
  full: '620 0 820 440',
};

/** Small pines along the near hill: x, y of the base, height. */
const PINES: [number, number, number][] = [
  [40, 366, 46], [70, 362, 34], [104, 358, 52], [138, 354, 30], [330, 356, 36], [358, 358, 50], [388, 360, 32],
  [640, 374, 34], [668, 375, 48], [700, 376, 30], [1240, 338, 44], [1268, 338, 58], [1298, 339, 38], [1330, 340, 50], [1400, 346, 42],
];

/** The lantern trail from the mist up to the castle gate: x, y, radius. */
const LAMPS: [number, number, number][] = [
  [884, 398, 4.5], [946, 382, 4], [1006, 362, 3.5], [1056, 338, 3], [1096, 312, 2.6], [1126, 290, 2.2],
];

const STARS: [number, number, number][] = [
  [60, 24, 1.4], [240, 36, 1.2], [430, 26, 1.6], [560, 42, 1], [690, 26, 1], [760, 118, 1.5],
  [840, 56, 1], [890, 150, 1.2], [1060, 40, 1.4], [1130, 92, 1], [1200, 50, 1.6], [1260, 130, 1], [1320, 34, 1.2], [1390, 100, 1.5],
];

const pine = ([x, y, h]: [number, number, number]) => {
  const w = h * 0.34;
  const tier = (top: number, bottom: number, half: number) => `M${x} ${y - h * top}L${x + half} ${y - h * bottom}H${x - half}Z`;
  return tier(1, 0.55, w * 0.6) + tier(0.78, 0.28, w * 0.8) + tier(0.52, 0, w);
};

export default function Scene({ variant = 'hero' }: { variant?: keyof typeof VIEW }) {
  return (
    <svg
      className={`scene scene-${variant}`}
      viewBox={VIEW[variant]}
      preserveAspectRatio={variant === 'full' ? 'xMidYMax slice' : 'xMidYMin slice'}
      aria-hidden="true"
      focusable="false"
    >
      <g className="scene-stars">
        {STARS.map(([x, y, r]) => <circle key={x} cx={x} cy={y} r={r} />)}
      </g>
      <g className="scene-flight">
        <g className="scene-orb">
          <circle cx="985" cy="104" r="78" opacity="0.14" />
          <circle cx="985" cy="104" r="56" opacity="0.2" />
          <circle cx="985" cy="104" r="36" />
        </g>
        {/* A dragon crossing the sun (or the moon), on its way to the castle. */}
        <g transform="translate(985 108) scale(0.8)">
          <g className="scene-dragon">
            <path opacity="0.7" d="M16 4C18-16 26-34 42-46C46-34 44-26 38-20C34-18 32-12 32-4Z" />
            <path d="M-62 22C-46 10-34 18-18 12C-4 4 10 4 22 2C30 0 32-8 40-13L38-20L45-15C51-14 56-11 60-7L50-6C44-4 42 4 34 10C24 17 6 18-10 19C-28 22-42 17-54 25L-66 30Z" />
            <path d="M18 5C16-14 8-32-6-48C-22-46-38-38-50-24C-40-26-34-22-31-14C-24-18-17-13-14-4C-9-6-5-2-4 8Z" />
            <path d="M4 15L-4 26L8 21ZM18 14L12 25L23 19Z" />
          </g>
        </g>
      </g>
      <path
        className="scene-far"
        d="M0 300L90 262L170 284L290 236L380 270L500 232L610 272L720 240L830 264L930 200L1010 240L1090 182L1190 240L1290 190L1380 232L1440 208V440H0Z"
      />
      <g className="scene-castle">
        <path d="M1137 128L1153 170H1148V276H1126V170H1121ZM1105 176L1118 206H1114V276H1096V206H1092ZM1172 160L1186 196H1182V276H1162V196H1158ZM1195 202L1206 226H1202V276H1188V226H1184Z" />
        <path d="M1100 236h6v-6h6v6h6v-6h6v6h30v-6h6v6h6v-6h6v6h20v40h-92Z" />
        <path d="M1136 129V112L1150 117L1137 122Z" />
      </g>
      <path className="scene-window" d="M1134 184h6v10h-6ZM1134 208h6v10h-6ZM1102 216h5v9h-5ZM1169 206h6v10h-6ZM1193 234h4v8h-4ZM1130 276v-14a7 7 0 0 1 14 0v14Z" />
      <path className="scene-mid" d="M0 330C160 280 300 300 460 316S760 334 900 298S1060 266 1140 268S1300 300 1440 280V440H0Z" />
      <path className="scene-near" d="M0 372C200 330 380 356 560 368S900 384 1080 344S1340 328 1440 350V440H0Z" />
      <path className="scene-near" d={PINES.map(pine).join('')} />
      {LAMPS.map(([x, y, r], i) => (
        <g key={x} className="scene-lamp" style={{ animationDelay: `${i * -0.9}s` }}>
          <circle cx={x} cy={y} r={r * 3.4} opacity="0.22" />
          <circle cx={x} cy={y} r={r} />
        </g>
      ))}
      <path className="scene-mist" d="M0 418C240 398 420 430 700 418S1180 400 1440 420V441H0Z" />
    </svg>
  );
}
