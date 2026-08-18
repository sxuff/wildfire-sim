// ---------------------------------------------------------------------------
// Global simulation configuration + shared small math helpers.
// ---------------------------------------------------------------------------

export interface Config {
  seed: number;
  // terrain
  worldSize: number;          // meters (square)
  terrainSegments: number;    // heightfield mesh resolution
  heightScale: number;        // max terrain height (m)
  // fire grid
  gridN: number;              // fire simulation grid resolution (gridN^2 cells)
  cellSize: number;           // worldSize / gridN (meters)
  // vegetation
  treeCount: number;
  bushCount: number;
  grassPatches: number;       // instanced grass clumps (base, before density mul)
  rockCount: number;
  // particles
  flamePool: number;          // total flame quads across all systems
  smokePool: number;
  emberPool: number;
  // LOD
  treeLodDist: number[];      // distances to switch billboard imposter
  // sim tuning
  ticksPerSecond: number;     // fire grid update rate target
}

export const DEFAULTS: Config = {
  seed: 1337,
  worldSize: 512,
  terrainSegments: 256,
  heightScale: 46,
  gridN: 256,
  cellSize: 2,
  treeCount: 9000,
  bushCount: 2600,
  grassPatches: 20000,
  rockCount: 260,
  flamePool: 36000,
  smokePool: 9000,
  emberPool: 3000,
  treeLodDist: [190, 330],
  ticksPerSecond: 12,
};

/** Test-mode config: smaller, faster, deterministic. */
export const TEST: Config = {
  ...DEFAULTS,
  seed: 1337,
  gridN: 128,
  terrainSegments: 96,
  treeCount: 2600,
  bushCount: 900,
  grassPatches: 4200,
  rockCount: 90,
  flamePool: 9000,
  smokePool: 2200,
  emberPool: 700,
  treeLodDist: [150, 260],
};

export const QUALITY_PRESETS: Record<string, Partial<Config>> = {
  low:    { treeCount: 4000, grassPatches: 8000, flamePool: 16000, smokePool: 4500, emberPool: 1400 },
  medium: { treeCount: 6500, grassPatches: 14000, flamePool: 26000, smokePool: 6500, emberPool: 2200 },
  high:   { treeCount: 9000, grassPatches: 20000, flamePool: 36000, smokePool: 9000, emberPool: 3000 },
  ultra:  { treeCount: 13000, grassPatches: 28000, flamePool: 46000, smokePool: 12000, emberPool: 4000 },
};

// --------------------------------------------------------------------------
// RNG — deterministic mulberry32
// --------------------------------------------------------------------------
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const saturate = (x: number) => clamp(x, 0, 1);
export const smoothstep = (a: number, b: number, x: number) => {
  const t = saturate((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
export const mix3 = (a: number, b: number, t: number) => lerp(a, b, t);

// --------------------------------------------------------------------------
// 2-D value-noise (shared CPU-side by terrain + vegetation placement).
// Hash-based, seeded, with fBm. Cheap and adequate for generation.
// --------------------------------------------------------------------------
export class Noise2D {
  private perm: Uint8Array;
  constructor(seed: number) {
    const rng = mulberry32(seed);
    const p = new Uint8Array(512);
    const base = new Uint8Array(256);
    for (let i = 0; i < 256; i++) base[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = (rng() * (i + 1)) | 0;
      const t = base[i]; base[i] = base[j]; base[j] = t;
    }
    for (let i = 0; i < 512; i++) p[i] = base[i & 255];
    this.perm = p;
  }

  private hash(x: number, y: number): number {
    const p = this.perm;
    return p[(p[x & 255] + (y & 255)) & 255] / 255;
  }

  /** gradient-free value noise with smooth interpolation, output 0..1 */
  value(x: number, y: number): number {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    const a = this.hash(xi, yi);
    const b = this.hash(xi + 1, yi);
    const c = this.hash(xi, yi + 1);
    const d = this.hash(xi + 1, yi + 1);
    return lerp(lerp(a, b, u), lerp(c, d, u), v);
  }

  /** signed noise -1..1 */
  svalue(x: number, y: number): number {
    return this.value(x, y) * 2 - 1;
  }

  fbm(x: number, y: number, octaves = 4, lacunarity = 2, gain = 0.5): number {
    let amp = 0.5, freq = 1, sum = 0, norm = 0;
    for (let i = 0; i < octaves; i++) {
      sum += amp * this.value(x * freq, y * freq);
      norm += amp;
      amp *= gain; freq *= lacunarity;
    }
    return sum / norm; // 0..1
  }

  ridged(x: number, y: number, octaves = 4): number {
    let amp = 0.5, freq = 1, sum = 0, norm = 0;
    for (let i = 0; i < octaves; i++) {
      const n = 1 - Math.abs(this.svalue(x * freq, y * freq) * 2 - 1);
      sum += amp * n * n;
      norm += amp;
      amp *= 0.5; freq *= 2;
    }
    return sum / norm;
  }
}

// FUEL TYPES — tuned per requirement spec
export const enum FuelType {
  None = 0,
  Grass = 1,
  Bush = 2,
  Tree = 3,
  Litter = 4,   // fallen branches / woody debris
  Rock = 5,     // non-fuel
}

export const FUEL_PARAMS = {
  [FuelType.Grass]:  { ignT: 180, burnRate: 1.6,  heat: 0.55, cap: 1.0,  flames: 1.6,  smoke: 0.7 },
  [FuelType.Bush]:   { ignT: 240, burnRate: 1.15, heat: 1.35, cap: 2.2,  flames: 3.4,  smoke: 1.5 },
  [FuelType.Litter]: { ignT: 260, burnRate: 0.8,  heat: 0.9,  cap: 1.6,  flames: 1.1,  smoke: 1.0 },
  [FuelType.Tree]:   { ignT: 320, burnRate: 0.42, heat: 1.9,  cap: 5.0,  flames: 7.5,  smoke: 2.6 },
  [FuelType.Rock]:   { ignT: 1e9,  burnRate: 0,   heat: 0,    cap: 0,    flames: 0,    smoke: 0 },
  [FuelType.None]:   { ignT: 1e9,  burnRate: 0,   heat: 0,    cap: 0,    flames: 0,    smoke: 0 },
} as const;

export type TimeOfDayName = 'afternoon' | 'sunset' | 'night';
export type IgnitionMode = 'lightning' | 'random' | 'campfire' | 'line' | 'extreme';
export type CameraMode = 'free' | 'cinematic' | 'firefighter' | 'drone' | 'satellite';
export type ViewMode = 'none' | 'temperature' | 'moisture' | 'fuel' | 'wind' | 'intensity' | 'propagation';
