/*
 * Scenery outside the playable 64×64 area: a ground plane to the horizon plus themed props
 * (mesas, port cranes, pine forest, castle walls, night-city towers). Purely visual: it is not part
 * of the voxel world, nothing collides with it, and it is built once per map into a static
 * instanced batch (one draw call, uploaded once).
 */
const S = window.SHARED;

// sky look per map: horizon silhouette style, cloud cover, silhouette colour
export const SKIES = {
  dustgrid: { style: 1, clouds: 0.35, far: [0.72, 0.5, 0.36] },
  harbor: { style: 2, clouds: 0.7, far: [0.42, 0.46, 0.52] },
  frostbite: { style: 3, clouds: 0.6, far: [0.62, 0.68, 0.78] },
  citadel: { style: 4, clouds: 0.5, far: [0.44, 0.36, 0.42] },
  neon: { style: 5, clouds: 0.35, far: [0.08, 0.08, 0.14] }
};

const IN0 = -3, IN1 = 67;   // keep this square free (the map and its walls)

export function buildScenery(batch, mapId, lite) {
  batch.clear();
  batch.isStatic = true;
  const rng = S.mulberry32(1234 + mapId.length * 77 + mapId.charCodeAt(0));
  const R = (a, b) => a + rng() * (b - a);
  const box = (cx, y0, cz, sx, sy, sz, c, e) => batch.pushAABB(cx, y0 + sy / 2, cz, sx, sy, sz, c[0], c[1], c[2], 1, e || 0);
  const tint = (c, k) => [c[0] * k, c[1] * k, c[2] * k];
  // a point outside the map, between rMin and rMax from the map centre
  const spot = (rMin, rMax) => {
    for (let i = 0; i < 40; i++) {
      const a = rng() * Math.PI * 2, r = R(rMin, rMax);
      const x = 32 + Math.cos(a) * r, z = 32 + Math.sin(a) * r;
      if (x > IN0 - 4 && x < IN1 + 4 && z > IN0 - 4 && z < IN1 + 4) continue;
      return [x, z];
    }
    return [32 + rMax, 32];
  };
  const n = (k) => Math.round(lite ? k * 0.45 : k);
  const ground = (c, top) => box(32, (top == null ? 0.98 : top) - 1, 32, 520, 1, 520, c);

  if (mapId === 'dustgrid') {
    ground([0.82, 0.7, 0.5]);
    for (let i = 0; i < n(26); i++) {   // far mesas, layered rock bands
      const [x, z] = spot(105, 200), w = R(16, 40), d = R(14, 34), h = R(10, 24);
      const c = [R(0.66, 0.76), R(0.42, 0.5), R(0.3, 0.36)];
      box(x, 0, z, w, h * 0.55, d, c);
      box(x, h * 0.55, z, w * 0.86, h * 0.3, d * 0.86, tint(c, 1.08));
      box(x, h * 0.85, z, w * 0.78, h * 0.15, d * 0.78, tint(c, 0.94));
    }
    for (let i = 0; i < n(40); i++) {   // rock clusters
      const [x, z] = spot(72, 120), s = R(1.5, 4.5), c = [R(0.6, 0.7), R(0.48, 0.55), R(0.36, 0.42)];
      box(x, 0, z, s * 1.4, s, s, c);
      box(x + s * 0.7, 0, z + s * 0.4, s * 0.8, s * 0.6, s * 0.8, tint(c, 0.9));
    }
    for (let i = 0; i < n(14); i++) {   // adobe houses
      const [x, z] = spot(74, 104), w = R(5, 9), d = R(5, 8), h = R(3.5, 6);
      const c = [0.86, 0.72, 0.52];
      box(x, 0, z, w, h, d, c);
      box(x, h, z, w + 0.4, 0.4, d + 0.4, tint(c, 0.82));
      box(x - w / 2 - 0.01, h * 0.25, z, 0.1, h * 0.45, 1.2, [0.25, 0.18, 0.12]);
    }
    for (let i = 0; i < n(30); i++) {   // cacti
      const [x, z] = spot(70, 110), h = R(2, 3.8), g = [0.32, 0.5, 0.28];
      box(x, 0, z, 0.55, h, 0.55, g);
      box(x + 0.5, h * 0.45, z, 0.9, 0.4, 0.4, g); box(x + 0.85, h * 0.45, z, 0.4, h * 0.35, 0.4, g);
    }
    for (let i = 0; i < n(12); i++) {   // palms
      const [x, z] = spot(70, 95), h = R(6, 9);
      box(x, 0, z, 0.5, h, 0.5, [0.5, 0.38, 0.24]);
      const lc = [0.3, 0.52, 0.24];
      box(x, h, z, 5, 0.35, 1, lc); box(x, h, z, 1, 0.35, 5, lc); box(x, h + 0.3, z, 1.4, 0.6, 1.4, tint(lc, 0.9));
    }
  } else if (mapId === 'harbor') {
    box(32, -0.6, 32, 600, 1, 600, [0.18, 0.32, 0.42]);   // sea
    const conc = [0.56, 0.56, 0.54];
    box(32, 0, -14, 140, 0.98, 30, conc); box(32, 0, 78, 140, 0.98, 30, conc);   // quays
    box(-14, 0, 32, 30, 0.98, 64, conc); box(78, 0, 32, 30, 0.98, 64, conc);
    const cols = [[0.72, 0.22, 0.18], [0.2, 0.36, 0.62], [0.24, 0.52, 0.3], [0.82, 0.6, 0.18], [0.55, 0.55, 0.58]];
    for (let i = 0; i < n(46); i++) {   // container stacks on the quays
      const side = Math.floor(rng() * 4);
      const along = R(-30, 94), off = R(4, 24);
      const x = side === 0 ? along : side === 1 ? along : side === 2 ? -off : 64 + off;
      const z = side === 0 ? -off : side === 1 ? 64 + off : along;
      if (x > IN0 - 2 && x < IN1 + 2 && z > IN0 - 2 && z < IN1 + 2) continue;
      const rot = rng() < 0.5, stack = 1 + Math.floor(rng() * 3);
      for (let k = 0; k < stack; k++) box(x, 0.98 + k * 2.6, z, rot ? 6 : 2.5, 2.55, rot ? 2.5 : 6, cols[Math.floor(rng() * cols.length)]);
    }
    for (let i = 0; i < 4; i++) {   // gantry cranes
      const a = (i / 4) * Math.PI * 2 + 0.4, x = 32 + Math.cos(a) * 52, z = 32 + Math.sin(a) * 52;
      const c = i % 2 ? [0.85, 0.65, 0.15] : [0.72, 0.2, 0.16];
      box(x - 4, 0.98, z - 3, 0.8, 24, 0.8, c); box(x + 4, 0.98, z - 3, 0.8, 24, 0.8, c);
      box(x - 4, 0.98, z + 3, 0.8, 24, 0.8, c); box(x + 4, 0.98, z + 3, 0.8, 24, 0.8, c);
      box(x, 24.9, z, 9.6, 1.4, 7, c); box(x + Math.cos(a) * 9, 24.9, z + Math.sin(a) * 9, 18, 1, 1.2, c);
      box(x, 26.3, z, 3, 2, 3, [0.9, 0.9, 0.88]);
    }
    for (let i = 0; i < n(8); i++) {   // ships at anchor
      const [x, z] = spot(120, 190), L = R(28, 50), W = R(7, 11), rot = rng() < 0.5;
      const hull = [R(0.18, 0.3), 0.14, 0.14];
      box(x, -0.2, z, rot ? L : W, 4, rot ? W : L, hull);
      box(x, 3.8, z, rot ? L * 0.96 : W * 0.9, 0.6, rot ? W * 0.9 : L * 0.96, [0.7, 0.7, 0.68]);
      box(x + (rot ? L * 0.3 : 0), 4.4, z + (rot ? 0 : L * 0.3), 6, 6, 6, [0.92, 0.92, 0.9]);
      for (let k = 0; k < 3; k++) box(x + (rot ? -L * 0.25 + k * 6.4 : 0), 4.4, z + (rot ? 0 : -L * 0.25 + k * 6.4), 6, 2.5, 2.5, cols[(i + k) % cols.length]);
    }
    for (let i = 0; i < n(6); i++) {   // warehouses
      const [x, z] = spot(72, 92), w = R(14, 22), d = R(10, 16);
      box(x, 0.98, z, w, 8, d, [0.48, 0.5, 0.54]); box(x, 8.98, z, w + 0.6, 0.6, d + 0.6, [0.34, 0.36, 0.4]);
    }
  } else if (mapId === 'frostbite') {
    ground([0.92, 0.94, 0.98]);
    const pine = (x, z, h) => {
      box(x, 0, z, 0.7, h * 0.3, 0.7, [0.36, 0.25, 0.16]);
      const g = [0.17, 0.33, 0.24];
      for (let k = 0; k < 3; k++) {
        const w = (3.6 - k * 1.0) * h / 8, y = h * (0.25 + k * 0.22);
        box(x, y, z, w, h * 0.24, w, g);
        box(x, y + h * 0.24, z, w * 0.8, 0.25, w * 0.8, [0.9, 0.93, 0.97]);
      }
    };
    for (let i = 0; i < n(150); i++) { const [x, z] = spot(70, 150); pine(x, z, R(6, 11)); }
    for (let i = 0; i < n(18); i++) {   // snowy hills
      const [x, z] = spot(110, 200), w = R(30, 60), h = R(8, 18), c = [0.88, 0.91, 0.96];
      box(x, 0, z, w, h * 0.5, w * 0.8, c); box(x, h * 0.5, z, w * 0.65, h * 0.35, w * 0.55, tint(c, 1.03)); box(x, h * 0.85, z, w * 0.3, h * 0.15, w * 0.25, [0.97, 0.98, 1]);
    }
    for (let i = 0; i < n(8); i++) {   // cabins
      const [x, z] = spot(72, 95), w = R(5, 7);
      box(x, 0, z, w, 3.2, w * 0.8, [0.44, 0.3, 0.2]); box(x, 3.2, z, w + 0.6, 0.8, w * 0.8 + 0.6, [0.94, 0.95, 0.98]);
      box(x + w * 0.3, 3.2, z, 0.6, 2, 0.6, [0.4, 0.38, 0.36]);
    }
  } else if (mapId === 'citadel') {
    ground([0.4, 0.5, 0.3]);
    const stone = [0.56, 0.52, 0.48];
    const N = 28, rr = 118;   // a ring of castle walls and towers in the distance
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2, x = 32 + Math.cos(a) * rr, z = 32 + Math.sin(a) * rr;
      const seg = 2 * Math.PI * rr / N;
      const along = Math.abs(Math.cos(a)) < 0.7;
      if (i % 4 === 0) { box(x, 0, z, 9, 22, 9, tint(stone, 0.95)); box(x, 22, z, 10.5, 1.5, 10.5, tint(stone, 0.85)); box(x, 23.5, z, 6, 5, 6, [0.42, 0.24, 0.2]); }
      else box(x, 0, z, along ? seg : 5, 12, along ? 5 : seg, stone);
    }
    for (let i = 0; i < n(60); i++) {   // trees
      const [x, z] = spot(70, 108), h = R(4, 7), c = [R(0.24, 0.34), R(0.4, 0.5), 0.22];
      box(x, 0, z, 0.6, h * 0.5, 0.6, [0.36, 0.26, 0.18]);
      box(x, h * 0.45, z, h * 0.7, h * 0.55, h * 0.7, c);
    }
    for (let i = 0; i < n(30); i++) {   // ruins and rocks
      const [x, z] = spot(70, 110), s = R(1.5, 4);
      box(x, 0, z, s, s * R(0.6, 2.5), s, tint(stone, R(0.8, 1)));
    }
  } else if (mapId === 'neon') {
    ground([0.1, 0.1, 0.13]);
    const neon = [[1, 0.2, 0.6], [0.2, 0.9, 1], [0.7, 0.3, 1], [1, 0.75, 0.2]];
    for (let i = 0; i < n(70); i++) {   // towers
      const [x, z] = spot(72, 170), w = R(8, 18), d = R(8, 18), h = R(18, 70);
      const c = [R(0.1, 0.16), R(0.1, 0.15), R(0.15, 0.22)];
      box(x, 0, z, w, h, d, c);
      const nc = neon[Math.floor(rng() * neon.length)];
      const bands = Math.min(6, Math.floor(h / 10));
      for (let k = 1; k <= bands; k++) {   // lit window bands on two faces
        const y = k * (h / (bands + 1));
        box(x, y, z, w + 0.06, 0.5, d * 0.7, [0.95, 0.82, 0.5], 0.9);
        if (rng() < 0.35) box(x, y + 1.2, z, w * 0.7, 0.35, d + 0.06, nc, 1);
      }
      if (rng() < 0.4) box(x, h, z, 0.3, R(3, 8), 0.3, [0.9, 0.2, 0.2], 1);   // antenna light
    }
    for (let i = 0; i < n(26); i++) {   // street lamps
      const [x, z] = spot(68, 85);
      box(x, 0, z, 0.25, 5, 0.25, [0.2, 0.2, 0.22]); box(x, 5, z, 1.2, 0.3, 0.5, [1, 0.85, 0.55], 1);
    }
  } else {
    ground([0.45, 0.45, 0.42]);
  }
}
