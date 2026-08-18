import { Config, FuelType, FUEL_PARAMS, clamp, saturate, lerp, mulberry32, Noise2D } from '../config';
import { Terrain } from './terrain';

// ---------------------------------------------------------------------------
// Emergent wildfire spread model.
//
// Grid semi-implicit: temperature accumulates from burning neighbours
// (radiative kernel biased by wind + slope), fuels have ignition thresholds
// raised by moisture, burn at type-specific rates, and expire to char.
// Embers loft from intense cells, advect with wind + buoyancy, and can start
// distant spot fires. Trees layer on top with a state machine
// (heated → smoking → ground fire → crown fire → char → smolder) and
// occasional structural collapse.
//
// Nothing about the final burn shape is scripted: it all falls out of
// fuel + moisture + wind + terrain interacting.
// ---------------------------------------------------------------------------

export const enum CellState { Unburned = 0, Burning = 1, Burned = 2, Smolder = 3 }

export interface TreeState {
  state: Uint8Array;     // 0 healthy 1 heated 2 smoking 3 ground-fire 4 crown-fire 5 charred 6 smoldering 7 collapsed
  timer: Float32Array;   // seconds in current state
  moisture: Float32Array;
  dead: Uint8Array;      // 1 = pre-fire snag (ignites far easier)
  species: Uint8Array;   // 0 pine 1 fir 2 oak 3 dead-snag-ish
}

export interface Ember {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  life: number; heat: number; size: number;
  state: number; // 0 airborne 1 landed
}

export type SimEvent =
  | { type: 'treeIgnite'; x: number; z: number; y: number; tree: number }
  | { type: 'crownFire'; x: number; z: number; y: number; tree: number }
  | { type: 'spotFire'; x: number; z: number }
  | { type: 'collapse'; x: number; z: number; y: number; tree: number }
  | { type: 'ignition'; x: number; z: number }
  | { type: 'lightning'; x: number; z: number };

export class FireSim {
  cfg: Config;
  terrain: Terrain;
  n: number;
  S: number;

  // per-cell state
  state!: Uint8Array;
  temp!: Float32Array;       // accumulated heat (arb units)
  fuel!: Float32Array;       // remaining fuel 0..1+
  intensity!: Float32Array;  // current burn intensity 0..1 (smoothed)
  igniteThreshold!: Float32Array;
  burnT!: Float32Array;      // time since ignition
  burnDur!: Float32Array;    // total burn duration for the cell
  smolderT!: Float32Array;
  lastTick!: Float32Array;   // for lazy cooling
  scorch!: Float32Array;     // 0..1 visual charring

  // active burning set (ring buffer of indices)
  private active!: Int32Array;
  private activeCount = 0;
  private activeHead = 0;
  private inActive!: Uint8Array;

  // embers
  embers: Ember[] = [];
  emberLandings = 0;
  spotFires = 0;

  // trees
  trees!: TreeState;
  treeCell!: Int32Array;       // tree -> cell index
  private cellTreeHead!: Int32Array; // cell -> first tree or -1
  private treeNext!: Int32Array;     // tree -> next tree in cell
  treeCount = 0;

  // environment
  windDir = 0.6;              // radians (world XZ)
  windSpeed = 6;              // m/s
  moistureMul = 1.0;          // global humidity multiplier 0.35..1.6
  humidity = 0.45;            // drops during extreme escalation
  time = 0;                   // sim seconds
  paused = false;
  speed = 1;

  // escalation ("Extreme Conditions")
  extreme = false;
  private extremeT = 0;

  // gust field
  private gustNoise: Noise2D;
  private gustPhase = 0;

  // stats
  burnedCells = 0;
  burningCells = 0;
  totalIntensity = 0;
  crownFraction = 0;
  treesBurning = 0;
  treesBurned = 0;
  collapses = 0;

  events: SimEvent[] = [];
  onEvent: ((e: SimEvent) => void) | null = null;

  private rng: () => number;
  private acc = 0;
  private spotOverrideNext = false; // testmode: first ember landing ignites

  constructor(cfg: Config, terrain: Terrain, seed = cfg.seed) {
    this.cfg = cfg;
    this.terrain = terrain;
    this.n = cfg.gridN;
    this.S = cfg.gridN * cfg.gridN;
    this.rng = mulberry32(seed * 31 + 7);
    this.gustNoise = new Noise2D(seed * 41 + 2);
    this.allocate();
    this.reset();
  }

  private allocate() {
    const S = this.S;
    this.state = new Uint8Array(S);
    this.temp = new Float32Array(S);
    this.fuel = new Float32Array(S);
    this.intensity = new Float32Array(S);
    this.igniteThreshold = new Float32Array(S);
    this.burnT = new Float32Array(S);
    this.burnDur = new Float32Array(S);
    this.smolderT = new Float32Array(S);
    this.lastTick = new Float32Array(S);
    this.scorch = new Float32Array(S);
    this.active = new Int32Array(S);
    this.inActive = new Uint8Array(S);
  }

  reset() {
    const t = this.terrain, S = this.S;
    this.state.fill(CellState.Unburned);
    this.temp.fill(0); this.intensity.fill(0); this.burnT.fill(0);
    this.smolderT.fill(0); this.lastTick.fill(0); this.scorch.fill(0);
    this.activeCount = 0; this.activeHead = 0; this.inActive.fill(0);
    this.embers.length = 0;
    this.burnedCells = 0; this.burningCells = 0; this.spotFires = 0; this.emberLandings = 0;
    this.collapses = 0; this.treesBurned = 0; this.treesBurning = 0;
    this.time = 0; this.extremeT = 0; this.humidity = 0.45; this.crownFraction = 0;
    this.totalIntensity = 0;
    // fuel from terrain
    for (let i = 0; i < S; i++) {
      const ft = t.fuelType[i];
      if (ft === FuelType.Rock || ft === FuelType.None) {
        this.fuel[i] = 0;
        this.igniteThreshold[i] = 1e9;
        continue;
      }
      const p = FUEL_PARAMS[ft as 1 | 2 | 3 | 4];
      this.fuel[i] = p.cap * t.fuelLoad[i];
      // moisture raises ignition temperature + slows burn
      const m = this.cellMoisture(i);
      this.igniteThreshold[i] = p.ignT * (0.55 + m * 1.15);
      this.burnDur[i] = 0;
    }
  }

  cellMoisture(i: number): number {
    return saturate(this.terrain.moisture[i] * this.moistureMul * lerp(1.0, 0.62, saturate((0.5 - this.humidity) * 2)));
  }

  // ------------------------------------------------------------------ trees
  attachTrees(positions: Float32Array /* x,y,z,scale per tree */, count: number, species: Uint8Array, dead: Uint8Array, moisture: Float32Array) {
    this.treeCount = count;
    this.treeCell = new Int32Array(count);
    this.cellTreeHead = new Int32Array(this.S).fill(-1);
    this.treeNext = new Int32Array(count).fill(-1);
    const n = this.n;
    for (let ti = 0; ti < count; ti++) {
      const x = positions[ti * 4], z = positions[ti * 4 + 2];
      const gx = clamp(Math.floor((x / this.cfg.worldSize + 0.5) * n), 0, n - 1);
      const gz = clamp(Math.floor((z / this.cfg.worldSize + 0.5) * n), 0, n - 1);
      const ci = gz * n + gx;
      this.treeCell[ti] = ci;
      this.treeNext[ti] = this.cellTreeHead[ci];
      this.cellTreeHead[ci] = ti;
    }
    this.trees = {
      state: new Uint8Array(count),
      timer: new Float32Array(count),
      moisture: moisture,
      dead: dead,
      species: species,
    };
  }

  treeWorldPos(ti: number, positions: Float32Array): [number, number, number] {
    return [positions[ti * 4], positions[ti * 4 + 1], positions[ti * 4 + 2]];
  }

  // ------------------------------------------------------------- ignition
  ignite(mode: string, positions?: Float32Array) {
    const n = this.n;
    const r = this.rng;
    const put = (gx: number, gz: number, strength = 1) => {
      const i = gz * n + gx;
      if (this.state[i] !== CellState.Unburned || this.fuel[i] <= 0) return false;
      this.temp[i] = this.igniteThreshold[i] * strength;
      this.lastTick[i] = this.time; // prevent retroactive coolLazy decay
      this.events.push({ type: 'ignition', x: gx, z: gz });
      return true;
    };
    switch (mode) {
      case 'lightning': {
        // pick a treed, dry-ish cell
        for (let tries = 0; tries < 4000; tries++) {
          const gx = (n * 0.5 + (r() - 0.5) * n * 0.4) | 0;
          const gz = (n * 0.5 + (r() - 0.5) * n * 0.4) | 0;
          const i = gz * n + gx;
          if (this.terrain.fuelType[i] === FuelType.Tree && this.cellMoisture(i) < 0.55) {
            put(gx, gz, 1.4);
            this.events.push({ type: 'lightning', x: gx, z: gz });
            return;
          }
        }
        put((n / 2) | 0, (n / 2) | 0, 1.4);
        break;
      }
      case 'random': {
        const k = 4 + (r() * 5) | 0;
        for (let j = 0; j < k; j++) {
          const gx = (r() * n) | 0, gz = (r() * n) | 0;
          put(gx, gz, 1.2);
        }
        break;
      }
      case 'campfire': {
        // a small ring near a clearing: mild start, low strength — must establish
        for (let tries = 0; tries < 3000; tries++) {
          const gx = (r() * n) | 0, gz = (r() * n) | 0;
          const i = gz * n + gx;
          if (this.terrain.forest[i] < 0.2 && this.terrain.fuelType[i] === FuelType.Grass) {
            put(gx, gz, 0.85);
            return;
          }
        }
        put((n / 2) | 0, (n / 2) | 0, 0.85);
        break;
      }
      case 'line': {
        // long line perpendicular to wind, upwind side so fire runs with the wind
        const cx = n * 0.32, cz = n * 0.5;
        const wdx = Math.cos(this.windDir), wdz = Math.sin(this.windDir);
        const px = -wdz, pz = wdx;
        for (let s = -0.3; s <= 0.3; s += 0.012) {
          const gx = clamp(Math.round(cx + px * s * n), 0, n - 1);
          const gz = clamp(Math.round(cz + pz * s * n), 0, n - 1);
          put(gx, gz, 1.1);
        }
        break;
      }
      case 'extreme': {
        this.extreme = true;
        this.moistureMul = 0.5;
        this.windSpeed = 13;
        this.humidity = 0.18;
        this.recomputeThresholds();
        const k = 7;
        for (let j = 0; j < k; j++) {
          const gx = (r() * 0.5 + 0.25) * n | 0, gz = (r() * 0.5 + 0.25) * n | 0;
          put(gx, gz, 1.3);
        }
        break;
      }
    }
    this.flushEvents(positions);
  }

  recomputeThresholds() {
    const S = this.S;
    for (let i = 0; i < S; i++) {
      const ft = this.terrain.fuelType[i];
      if (ft === FuelType.Rock || ft === FuelType.None) continue;
      const p = FUEL_PARAMS[ft as 1 | 2 | 3 | 4];
      const m = this.cellMoisture(i);
      this.igniteThreshold[i] = p.ignT * (0.55 + m * 1.15);
    }
  }

  /** manual ignition at world coords (click) */
  igniteAtWorld(wx: number, wz: number, positions?: Float32Array) {
    const n = this.n;
    const gx = clamp(Math.floor((wx / this.cfg.worldSize + 0.5) * n), 0, n - 1);
    const gz = clamp(Math.floor((wz / this.cfg.worldSize + 0.5) * n), 0, n - 1);
    const i = gz * n + gx;
    this.temp[i] = this.igniteThreshold[i] * 1.4;
    this.lastTick[i] = this.time;
    this.events.push({ type: 'lightning', x: gx, z: gz });
    this.flushEvents(positions);
  }

  private flushEvents(positions?: Float32Array) {
    if (this.onEvent) for (const e of this.events) this.onEvent(e);
    this.events.length = 0;
    void positions;
  }

  // ------------------------------------------------------------------ wind
  /** wind at cell — prevailing + gust + terrain deflection, returns {x,z,speed} */
  windAt(gx: number, gz: number): { x: number; z: number; s: number } {
    const base = this.windSpeed;
    const g = this.gustNoise.fbm(gx * 0.012 + this.gustPhase, gz * 0.012 - this.gustPhase * 0.7, 2);
    const gust = 1 + (g - 0.5) * 0.9 * saturate(base / 8);
    // terrain deflection: winds bend around steep slopes (cheap approximation)
    const i = gz * this.n + gx;
    const defl = this.terrain.slope[i] * 0.6;
    let wx = Math.cos(this.windDir), wz = Math.sin(this.windDir);
    const ax = this.terrain.aspectX[i], az = this.terrain.aspectZ[i];
    wx -= ax * defl * 0.5; wz -= az * defl * 0.5;
    const l = Math.hypot(wx, wz) || 1;
    const s = base * gust;
    return { x: wx / l, z: wz / l, s };
  }

  /** world-space wind vector at world position (for particles) */
  windAtWorld(x: number, z: number): { x: number; z: number; s: number } {
    const n = this.n;
    const gx = clamp(Math.floor((x / this.cfg.worldSize + 0.5) * n), 0, n - 1);
    const gz = clamp(Math.floor((z / this.cfg.worldSize + 0.5) * n), 0, n - 1);
    return this.windAt(gx, gz);
  }

  // ------------------------------------------------------------------ tick
  update(dtReal: number) {
    if (this.paused) return;
    const dt = Math.min(dtReal, 0.1) * this.speed;
    this.acc += dt;
    const step = 1 / this.cfg.ticksPerSecond;
    let guard = 0;
    while (this.acc >= step && guard++ < 8) {
      this.tick(step);
      this.acc -= step;
    }
  }

  fastForward(seconds: number) {
    const step = 1 / this.cfg.ticksPerSecond;
    const n = Math.ceil(seconds / step);
    for (let i = 0; i < n; i++) this.tick(step);
  }

  private tick(dt: number) {
    this.time += dt;
    this.gustPhase += dt * 0.05 * (0.5 + this.windSpeed / 12);

    // extreme escalation over ~3.5 minutes of sim time
    if (this.extreme) {
      this.extremeT += dt;
      const k = saturate(this.extremeT / 210);
      this.humidity = lerp(0.42, 0.10, k);
      this.moistureMul = lerp(0.85, 0.38, k);
      this.windSpeed = lerp(9, 17, k);
      if ((this.extremeT * 2 | 0) !== ((this.extremeT - dt) * 2 | 0)) this.recomputeThresholds();
    }

    const n = this.n, t = this.terrain;
    const wdx = Math.cos(this.windDir), wdz = Math.sin(this.windDir);
    const windK = 0.75 + saturate(this.windSpeed / 14) * 1.65; // wind-driven spread multiplier

    // ---- process burning cells, deposit heat, consume fuel
    let burning = 0, totalI = 0;
    const processed = this.activeCount;
    const cap = this.active.length;
    for (let a = 0; a < processed; a++) {
      const idx = (this.activeHead + a) % cap;
      const i = this.active[idx];
      if (this.state[i] !== CellState.Burning) { this.inActive[i] = 0; continue; }
      const ft = t.fuelType[i] as 1 | 2 | 3 | 4 | 5;
      if (ft === 5) { this.state[i] = CellState.Burned; this.inActive[i] = 0; continue; }
      const p = FUEL_PARAMS[ft];
      burning++;

      const m = this.cellMoisture(i);
      const rate = p.burnRate * (1 - m * 0.45) * (0.85 + 0.3 * saturate(this.windSpeed / 12));
      const consumed = rate * dt;
      const prevFuel = this.fuel[i];
      this.fuel[i] = Math.max(0, prevFuel - consumed);
      this.burnT[i] += dt;

      // intensity ramps in, falls with fuel exhaustion
      const supply = this.fuel[i] / Math.max(0.001, p.cap * t.fuelLoad[i]);
      const ramp = saturate(this.burnT[i] / 1.4);
      const crownBoost = this.cellCrown(i) ? 2.1 : 1;
      const I = ramp * saturate(supply * 1.6) * crownBoost;
      this.intensity[i] = I;
      totalI += I;

      // ---- heat kernel: deposit into neighbourhood, biased by wind + slope
      const gx = i % n, gz = (i / n) | 0;
      const w = this.windAt(gx, gz);
      const wSpeed = w.s;
      for (let dz = -2; dz <= 2; dz++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dz === 0) continue;
          const nx = gx + dx, nz = gz + dz;
          if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
          const j = nz * n + nx;
          if (this.state[j] !== CellState.Unburned || this.fuel[j] <= 0) continue;
          const dist = Math.hypot(dx, dz);
          // wind alignment: heat pushed downwind
          const dirLen = dist || 1;
          const align = (dx / dirLen) * w.x + (dz / dirLen) * w.z;
          const windPush = 1 + saturate(align) * (wSpeed / 7) * windK * 3.4 - saturate(-align) * 0.62;
          // slope: uphill spread strongly favoured
          const slopeF = t.slopeFactor(i, dx / dirLen, dz / dirLen);
          const val = p.heat * I * dt * 260 * windPush * slopeF / (1 + dist * dist * 1.35);
          this.coolLazy(j);
          this.temp[j] += val;
        }
      }

      // ---- ember lofting from intense cells (crown fires loft most)
      if (I > 0.45 && this.embers.length < this.cfg.emberPool) {
        const loftP = (crownBoost > 1 ? 0.09 : 0.016) * I * dt * saturate(wSpeed / 6) * (this.extreme ? lerp(1, 2.2, saturate(this.extremeT / 210)) : 1);
        if (this.rng() < loftP) this.spawnEmber(gx, gz, I, crownBoost > 1);
      }

      // ---- fuel exhaustion / burnout
      if (this.fuel[i] <= 0.001) {
        this.state[i] = CellState.Smolder;
        this.smolderT[i] = 6 + this.rng() * 22 * (p.heat);
        this.intensity[i] = 0;
        this.scorch[i] = 1;
        this.burnedCells++;
        this.inActive[i] = 0; // will smoulder separately
        // Register it, or the smolder-decay pass below has nothing to walk and
        // the cell stays Smolder forever: burnt ground kept a live ember glow
        // for the rest of the run and never reached Burned.
        this.smolderList.push(i);
      }
    }
    // compact the ring: requeue still-burning cells
    {
      const keep: number[] = [];
      const processed2 = this.activeCount;
      for (let a = 0; a < processed2; a++) {
        const idx = (this.activeHead + a) % cap;
        const i = this.active[idx];
        if (this.state[i] === CellState.Burning) keep.push(i); else this.inActive[i] = 0;
      }
      this.activeCount = 0; this.activeHead = 0;
      for (const i of keep) { this.active[this.activeCount++] = i; this.inActive[i] = 1; }
    }

    // ---- ignition pass: cells whose accumulated heat crossed threshold
    // (iterate the warm frontier discovered during deposition — cheap scan of
    //  active cells' neighbourhoods was already done; here we scan a decimated
    //  full grid to catch everything while keeping cost bounded)
    const stride = 1;
    for (let gz = 0; gz < n; gz += stride) {
      for (let gx = 0; gx < n; gx += stride) {
        const i = gz * n + gx;
        if (this.state[i] !== CellState.Unburned) continue;
        if (this.temp[i] <= 0.001) continue;
        this.coolLazy(i);
        if (this.temp[i] >= this.igniteThreshold[i]) {
          this.igniteCell(i);
        }
      }
    }

    // ---- smolder decay
    for (let a = 0; a < this.smolderList.length; a++) {
      const i = this.smolderList[a];
      this.smolderT[i] -= dt;
      if (this.smolderT[i] <= 0) { this.state[i] = CellState.Burned; }
    }
    if (this.smolderList.length > 0 && (this.smolderScan & 15) === 0) {
      this.smolderList = this.smolderList.filter((i) => this.state[i] === CellState.Smolder);
    }
    this.smolderScan++;

    // ---- embers: advect, cool, land
    this.updateEmbers(dt, wdx, wdz);

    // ---- trees
    this.updateTrees(dt);

    // stats
    this.burningCells = burning;
    this.totalIntensity = totalI;
    let crown = 0, burningTrees = 0;
    for (let ti = 0; ti < this.treeCount; ti++) {
      const s = this.trees.state[ti];
      if (s === 4) crown++;
      if (s === 3 || s === 4) burningTrees++;
    }
    this.crownFraction = this.treeCount ? crown / this.treeCount : 0;
    this.treesBurning = burningTrees;
  }

  private smolderList: number[] = [];
  private smolderScan = 0;

  private cellCrown(i: number): boolean {
    const head = this.cellTreeHead ? this.cellTreeHead[i] : -1;
    for (let ti = head; ti >= 0; ti = this.treeNext[ti]) {
      if (this.trees.state[ti] === 4) return true;
    }
    return false;
  }

  private igniteCell(i: number) {
    this.state[i] = CellState.Burning;
    this.burnT[i] = 0;
    this.temp[i] = 0;
    const ft = this.terrain.fuelType[i] as 1 | 2 | 3 | 4;
    const p = FUEL_PARAMS[ft];
    this.burnDur[i] = p.cap / p.burnRate * (0.7 + 0.6 * this.rng()) / Math.max(0.2, this.terrain.fuelLoad[i]);
    if (!this.inActive[i]) {
      if (this.activeCount < this.active.length) {
        this.active[this.activeCount++] = i;
        this.inActive[i] = 1;
      }
    }
    // ignite trees on this cell with per-tree heat-lag
    if (this.trees) {
      for (let ti = this.cellTreeHead[i]; ti >= 0; ti = this.treeNext[ti]) {
        if (this.trees.state[ti] === 0) {
          this.trees.state[ti] = 1; // heated
          this.trees.timer[ti] = 0;
        }
      }
    }
  }

  private coolLazy(i: number) {
    // exponential cooling since last touch
    const dt = this.time - this.lastTick[i];
    if (dt > 0.05) {
      this.temp[i] *= Math.exp(-dt * 0.55);
      this.lastTick[i] = this.time;
    }
  }

  private spawnEmber(gx: number, gz: number, intensity: number, crown: boolean) {
    const t = this.terrain;
    const i = gz * this.n + gx;
    const wx = (gx / this.n - 0.5) * this.cfg.worldSize + (this.rng() - 0.5) * 3;
    const wz = (gz / this.n - 0.5) * this.cfg.worldSize + (this.rng() - 0.5) * 3;
    const wy = t.height[i] + (crown ? 9 + this.rng() * 8 : 0.5 + this.rng() * 2);
    const w = this.windAt(gx, gz);
    const up = 5 + this.rng() * 7 + (crown ? 6 : 0);
    this.embers.push({
      x: wx, y: wy, z: wz,
      vx: w.x * w.s * (0.8 + this.rng() * 0.7) + (this.rng() - 0.5) * 3,
      vy: up,
      vz: w.z * w.s * (0.8 + this.rng() * 0.7) + (this.rng() - 0.5) * 3,
      life: 0, heat: 1, size: 0.06 + this.rng() * 0.12 + (crown ? 0.05 : 0),
      state: 0,
    });
  }

  private updateEmbers(dt: number, wdx: number, wdz: number) {
    const t = this.terrain, n = this.n;
    const drag = Math.exp(-dt * 0.7);
    for (let k = this.embers.length - 1; k >= 0; k--) {
      const e = this.embers[k];
      e.life += dt;
      // wind + turbulence + buoyancy fading as heat is lost
      const w = this.windAtWorld(e.x, e.z);
      const turb = 1.6;
      e.vx += (w.x * w.s * 1.15 - e.vx) * dt * 0.8 + (this.rng() - 0.5) * turb;
      e.vz += (w.z * w.s * 1.15 - e.vz) * dt * 0.8 + (this.rng() - 0.5) * turb;
      const buoy = e.heat * e.heat * (11 - saturate(e.life / 10) * 8); // buoyancy vanishes as ember cools
      e.vy += (buoy - 9.81 * 0.30) * dt; // light ember, high drag: falls slowly
      if (e.vy < -3.2) e.vy = -3.2;      // tumbling terminal velocity
      e.vy *= drag;
      e.vx *= drag; e.vz *= drag;
      e.x += e.vx * dt; e.y += e.vy * dt; e.z += e.vz * dt;
      e.heat = Math.max(0, 1 - e.life / (16 + this.windSpeed * 1.4 + e.size * 40));
      const gy = t.heightAt(clamp(e.x / this.cfg.worldSize + 0.5, 0, 0.999), clamp(e.z / this.cfg.worldSize + 0.5, 0, 0.999));
      const outside = Math.abs(e.x) > this.cfg.worldSize * 0.5 || Math.abs(e.z) > this.cfg.worldSize * 0.5;
      if (e.y <= gy + 0.05 || outside) {
        // landing: does it ignite?
        this.emberLandings++;
        if (!outside) {
          const gx = clamp(Math.floor((e.x / this.cfg.worldSize + 0.5) * n), 0, n - 1);
          const gz = clamp(Math.floor((e.z / this.cfg.worldSize + 0.5) * n), 0, n - 1);
          const i = gz * n + gx;
          const dry = saturate(1 - this.cellMoisture(i));
          const p = this.spotOverrideNext ? 1 : saturate(e.heat * Math.pow(dry, 1.5) * 1.1);
          if (this.state[i] === CellState.Unburned && this.fuel[i] > 0.15 && this.rng() < p) {
            this.temp[i] = this.igniteThreshold[i] * 1.15;
            this.lastTick[i] = this.time;
            this.spotFires++;
            this.events.push({ type: 'spotFire', x: e.x, z: e.z });
            if (this.spotOverrideNext) this.spotOverrideNext = false; // armed until a spot ignites
          }
        }
        this.embers.splice(k, 1);
        continue;
      }
      if (e.heat <= 0) this.embers.splice(k, 1);
    }
  }

  /** test hook: force next ember landing to ignite */
  forceNextSpot() { this.spotOverrideNext = true; }

  private updateTrees(dt: number) {
    const trees = this.trees;
    let collapses = 0;
    for (let ti = 0; ti < this.treeCount; ti++) {
      const s = trees.state[ti];
      if (s === 0 || s >= 5) {
        // smoldering char: slow timer to extinguish
        if (s === 6) {
          trees.timer[ti] -= dt;
          if (trees.timer[ti] <= 0) trees.state[ti] = 5;
        }
        continue;
      }
      trees.timer[ti] += dt;
      const ci = this.treeCell[ti];
      const cellBurning = this.state[ci] === CellState.Burning;
      const cellI = this.intensity[ci];
      const m = trees.moisture[ti];
      const dead = trees.dead[ti] === 1;
      switch (s) {
        case 1: { // heated — needs sustained heat to start smoking
          const need = dead ? 1.2 : 2.6 + m * 5.5;
          if (cellBurning && cellI > 0.25 && trees.timer[ti] > need) {
            trees.state[ti] = 2; trees.timer[ti] = 0;
          } else if (!cellBurning && trees.timer[ti] > 6) {
            trees.state[ti] = 0; trees.timer[ti] = 0; // cooled back
          }
          break;
        }
        case 2: { // smoking → ground fire
          if (trees.timer[ti] > (dead ? 1.0 : 2.2 + m * 2)) {
            trees.state[ti] = 3; trees.timer[ti] = 0;
            this.events.push({ type: 'treeIgnite', x: ti, z: 0, y: 0, tree: ti });
          }
          break;
        }
        case 3: { // ground fire → crown after trunk involvement
          const need = dead ? 2.5 : 5 + m * 7 - saturate(this.windSpeed / 14) * 2.5;
          if (trees.timer[ti] > need && this.rng() < dt * 0.5) {
            trees.state[ti] = 4; trees.timer[ti] = 0;
            this.events.push({ type: 'crownFire', x: ti, z: 0, y: 0, tree: ti });
            // crown fire hammers the neighbourhood — canopy-level radiant spread
            this.crownBurst(ci);
          } else if (trees.timer[ti] > 40) {
            trees.state[ti] = 5; trees.timer[ti] = 0; // burned out without crowning
            this.treesBurned++;
          }
          break;
        }
        case 4: { // crown fire — violent, then char
          if (trees.timer[ti] > 14 + this.rng() * 8) {
            trees.state[ti] = 5; trees.timer[ti] = 0;
            this.treesBurned++;
            // collapse chance
            if (this.rng() < 0.18) {
              trees.state[ti] = 7;
              collapses++;
              this.events.push({ type: 'collapse', x: ti, z: 0, y: 0, tree: ti });
            }
          }
          break;
        }
      }
      if (s === 5 && this.state[ci] !== CellState.Burning) {
        // charred trees smolder a while
        trees.state[ti] = 6; trees.timer[ti] = 20 + this.rng() * 30;
      }
    }
    this.collapses += collapses;
    // flush events with world positions filled by owner (renderer holds positions)
  }

  private crownBurst(ci: number) {
    // violent radiative spread to nearby tree cells, strongly wind-aligned
    const n = this.n;
    const gx = ci % n, gz = (ci / n) | 0;
    const w = this.windAt(gx, gz);
    const R = 3 + Math.round(saturate(this.windSpeed / 12) * 3);
    for (let dz = -R; dz <= R; dz++) {
      for (let dx = -R; dx <= R; dx++) {
        const d = Math.hypot(dx, dz);
        if (d < 0.5 || d > R) continue;
        const nx = gx + dx, nz = gz + dz;
        if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
        const j = nz * n + nx;
        if (this.state[j] !== CellState.Unburned) continue;
        const align = saturate((dx / d) * w.x + (dz / d) * w.z);
        const sf = this.terrain.slopeFactor(j, dx / d, dz / d);
        this.coolLazy(j);
        this.temp[j] += (70 + 220 * align * saturate(w.s / 8)) * sf / (1 + d * 0.7) * (this.terrain.fuelType[j] === FuelType.Tree ? 1.35 : 0.8);
      }
    }
  }

  // -------------------------------------------------------------- textures
  /** pack state into an RGBA8 texture for GPU consumption */
  packFireTexture(data: Uint8Array) {
    const S = this.S;
    for (let i = 0; i < S; i++) {
      const st = this.state[i];
      let r = 0, g = 0, b = 0;
      if (st === CellState.Burning) {
        r = clamp(this.intensity[i] * 255, 0, 255);
        g = clamp(this.burnT[i] / 8 * 255, 0, 255);
      } else if (st === CellState.Smolder) {
        b = clamp(saturate(this.smolderT[i] / 20) * 200, 0, 255);
        g = 40;
      } else if (st === CellState.Burned) {
        g = 25;
      }
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = clamp(this.scorch[i] * 255, 0, 255);
    }
  }

  // ---------------------------------------------------------------- testing
  selfTest(): { ok: boolean; details: string[] } {
    const details: string[] = [];
    let ok = true;
    // Wind steering, terrain-cancelled: identical multi-point ignition under
    // wind +x vs wind -x. For each ignition point measure max burned reach
    // along +x; the +x-wind run must reach further east (and vice versa).
    const run = (dir: number, moist: number, seconds: number) => {
      const sim = new FireSim(this.cfg, this.terrain, 99);
      sim.moistureMul = moist;
      sim.windDir = dir; sim.windSpeed = 10;
      sim.recomputeThresholds();
      const n = sim.n;
      const pts = [[0.32, 0.32], [0.68, 0.32], [0.5, 0.5], [0.32, 0.68], [0.68, 0.68]];
      for (const [fx, fz] of pts) {
        const gx = (n * fx) | 0, gz = (n * fz) | 0;
        const i = gz * n + gx;
        if (sim.state[i] === CellState.Unburned && sim.fuel[i] > 0) {
          sim.temp[i] = sim.igniteThreshold[i] * 1.5;
          sim.lastTick[i] = sim.time;
        }
      }
      sim.fastForward(seconds);
      const reach = pts.map(([fx, fz]) => {
        const px = n * fx, pz = n * fz;
        let east = 0, west = 0;
        for (let gz = 0; gz < n; gz++) {
          for (let gx = 0; gx < n; gx++) {
            const i = gz * n + gx;
            if (sim.state[i] === CellState.Unburned) continue;
            const ddx = gx - px, ddz = gz - pz;
            if (ddx * ddx + ddz * ddz > 30 * 30) continue;
            if (ddx > east) east = ddx;
            if (-ddx > west) west = -ddx;
          }
        }
        return { east, west };
      });
      let cnt = 0;
      for (let i = 0; i < sim.S; i++) if (sim.state[i] !== CellState.Unburned) cnt++;
      return { reach, cnt };
    };
    const a = run(0, 0.7, 26);        // wind +x
    const b = run(Math.PI, 0.7, 26);  // wind -x
    // steering signal = lean(+x wind) - lean(-x wind) = Δeast + Δwest;
    // terrain bias cancels because both runs share identical ignition + fuel.
    let dE = 0, dW = 0, k = 0;
    for (let p = 0; p < a.reach.length; p++) {
      dE += a.reach[p].east - b.reach[p].east;
      dW += b.reach[p].west - a.reach[p].west;
      k++;
    }
    dE /= k; dW /= k;
    const steer = dE + dW;
    details.push(`wind steering: Δeast ${dE.toFixed(1)} + Δwest ${dW.toFixed(1)} = ${steer.toFixed(1)} cells of extra downwind reach in 26 s (burned ${a.cnt}/${b.cnt})`);
    if (!(steer > 5)) {
      ok = false; details.push('FAIL: wind did not steer the fire front');
    }
    // moisture slows spread
    const dry = run(0, 0.45, 26), wet = run(0, 1.35, 26);
    details.push(`moisture: dry ${dry.cnt} cells vs wet ${wet.cnt} cells`);
    if (!(dry.cnt > wet.cnt * 1.25)) { ok = false; details.push('FAIL: moisture did not slow spread'); }
    return { ok, details };
  }
}
