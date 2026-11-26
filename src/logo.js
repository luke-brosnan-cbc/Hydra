// The hydra logo as a pixel grid, drawn with ellipses and curves. One terminal cell shows two pixels (▀ ▄ █).
// Pixel values: 0 empty, 1 body, 2 logo, 3 eye.
export const W = 64;
export const H = 34;

const LOGOS = {
  claude: [ // starburst
    '.....#.....',
    '.#...#...#.',
    '..#..#..#..',
    '...#.#.#...',
    '....###....',
    '###########',
    '....###....',
    '...#.#.#...',
    '..#..#..#..',
    '.#...#...#.',
    '.....#.....',
  ],
  codex: [ // terminal prompt
    '###........',
    '.###.......',
    '..###......',
    '...###.....',
    '..###......',
    '.###.......',
    '###..######',
  ],
  agy: [ // four-point star
    '.....#.....',
    '.....#.....',
    '....###....',
    '....###....',
    '..#######..',
    '###########',
    '..#######..',
    '....###....',
    '....###....',
    '.....#.....',
    '.....#.....',
  ],
};

export function hydraPixels(agent) {
  const g = Array.from({ length: H }, () => Array(W).fill(0));
  const set = (x, y, v = 1) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x >= 0 && x < W && y >= 0 && y < H) g[y][x] = v;
  };
  const ellipse = (cx, cy, rx, ry) => {
    for (let y = Math.floor(cy - ry); y <= cy + ry; y++)
      for (let x = Math.floor(cx - rx); x <= cx + rx; x++)
        if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) set(x, y);
  };
  // Quadratic curve p0 -> p2 bent towards p1, thickness w0 -> w1.
  const curve = (p0, p1, p2, w0, w1) => {
    for (let i = 0; i <= 200; i++) {
      const t = i / 200, u = 1 - t;
      const r = (w0 + (w1 - w0) * t) / 2;
      ellipse(u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1], r, r);
    }
  };
  // Skull, snout towards dir (-1 left, 1 right, 0 forward), horns, eyes, fangs.
  const head = (cx, cy, dir) => {
    ellipse(cx, cy, 4.5, 3.2);
    if (dir) {
      ellipse(cx + dir * 4.5, cy + 0.8, 4, 2);
      curve([cx - dir * 2, cy - 2], [cx - dir * 4, cy - 5], [cx - dir * 6, cy - 6], 1.8, 0.8);
      set(cx + dir, cy - 1, 3);
      for (let i = 0; i < 3; i++) set(cx + dir * (5 + i * 1.5), cy + 2.9);
    } else {
      ellipse(cx, cy + 2.5, 3.2, 2.5);
      curve([cx - 3, cy - 2], [cx - 5, cy - 5], [cx - 6, cy - 7], 1.8, 0.8);
      curve([cx + 3, cy - 2], [cx + 5, cy - 5], [cx + 6, cy - 7], 1.8, 0.8);
      set(cx - 2, cy, 3);
      set(cx + 2, cy, 3);
    }
  };
  ellipse(32, 26, 17, 6.5); // body
  curve([46, 28], [56, 31], [60, 24], 4, 1); // tail
  curve([22, 23], [12, 20], [12, 9], 6, 4); // necks
  curve([32, 21], [32, 14], [32, 8], 6, 4);
  curve([42, 23], [52, 20], [52, 9], 6, 4);
  // Heads go last so their eyes stay on top. Order matters: set() overwrites.
  head(10, 8, -1);
  head(32, 6, 0);
  head(54, 8, 1);
  const logo = LOGOS[agent];
  if (logo) {
    const [lw, lh] = [logo[0].length, logo.length];
    logo.forEach((l, y) => [...l].forEach((c, x) => c === '#' && set(32 - (lw >> 1) + x, 26 - (lh >> 1) + y, 2)));
  }
  return g;
}

// Pairs of pixel rows -> terminal cells { ch, top, bottom } where top/bottom are pixel values (0 = no colour).
export function hydraCells(agent) {
  const g = hydraPixels(agent);
  const rows = [];
  for (let y = 0; y < H; y += 2) {
    rows.push(g[y].map((a, x) => {
      const b = g[y + 1]?.[x] ?? 0;
      if (!a && !b) return { ch: ' ', top: 0, bottom: 0 };
      if (a === b) return { ch: '█', top: a, bottom: 0 };
      if (!a) return { ch: '▄', top: b, bottom: 0 };
      return { ch: '▀', top: a, bottom: b };
    }));
  }
  return rows;
}
