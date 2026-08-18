import * as THREE from 'three';
import { saturate, clamp } from '../config';

// ---------------------------------------------------------------------------
// GPU particle batches with CPU-side pools. One draw call per system.
// Custom attributes uploaded once per frame via bufferSubData of the live
// prefix only.
// ---------------------------------------------------------------------------

export class ParticleBatch {
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  mat: THREE.ShaderMaterial;
  capacity: number;
  count = 0;

  // interleaved attribute arrays (sized to capacity)
  aPos: Float32Array;
  aData: Float32Array;
  aAux: Float32Array;
  private posBuf: THREE.InstancedBufferAttribute;
  private dataBuf: THREE.InstancedBufferAttribute;
  private auxBuf: THREE.InstancedBufferAttribute;

  constructor(capacity: number, vertShader: string, fragShader: string, baseQuad: THREE.BufferGeometry, uniforms: Record<string, THREE.IUniform>, blending: THREE.Blending, depthWrite: boolean) {
    this.capacity = capacity;
    const g = new THREE.InstancedBufferGeometry();
    // instanced quad: position.xy in -0.5..0.5, one instance per particle
    g.index = baseQuad.index;
    g.setAttribute('position', baseQuad.getAttribute('position'));
    this.aPos = new Float32Array(capacity * 3);
    this.aData = new Float32Array(capacity * 4);
    this.aAux = new Float32Array(capacity * 4);
    this.posBuf = new THREE.InstancedBufferAttribute(this.aPos, 3).setUsage(THREE.DynamicDrawUsage);
    this.dataBuf = new THREE.InstancedBufferAttribute(this.aData, 4).setUsage(THREE.DynamicDrawUsage);
    this.auxBuf = new THREE.InstancedBufferAttribute(this.aAux, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPos', this.posBuf);
    g.setAttribute('aData', this.dataBuf);
    g.setAttribute('aAux', this.auxBuf);
    g.instanceCount = 0;
    this.geo = g;

    this.mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: vertShader, fragmentShader: fragShader,
      transparent: true, blending, depthWrite, depthTest: true,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    (this.mesh as any).isParticleBatch = true;
  }

  /** mark live prefix + upload */
  flush(cameraPos: THREE.Vector3) {
    void cameraPos;
    const n = this.count;
    (this.geo as THREE.InstancedBufferGeometry).instanceCount = n;
    this.posBuf.needsUpdate = true;
    this.dataBuf.needsUpdate = true;
    this.auxBuf.needsUpdate = true;
    this.posBuf.updateRanges = [{ start: 0, count: n * 3 }];
    this.dataBuf.updateRanges = [{ start: 0, count: n * 4 }];
    this.auxBuf.updateRanges = [{ start: 0, count: n * 4 }];
  }

  dispose() {
    this.geo.dispose();
    this.mat.dispose();
  }
}

export function makeFlameQuad(): THREE.BufferGeometry {
  // One vertical plane. FLAME_VERT cylindrically billboards this toward the camera.
  // Unlike crossed quads, there is no axial overlap for HDR/bloom to turn into a white spear.
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([
    -0.5, -0.5, 0,   0.5, -0.5, 0,   0.5, 0.5, 0,
    -0.5, -0.5, 0,   0.5,  0.5, 0,  -0.5, 0.5, 0,
  ], 3));
  g.setIndex([0, 1, 2, 3, 4, 5]);
  return g;
}

/** one quad in the XY plane, -0.5..0.5 — for camera-facing billboards */
export function makeSingleQuad(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([
    -0.5, -0.5, 0,   0.5, -0.5, 0,   0.5, 0.5, 0,
    -0.5, -0.5, 0,   0.5, 0.5, 0,   -0.5, 0.5, 0,
  ], 3));
  g.setIndex([0, 1, 2, 3, 4, 5]);
  return g;
}

export function makeQuad(): THREE.BufferGeometry {
  // crossed quad pair (X shape): two quads at 90°, positions -0.5..0.5 (xy), indexed.
  // Gives flames/smoke volume from any view direction.
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([
    // quad A
    -0.5, -0.5, 0,   0.5, -0.5, 0,   0.5, 0.5, 0,
    -0.5, -0.5, 0,   0.5, 0.5, 0,  -0.5, 0.5, 0,
    // quad B (rotated 90° about Y)
     0, -0.5, -0.5,  0, -0.5, 0.5,  0, 0.5, 0.5,
     0, -0.5, -0.5,  0,  0.5, 0.5,  0, 0.5, -0.5,
  ], 3));
  g.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  return g;
}

// ---------------------------------------------------------------------------
// Smoke kinematics — CPU side pool with buoyancy, wind advection, expansion,
// vortex roll-up. Positions written into a ParticleBatch each frame.
// ---------------------------------------------------------------------------

export interface SmokeParticle {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  size0: number; size1: number;
  dark: number;       // 0 light .. 1 dark
  opacity: number;
  seed: number;
  alive: boolean;
}

export class SmokePool {
  parts: SmokeParticle[] = [];
  capacity: number;
  private cursor = 0;
  private flowTime = 0;
  constructor(capacity: number) {
    this.capacity = capacity;
    for (let i = 0; i < capacity; i++) {
      this.parts.push({ x: 0, y: -1e9, z: 0, vx: 0, vy: 0, vz: 0, age: 0, life: 1, size0: 1, size1: 2, dark: 0, opacity: 0, seed: Math.random(), alive: false });
    }
  }

  spawn(x: number, y: number, z: number, vx: number, vy: number, vz: number, size0: number, size1: number, life: number, dark: number, opacity: number): SmokeParticle | null {
    // find a dead slot near cursor (ring)
    for (let k = 0; k < 30; k++) {
      const i = (this.cursor + k) % this.capacity;
      const p = this.parts[i];
      if (!p.alive) {
        this.cursor = (i + 1) % this.capacity;
        p.x = x; p.y = y; p.z = z;
        p.vx = vx; p.vy = vy; p.vz = vz;
        p.age = 0; p.life = life;
        p.size0 = size0; p.size1 = size1;
        p.dark = dark; p.opacity = opacity;
        p.seed = Math.random();
        p.alive = true;
        return p;
      }
    }
    return null;
  }

  update(dt: number, windAt: (x: number, z: number) => { x: number; z: number; s: number }, windSpeed: number, fireLights: Float32Array) {
    this.flowTime += dt;
    const n = this.capacity;
    for (let i = 0; i < n; i++) {
      const p = this.parts[i];
      if (!p.alive) continue;
      p.age += dt;
      if (p.age >= p.life) { p.alive = false; continue; }
      const t = p.age / p.life;
      // wind advection toward local wind
      const w = windAt(p.x, p.z);
      const windPull = 0.35 + 0.25 * windSpeed / 10;
      p.vx += (w.x * w.s * 1.05 - p.vx) * dt * windPull;
      p.vz += (w.z * w.s * 1.05 - p.vz) * dt * windPull;
      // buoyancy decays with age, plume rise slows (strong column while young)
      const buoy = (2.6 - t * 1.5) * (2.6 + 0.13 * windSpeed);
      p.vy += (buoy - p.vy) * dt * 0.5;
      // Wind-aligned rolling cells: neighboring particles share a crosswind/height
      // phase, so visible mid-life billows overturn instead of forming a flat slab.
      const ft = this.flowTime;
      const wl = Math.hypot(w.x, w.z) || 1;
      const crossX = -w.z / wl, crossZ = w.x / wl;
      const crossCoord = p.x * crossX + p.z * crossZ;
      const phaseA = crossCoord * 0.105 + p.y * 0.082 + ft * 0.29;
      const phaseB = crossCoord * 0.19 - p.y * 0.135 - ft * 0.21;
      const crossRoll = Math.sin(phaseA) + Math.sin(phaseB) * 0.38;
      const verticalRoll = Math.cos(phaseA) - Math.cos(phaseB) * 0.38;
      const midLife = 0.35 + 0.65 * Math.sin(Math.PI * t);
      const roll = (1.55 + windSpeed * 0.03) * midLife;
      p.vx += crossX * crossRoll * dt * roll;
      p.vz += crossZ * crossRoll * dt * roll;
      p.vy += verticalRoll * dt * roll * 0.62;
      // attraction into fire-column updraft while young & near a light
      if (t < 0.25) {
        for (let L = 0; L < fireLights.length; L += 4) {
          const dx = fireLights[L] - p.x, dz = fireLights[L + 2] - p.z;
          const d2 = dx * dx + dz * dz;
          if (d2 < 900 && d2 > 4) {
            const pull = 2.2 / Math.sqrt(d2);
            p.vx += dx * pull * dt * 1.2;
            p.vz += dz * pull * dt * 1.2;
            p.vy += dt * 0.8;
          }
        }
      }
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
    }
  }

  /** write into batch arrays — soft depth-sorted? skipped: additive-ish premultiplied sorting unnecessary */
  writeTo(batch: ParticleBatch, camPos: THREE.Vector3) {
    let n = 0;
    const pos = batch.aPos, data = batch.aData, aux = batch.aAux;
    const cap = batch.capacity;
    for (let i = 0; i < this.capacity && n < cap; i++) {
      const p = this.parts[i];
      if (!p.alive) continue;
      const t = p.age / p.life;
      // distance cull for very far smoke at ground cam
      pos[n * 3] = p.x; pos[n * 3 + 1] = p.y; pos[n * 3 + 2] = p.z;
      const size = p.size0 + (p.size1 - p.size0) * Math.pow(t, 0.62);
      data[n * 4] = size;
      data[n * 4 + 1] = p.seed;
      data[n * 4 + 2] = 0;
      data[n * 4 + 3] = 0;
      // fade in fast, fade out slow; opacity falls as it expands
      const fade = Math.min(1, p.age / 0.8) * (1 - smooth01(t));
      aux[n * 4] = p.age;
      aux[n * 4 + 1] = p.seed;
      aux[n * 4 + 2] = p.dark;
      aux[n * 4 + 3] = p.opacity * fade;
      n++;
    }
    batch.count = n;
  }
}

function smooth01(t: number) { return t * t * (3 - 2 * t); }

// ---------------------------------------------------------------------------
// Flame tongues.
//
// Fire is built from things that are BORN, flare and die — but the tongue
// QUADS themselves stay anchored to the fuel. An earlier version gave every
// tongue buoyant rise, which translated the whole sprite upward: half-metre
// grass flames left the ground within a couple of frames and hovered as
// translucent sheets. The rising motion of fire lives INSIDE the quad — the
// fragment shader scrolls its noise downward in uv so licks stream upward —
// while the quad sits rooted where the fuel is. Churn comes from birth/death,
// per-tongue growth envelopes and wind lean, not from floating geometry.
//
// Kinds: 0 grass  1 bush  2 tree-surface  3 crown  4 coal-bed disc
//        5 detached lick — the ONLY kind that translates: it rides the
//        convection column upward, cools, and hands off visually to the smoke.
// ---------------------------------------------------------------------------

export interface FlameParticle {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  h0: number; w0: number;     // birth height / width (metres)
  seed: number;
  kind: number;               // 0 grass 1 bush 2 tree 3 crown 4 base-glow
  intensity: number;
  alive: boolean;
}

export class FlamePool {
  parts: FlameParticle[] = [];
  capacity: number;
  live = 0;
  private cursor = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    for (let i = 0; i < capacity; i++) {
      this.parts.push({
        x: 0, y: -1e9, z: 0, vx: 0, vy: 0, vz: 0, age: 0, life: 1,
        h0: 1, w0: 1, seed: 0, kind: 0, intensity: 0, alive: false,
      });
    }
  }

  spawn(x: number, y: number, z: number, up: number, h: number, w: number, life: number, seed: number, kind: number, intensity: number): boolean {
    for (let k = 0; k < 24; k++) {
      const i = (this.cursor + k) % this.capacity;
      const p = this.parts[i];
      if (p.alive) continue;
      this.cursor = (i + 1) % this.capacity;
      p.x = x; p.y = y; p.z = z;
      p.vx = 0; p.vy = up; p.vz = 0;
      p.age = 0; p.life = life;
      p.h0 = h; p.w0 = w;
      p.seed = seed; p.kind = kind; p.intensity = intensity;
      p.alive = true;
      return true;
    }
    return false;
  }

  update(dt: number, windAt: (x: number, z: number) => { x: number; z: number; s: number }) {
    let live = 0;
    for (let i = 0; i < this.capacity; i++) {
      const p = this.parts[i];
      if (!p.alive) continue;
      p.age += dt;
      if (p.age >= p.life) { p.alive = false; continue; }
      if (p.kind === 5) {
        // detached lick: buoyant rise, then handed to the wind as it cools
        const t = p.age / p.life;
        const w = windAt(p.x, p.z);
        p.vy += (1.0 - t) * 4.5 * dt;
        p.vy *= Math.exp(-dt * 1.2);
        const shear = (0.6 + 1.8 * t) * dt;
        p.vx += (w.x * w.s * 0.7 - p.vx) * shear;
        p.vz += (w.z * w.s * 0.7 - p.vz) * shear;
        p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      }
      // all other kinds stay anchored: motion lives in the shader's noise scroll
      live++;
    }
    this.live = live;
  }

  /** write live tongues into the batch */
  writeTo(batch: ParticleBatch, camPos: THREE.Vector3, time: number) {
    let n = 0;
    const pos = batch.aPos, data = batch.aData, aux = batch.aAux;
    const cap = batch.capacity;
    for (let i = 0; i < this.capacity && n < cap; i++) {
      const p = this.parts[i];
      if (!p.alive) continue;
      const t = p.age / p.life;
      let h = p.h0, wid = p.w0, fade: number, lean: number;
      if (p.kind === 4) {
        // coal-bed disc: slow swell, long dissolve
        fade = Math.min(1, p.age / 0.3) * (1 - smooth01(Math.max(0, (t - 0.5) / 0.5)));
        wid = p.w0 * (0.8 + 0.3 * t);
        lean = 0;
      } else if (p.kind === 5) {
        // detached lick necks off and shrinks as it rises
        h = p.h0 * (1 - 0.45 * t);
        wid = p.w0 * (1 - 0.3 * t);
        fade = Math.min(1, p.age / 0.05) * (1 - smooth01(t));
        lean = 1.6;
      } else {
        // anchored tongue: fast attack, sustained gutter, collapsing decay.
        // Height carries the envelope so a dying flame SHRINKS instead of
        // ghosting out at full size.
        const attack = Math.min(1, p.age / (p.life * 0.18));
        const decay = 1 - smooth01(Math.max(0, (t - 0.55) / 0.45));
        const flick = 1 + 0.1 * Math.sin(time * 9.0 + p.seed * 47.0);
        h = p.h0 * (0.3 + 0.7 * attack) * (0.45 + 0.55 * decay) * flick;
        wid = p.w0 * (0.9 + 0.25 * t);
        fade = Math.min(1, p.age / 0.08) * (0.4 + 0.6 * decay);
        lean = p.kind === 3 ? 0.55 : 0.95;
      }
      pos[n * 3] = p.x; pos[n * 3 + 1] = p.y; pos[n * 3 + 2] = p.z;
      data[n * 4] = h;
      data[n * 4 + 1] = wid;
      data[n * 4 + 2] = p.seed;
      data[n * 4 + 3] = Math.min(1, p.intensity * fade);
      aux[n * 4] = p.kind;
      aux[n * 4 + 1] = time - p.age;     // birth time, so the shader can age it
      aux[n * 4 + 2] = lean;
      aux[n * 4 + 3] = t;                // normalised age
      n++;
    }
    batch.count = n;
    void camPos;
  }
}

// ---------------------------------------------------------------------------
// Ember render mirror — reads sim.embers into the ember batch with stretch.
// ---------------------------------------------------------------------------

export function writeEmbers(batch: ParticleBatch, embers: { x: number; y: number; z: number; vx: number; vy: number; vz: number; heat: number; size: number; life: number }[], camPos: THREE.Vector3) {
  let n = 0;
  const pos = batch.aPos, data = batch.aData, aux = batch.aAux;
  const cap = batch.capacity;
  for (const e of embers) {
    if (n >= cap) break;
    pos[n * 3] = e.x; pos[n * 3 + 1] = e.y; pos[n * 3 + 2] = e.z;
    data[n * 4] = e.size;
    data[n * 4 + 1] = saturate(e.heat);
    data[n * 4 + 2] = Math.random();
    data[n * 4 + 3] = clamp(Math.hypot(e.vx, e.vy, e.vz) / 14, 0, 1);
    aux[n * 4] = 0; aux[n * 4 + 1] = 0; aux[n * 4 + 2] = 0; aux[n * 4 + 3] = 1;
    n++;
  }
  batch.count = n;
}
