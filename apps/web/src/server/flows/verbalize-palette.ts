/**
 * verbalize-palette — turn a style pack's palette hexes into SPOKEN colour
 * names for the montage poster prompt. Raw hex codes ("#ff5a5f") in an
 * image-model prompt invite the model to RENDER the codes themselves
 * (swatch strips with "#ff5a5f" painted under them) — colour NAMES do not.
 *
 * Small nearest-colour lookup: the hex is parsed (short #abc and long
 * #aabbcc forms, case-insensitive) and matched against a curated list of
 * ~25 warm storybook-friendly colour names by plain squared-Euclidean
 * RGB distance. Exact per-channel weighting (Lab, redmean…) is overkill
 * here — the table's entries are far enough apart that any sane metric
 * picks the same neighbour.
 */

interface NamedColour {
  name: string;
  hex: string;
}

/** Curated palette vocabulary — the names the image model reads. */
const PALETTE: NamedColour[] = [
  { name: "ivory", hex: "#FFFFF0" },
  { name: "cream", hex: "#FFFDD0" },
  { name: "sand", hex: "#E1C699" },
  { name: "white", hex: "#FFFFFF" },
  { name: "black", hex: "#000000" },
  { name: "charcoal", hex: "#36454F" },
  { name: "slate grey", hex: "#708090" },
  { name: "apricot orange", hex: "#FBAA79" },
  { name: "terracotta orange", hex: "#E2725B" },
  { name: "coral red", hex: "#FF7F50" },
  { name: "salmon", hex: "#FA8072" },
  { name: "brick red", hex: "#B22222" },
  { name: "dusty rose", hex: "#C9A9A6" },
  { name: "golden yellow", hex: "#F5C242" },
  { name: "mustard yellow", hex: "#E1AD01" },
  { name: "ochre gold", hex: "#CC9933" },
  { name: "olive", hex: "#808000" },
  { name: "sage green", hex: "#9CAF88" },
  { name: "sea green", hex: "#2E8B57" },
  { name: "forest green", hex: "#228B22" },
  { name: "teal green", hex: "#008080" },
  { name: "sky blue", hex: "#87CEEB" },
  { name: "dusty blue", hex: "#8CA3C7" },
  { name: "navy blue", hex: "#000080" },
  { name: "lavender", hex: "#E6E6FA" },
  { name: "plum purple", hex: "#8E4585" },
];

/** Parse "#abc" / "#aabbcc" (with or without "#", any case) → RGB, or null. */
function hexToRgb(hex: string): [number, number, number] | null {
  let h = hex.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(h)) {
    h = h
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  const n = parseInt(h, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

const TABLE = PALETTE.map((c) => {
  const [r, g, b] = hexToRgb(c.hex)!;
  return { name: c.name, r, g, b };
});

/**
 * verbalizePaletteHex — the closest curated colour name for `hex`
 * (short or long form, case-insensitive). Unparseable input → ""
 * so a malformed hex can NEVER leak hex characters into a prompt.
 */
export function verbalizePaletteHex(hex: string): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return "";
  const [r, g, b] = rgb;
  let best = TABLE[0]!;
  let bestD = Infinity;
  for (const entry of TABLE) {
    const d = (entry.r - r) ** 2 + (entry.g - g) ** 2 + (entry.b - b) ** 2;
    if (d < bestD) {
      bestD = d;
      best = entry;
    }
  }
  return best.name;
}

/**
 * verbalizePalette — a whole style pack's palette as one readable phrase:
 * map each hex to its colour name, drop unparseable entries, collapse
 * CONSECUTIVE duplicates (the same spoken colour twice in a row adds
 * nothing), and join with ", ".
 */
export function verbalizePalette(palette: string[]): string {
  const names: string[] = [];
  for (const hex of palette) {
    const name = verbalizePaletteHex(hex);
    if (name === "") continue;
    if (names.length > 0 && names[names.length - 1] === name) continue;
    names.push(name);
  }
  return names.join(", ");
}
