import { Config, Noise2D, clamp, saturate, lerp } from '../config';

// ---------------------------------------------------------------------------
// Procedural landscape: heightfield + derived maps + stratified vegetation
// placement (blue-noise-ish per species, clustered by habitat fields).
// All maps are gridN^2 arrays aligned with the fire grid.
// ---------------------------------------------------------------------------

export class Terrain {
  readonly cfg: Config;
  readonly n: number;
  /** meters, grid sampled */
  readonly height: Float32Array;
  /** normal vector per cell (3 floats) */
  readonly normals: Float32Array;
  /** slope 0..1 (rise/run normalized) */
  readonly slope: Float32Array;
  /** aspect: downslope unit vector (x,z) per cell */
  readonly aspectX: Float32Array;
  readonly aspectZ: Float32Array;
  /** soil moisture 0..1 (base, before weather) */
  readonly moisture: Float32Array;
  /** rock exposure 0..1 */
  readonly rocky: Float32Array;
  /** soil fertility 0..1 */
  readonly fertile: Float32Array;
  /** fuel type per cell (FuelType enum) */
  readonly fuelType: Uint8Array;
  /** fuel load multiplier 0..1 */
  readonly fuelLoad: Float32Array;
  /** tree cluster density field 0..1 (for placement + debug) */
  readonly forest: Float32Array;

  // noise fields
  private nHeight: Noise2D;
  private nMoist: Noise2D;
  private nRock: Noise2D;
  private nFert: Noise2D;
  private nForest: Noise2D;

  constructor(cfg: Config) {
    this.cfg = cfg;
    const n = (this.n = cfg.gridN);
    const S = n * n;
    this.height = new Float32Array(S);
    this.normals = new Float32Array(S * 3);
    this.slope = new Float32Array(S);
    this.aspectX = new Float32Array(S);
    this.aspectZ = new Float32Array(S);
    this.moisture = new Float32Array(S);
    this.rocky = new Float32Array(S);
    this.fertile = new Float32Array(S);
    this.fuelType = new Uint8Array(S);
    this.fuelLoad = new Float32Array(S);
    this.forest = new Float32Array(S);

    this.nHeight = new Noise2D(cfg.seed);
    this.nMoist = new Noise2D(cfg.seed * 7 + 11);
    this.nRock = new Noise2D(cfg.seed * 13 + 5);
    this.nFert = new Noise2D(cfg.seed * 17 + 3);
    this.nForest = new Noise2D(cfg.seed * 23 + 8);

    this.generate();
  }

  /** analytic height so mesh & grid agree everywhere */
  heightAt(nx: number, nz: number): number {
    // nx, nz in 0..1 across the world
    const c = this.cfg;
    const s = 3.2 / c.worldSize * 1000; // base feature frequency scale
    const f = (k: number) => (k * 10) / 8;
    let h = 0;
    // rolling hills — 2 octaves
    h += this.nHeight.fbm(nx * 3.1 + 100, nz * 3.1 + 100, 4) * 0.55;
    // broad valley structure
    h += this.nHeight.fbm(nx * 0.9 + 40, nz * 0.9 + 40, 2) * 0.35;
    // ridged detail
    h += this.nHeight.ridged(nx * 6.4 + 7, nz * 6.4 + 7, 3) * 0.16;
    // gentle bowl toward edges so the world reads as a basin from inside
    const ex = Math.abs(nx - 0.5) * 2, ez = Math.abs(nz - 0.5) * 2;
    const edge = Math.max(ex, ez);
    h += smooth(edge) * 0.22;
    h = Math.pow(clamp(h, 0, 1), 1.25);
    return h * c.heightScale;
  }

  private generate() {
    const n = this.n, c = this.cfg;
    // --- height + slope/aspect via finite differences
    const H = this.height;
    const hAt = (ix: number, iz: number) => this.heightAt(ix / (n - 1), iz / (n - 1));
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        H[z * n + x] = hAt(x, z);
      }
    }
    const cell = c.worldSize / (n - 1);
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const i = z * n + x;
        const xl = hAt(Math.max(0, x - 1), z), xr = hAt(Math.min(n - 1, x + 1), z);
        const zl = hAt(x, Math.max(0, z - 1)), zr = hAt(x, Math.min(n - 1, z + 1));
        const dx = (xr - xl) / (2 * cell);
        const dz = (zr - zl) / (2 * cell);
        const len = Math.sqrt(dx * dx + dz * dz + 1);
        this.normals[i * 3] = -dx / len;
        this.normals[i * 3 + 1] = 1 / len;
        this.normals[i * 3 + 2] = -dz / len;
        this.slope[i] = saturate(Math.sqrt(dx * dx + dz * dz) * 1.15);
        const runLen = Math.max(1e-5, Math.sqrt(dx * dx + dz * dz));
        this.aspectX[i] = dx / runLen;   // downhill direction (water flows +dx here since height increases)
        this.aspectZ[i] = dz / runLen;
      }
    }
    // --- ecological fields
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const i = z * n + x;
        const u = x / n, v = z / n;
        // moisture: higher in valleys (low height), plus noise patches; slopes shed water
        const hNorm = H[i] / c.heightScale;
        let m = this.nMoist.fbm(u * 4.5, v * 4.5, 4);
        m = lerp(m, 1 - hNorm, 0.30);
        m -= this.slope[i] * 0.22;
        this.moisture[i] = clamp(m, 0.02, 1);
        this.rocky[i] = saturate(this.nRock.fbm(u * 7, v * 7, 3) * 0.75 + this.slope[i] * 0.55 - 0.42);
        this.fertile[i] = saturate(this.nFert.fbm(u * 3, v * 3, 3) * 0.7 + (1 - this.rocky[i]) * 0.35 + (1 - this.slope[i]) * 0.15);
        // forest clustering: patches of dense canopy with natural clearings
        let fo = this.nForest.fbm(u * 2.6, v * 2.6, 4);
        fo = saturate((fo - 0.34) * 2.4);
        // meadows where moisture high & fertility low-ish, rocky slopes sparse
        fo *= 1 - this.rocky[i] * 0.8;
        fo *= lerp(1.0, 0.25, saturate((this.moisture[i] - 0.62) * 2.2)); // wet meadows
        this.forest[i] = fo;
      }
    }
    // --- base fuel assignment per cell (vegetation placement refines tree cells later)
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const i = z * n + x;
        const r = hash2(x, z, this.cfg.seed);
        const rock = this.rocky[i];
        if (rock > 0.62 - r * 0.1) {
          this.fuelType[i] = 5; // rock
          this.fuelLoad[i] = 0;
          continue;
        }
        const fo = this.forest[i];
        const m = this.moisture[i];
        // grass almost everywhere fuel can exist, trees dense in forest field
        if (fo > 0.30 + r * 0.22 && m < 0.6) {
          this.fuelType[i] = 3; // tree cell (canopy)
          this.fuelLoad[i] = clamp(0.55 + fo * 0.5 + (r - 0.5) * 0.2, 0.2, 1);
        } else if (fo > 0.12 + r * 0.1 && r > 0.72) {
          this.fuelType[i] = 2; // bush
          this.fuelLoad[i] = clamp(0.35 + fo * 0.5, 0.2, 1);
        } else if (r > 0.28) {
          this.fuelType[i] = 1; // grass
          this.fuelLoad[i] = clamp(0.45 + (1 - m) * 0.4 + (r - 0.5) * 0.3, 0.1, 1);
        } else if (r > 0.16) {
          this.fuelType[i] = 4; // litter
          this.fuelLoad[i] = clamp(0.3 + fo * 0.4, 0.1, 1);
        } else {
          this.fuelType[i] = 1;
          this.fuelLoad[i] = 0.3 + (r - 0.5) * 0.2;
        }
      }
    }
  }

  /** world-space slope acceleration factor for fire spread (uphill > 1, downhill < 1) */
  slopeFactor(i: number, dirX: number, dirZ: number): number {
    // aspect = height gradient = direction of steepest ASCENT (uphill).
    // fire accelerates when spreading uphill (flame tilt preheats fuel above).
    const up = this.aspectX[i] * dirX + this.aspectZ[i] * dirZ;
    // classic Rothermel-like exponential slope factor
    return Math.exp(2.4 * up * this.slope[i]);
  }
}

function smooth(x: number) { return x * x * (3 - 2 * x); }

function hash2(x: number, z: number, seed: number): number {
  let h = (x * 374761393 + z * 668265263 + seed * 981039) | 0;
  h = (h ^ (h >> 13)) | 0;
  h = Math.imul(h, 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}
