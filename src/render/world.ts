import * as THREE from 'three';
import { Config, FuelType, FUEL_PARAMS, mulberry32, clamp, saturate, lerp, smoothstep } from '../config';
import { Terrain } from '../sim/terrain';
import { FireSim, CellState } from '../sim/fireSim';
import {
  TREE_VERT, TREE_FRAG, FLAME_VERT, FLAME_FRAG,
  SMOKE_VERT, SMOKE_FRAG, EMBER_VERT, EMBER_FRAG, GRASS_VERT, GRASS_FRAG,
  TERRAIN_DEPTH_VERT, DEPTH_FRAG, TREE_DEPTH_VERT, TREE_DEPTH_FRAG,
  GRASS_DEPTH_VERT, GRASS_DEPTH_FRAG,
} from './shaders';
import {
  BUSH_VERT, BUSH_FRAG, ROCK_VERT, ROCK_FRAG,
  BUSH_DEPTH_VERT, BUSH_DEPTH_FRAG, ROCK_DEPTH_VERT,
} from './shadersBushRock';
import { ParticleBatch, makeQuad, makeFlameQuad, makeSingleQuad, SmokePool, FlamePool, writeEmbers } from './particles';
import {
  buildVegetation, buildTreeGeometry, buildGrassTuftGeometry, buildBushGeometry, buildRockGeometry, VegetationData,
} from './vegetation';
import { CameraRig, CameraModeName, CineEvent, GroundViewScore } from './cameras';
import { makeSharedUniforms, buildTerrainMesh, buildSkyMesh, SharedUniforms } from './builders';
import { PostPipeline } from './post';
import { FireAudio } from '../audio/proceduralAudio';

// ---------------------------------------------------------------------------
// World — scene graph, build, and the frame loop coupling sim → render.
// ---------------------------------------------------------------------------

const MAX_LIGHTS = 8;

// ---- sun shadow map ----
// One 2048^2 depth map over a 220 m ortho box that follows the player camera:
// ~10.7 cm texels, enough for crisp per-tree shadows without a cascade. The
// light camera sits far up-sun with a deep frustum so at sunset elevations
// (sun.y ~ 0.07) hills hundreds of metres up-sun still cast into the box.
const SHADOW_RES = 2048;
const SHADOW_HALF = 110;   // half-extent of the ortho box (m)
const SHADOW_DIST = 600;   // light camera distance from box centre (m)
const SHADOW_FAR = 1800;   // light camera far plane (m)

// Marching-squares edge pairs: 0 top, 1 right, 2 bottom, 3 left.
const TACTICAL_MS: number[][][] = [
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 2], [0, 1]], [[0, 2]], [[3, 2]],
  [[2, 3]], [[0, 2]], [[0, 3], [1, 2]], [[1, 2]], [[1, 3]], [[0, 1]], [[3, 0]], [],
];

function premultiply(mat: THREE.ShaderMaterial) {
  mat.blending = THREE.CustomBlending;
  mat.blendSrc = THREE.OneFactor;
  mat.blendDst = THREE.OneMinusSrcAlphaFactor;
  mat.blendEquation = THREE.AddEquation;
  return mat;
}

export interface TodPreset {
  sunDir: THREE.Vector3;
  sunColor: THREE.Color;
  skyAmbient: THREE.Color;
  groundAmbient: THREE.Color;
  night: number;
  exposure: number;
}

const TOD: Record<string, TodPreset> = {
  afternoon: {
    sunDir: new THREE.Vector3(0.42, 0.74, 0.28).normalize(),
    sunColor: new THREE.Color(2.6, 2.42, 2.15),
    skyAmbient: new THREE.Color(0.40, 0.50, 0.64),
    groundAmbient: new THREE.Color(0.20, 0.17, 0.13),
    night: 0, exposure: 1.0,
  },
  sunset: {
    sunDir: new THREE.Vector3(0.90, 0.07, -0.35).normalize(),
    sunColor: new THREE.Color(2.4, 1.28, 0.62),
    skyAmbient: new THREE.Color(0.29, 0.25, 0.33),
    groundAmbient: new THREE.Color(0.15, 0.11, 0.09),
    night: 0.25, exposure: 1.12,
  },
  night: {
    sunDir: new THREE.Vector3(-0.30, 0.40, -0.56).normalize(),
    sunColor: new THREE.Color(0.16, 0.20, 0.30),
    skyAmbient: new THREE.Color(0.078, 0.094, 0.145),
    groundAmbient: new THREE.Color(0.036, 0.042, 0.064),
    night: 1, exposure: 1.15,
  },
};

export class World {
  cfg: Config;
  terrain: Terrain;
  sim: FireSim;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  rig!: CameraRig;
  audio: FireAudio;
  U: SharedUniforms;
  private post!: PostPipeline;

  // objects
  private terrainMesh!: THREE.Mesh;
  private skyMesh!: THREE.Mesh;
  private treeMesh!: THREE.Mesh;
  private grassMesh!: THREE.Mesh;
  private bushMesh!: THREE.Mesh;
  private rockMesh!: THREE.Mesh;
  veg!: VegetationData;

  // GPU tree mirrors
  private treeStateArr!: Float32Array;
  private treeTimerArr!: Float32Array;
  private treeStateAttr!: THREE.InstancedBufferAttribute;
  private treeTimerAttr!: THREE.InstancedBufferAttribute;
  private treeScaleK = 1.0;

  // particles
  private flames!: ParticleBatch;
  private smoke!: ParticleBatch;
  private embers!: ParticleBatch;
  private smokePool!: SmokePool;
  private flamePool!: FlamePool;
  private quadGeo = makeQuad();
  private billboardGeo = makeSingleQuad();
  private flameQuadGeo = makeFlameQuad();

  // satellite-only scientific overlays
  private tacticalPerimeter!: THREE.Mesh;
  private tacticalWind!: THREE.Mesh;
  private tacticalPerimeterAttr!: THREE.BufferAttribute;
  private tacticalWindAttr!: THREE.BufferAttribute;
  private tacticalPerimeterPos = new Float32Array(32768 * 6 * 3);
  private tacticalWindPos = new Float32Array(100 * 9 * 3);
  private tacticalField!: Float32Array;
  private tacticalT = 1;

  // data
  private fireTex!: THREE.DataTexture;
  private ecoTex!: THREE.DataTexture;
  private fireData!: Uint8Array;

  // fire lights
  private fireLightsData = new Float32Array(MAX_LIGHTS * 4);
  private lightClusterCount = 0;
  private centroid = new THREE.Vector3();
  private hasCentroid = false;
  private centroidDirty = true;

  rigCentroid(): THREE.Vector3 | null { return this.hasCentroid ? this.centroid : null; }
  tacticalStats() {
    return {
      perimeterVertices: this.tacticalPerimeter?.geometry.drawRange.count ?? 0,
      windVertices: this.tacticalWind?.geometry.drawRange.count ?? 0,
      visible: this.tacticalPerimeter?.visible === true && this.tacticalWind?.visible === true,
    };
  }

  /** mean position of all living trees — points the camera into the actual forest */
  forestCentroid(): { x: number; y: number; z: number } {
    const tp = this.veg.treePos;
    let x = 0, y = 0, z = 0, k = 0;
    const step = Math.max(1, Math.floor(tp.length / 4 / 1500));
    for (let i = 0; i < tp.length / 4; i += step) { x += tp[i * 4]; y += tp[i * 4 + 1]; z += tp[i * 4 + 2]; k++; }
    return k ? { x: x / k, y: y / k, z: z / k } : { x: 0, y: 0, z: 0 };
  }

  // events / cinematic feed
  private eventQueue: CineEvent[] = [];
  private eventsFill: CineEvent[] = [];

  // lightning
  private lightningT = -1;
  private lightningPos = new THREE.Vector3();
  private lightningMesh: THREE.Line | null = null;

  // smoke shadow cam
  private smokeShadowCam = new THREE.OrthographicCamera(-260, 260, 260, -260, 1, 800);
  private smokeShadowT = 0;

  // sun shadow pass (depth map from an ortho light camera; see renderShadowPass)
  private shadowRT: THREE.WebGLRenderTarget | null = null;
  private shadowCam = new THREE.OrthographicCamera(-SHADOW_HALF, SHADOW_HALF, SHADOW_HALF, -SHADOW_HALF, 0.5, SHADOW_FAR);
  private shadowScene = new THREE.Scene();
  private shadowTmpC = new THREE.Vector3();
  private shadowTmpX = new THREE.Vector3();
  private shadowTmpY = new THREE.Vector3();
  private shadowTmpF = new THREE.Vector3();

  // ash
  private ashParts: { x: number; y: number; z: number; vx: number; vy: number; vz: number; life: number; maxLife: number; seed: number }[] = [];
  private ashBatch!: ParticleBatch;

  // state
  todName = 'afternoon';
  private exposure = 1;
  private targetExposure = 1;
  private heatHaze = 0;
  private windVec = new THREE.Vector3();
  private time = 0;
  private clock = new THREE.Clock();
  private raf = 0;
  private disposed = false;
  private inputBuilt = false;
  private keys: Record<string, boolean> = {};
  fps = 60;
  private fpsT = 0;
  private fpsN = 0;
  /** Seeded RNG for presentation-layer jitter (smoke, ash, lightning bolts).
   *  The sim keeps its own stream; this one exists so that a fixed seed really
   *  does reproduce a frame, which SPEC.md claims for testmode. */
  private rand: () => number = mulberry32(12345);
  testmode: boolean;
  _pendingDensity = 1;
  private pointer: { x: number; y: number; down: boolean; button: number } | null = null;
  private preset: TodPreset = TOD.afternoon;

  // intro
  intro = {
    active: true, t: 0,
    strikeT: 8, igniteT: 11, pullEndT: 32,
    strikePos: null as THREE.Vector3 | null,
    ignited: false, done: false,
  };

  onStats: ((s: Record<string, number | string>) => void) | null = null;
  onIntroDone: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement, cfg: Config, testmode = false) {
    this.testmode = testmode;
    this.cfg = cfg;
    this.rand = mulberry32(cfg.seed * 131 + 17);
    this.terrain = new Terrain(cfg);
    this.sim = new FireSim(cfg, this.terrain, cfg.seed);
    this.renderer = new THREE.WebGLRenderer({
      canvas, antialias: false, powerPreference: 'high-performance', stencil: false, alpha: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.6));
    this.renderer.autoClear = false;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(55, 1, 0.1, 6000);
    this.U = makeSharedUniforms(cfg);
    this.audio = new FireAudio();
    if (testmode) {
      this.intro.strikeT = 1.0; this.intro.igniteT = 2.0; this.intro.pullEndT = 6;
    }
  }

  // ============================================================= BUILD ====
  build(density = 1) {
    this.disposed = false;
    const cfg = this.cfg;
    const t = this.buildTerrainAndSky();
    this.terrainMesh = t.mesh; this.fireTex = t.fireTex; this.ecoTex = t.ecoTex; this.fireData = t.fireData;
    this.scene.add(this.terrainMesh, this.skyMesh);

    this.veg = buildVegetation(cfg, this.terrain, density);
    this.sim.attachTrees(this.veg.treePos, this.veg.treeCount, this.veg.treeSpecies, this.veg.treeDead, this.veg.treeMoist);
    this.buildTreeMeshes();
    this.buildGrassMesh();
    this.buildBushMesh();
    this.buildRockMesh();
    this.buildParticleSystems();
    this.buildTacticalOverlay();
    this.buildShadowPass();
    this.post = new PostPipeline(this.U.uNoiseTex.value);
    if (!this.inputBuilt) {
      this.buildInput();
      this.inputBuilt = true;
    }
    this.rig = new CameraRig(
      this.camera, cfg.worldSize,
      (x, z) => this.heightAtWorld(x, z),
      (x, z, radius) => {
        const p = this.veg.treePos;
        const r2 = radius * radius;
        for (let i = 0; i < this.sim.treeCount; i++) {
          const dx = p[i * 4] - x, dz = p[i * 4 + 2] - z;
          if (dx * dx + dz * dz < r2) return false;
        }
        return true;
      },
      (x, y, z, tx, tz) => this.scoreGroundView(x, y, z, tx, tz),
      (x, z) => this.sim.windAtWorld(x, z),
      this.fireLightsData,
      () => this.lightClusterCount,
      () => this.eventQueue,
      () => (this.hasCentroid ? this.centroid : null),
    );
    this.sim.onEvent = (e) => this.handleSimEvent(e);
    this.applyTod('afternoon');
    this.resize();
    this.clock.start();
    this.loop();
  }

  private buildTerrainAndSky() {
    const r = buildTerrainMesh(this.cfg, this.terrain, this.U);
    this.skyMesh = buildSkyMesh(this.U);
    this.U.uFireTex.value = r.fireTex;
    this.U.uMoistureTex.value = r.ecoTex;
    return r;
  }

  heightAtWorld(x: number, z: number): number {
    return this.terrain.heightAt(clamp(x / this.cfg.worldSize + 0.5, 0, 0.9999), clamp(z / this.cfg.worldSize + 0.5, 0, 0.9999));
  }

  /** Projected firefighter-shot visibility through terrain and foliage crowns. */
  private scoreGroundView(ex: number, ey: number, ez: number, fx: number, fz: number): GroundViewScore {
    const p = this.veg.treePos;
    const species = this.veg.treeSpecies;
    const states = this.sim.trees.state;
    const vx = fx - ex, vz = fz - ez;
    const focusDist = Math.hypot(vx, vz) || 1;
    const nx = vx / focusDist, nz = vz / focusDist;
    const px = -nz, pz = nx;
    const focusGround = this.heightAtWorld(fx, fz);
    const colOffsets = [-24, -12, 0, 12, 24];
    const colWeights = [0.10, 0.20, 0.40, 0.20, 0.10];
    const rowHeights = [6, 20, 38];
    const rowWeights = [0.25, 0.45, 0.30];

    // Clearing, forest-edge and projected-trunk metrics are shared by all 15 rays.
    let nearest = Infinity, nearestAhead = Infinity, nearestBehind = Infinity;
    let trunkDominance = 0;
    const lookSlope = 4 / 80;
    const invLook = 1 / Math.sqrt(1 + lookSlope * lookSlope);
    const fwdX = nx * invLook, fwdY = lookSlope * invLook, fwdZ = nz * invLook;
    const rightX = -nz, rightZ = nx;
    const upX = -nx * lookSlope * invLook, upY = invLook, upZ = -nz * lookSlope * invLook;
    const tanHalfY = Math.tan(THREE.MathUtils.degToRad(this.camera.fov * 0.5));
    const tanHalfX = tanHalfY * this.camera.aspect;
    for (let i = 0; i < this.sim.treeCount; i++) {
      const state = states[i];
      const bx = p[i * 4], by = p[i * 4 + 1], bz = p[i * 4 + 2], scale = p[i * 4 + 3];
      const rx = bx - ex, rz = bz - ez;
      const d = Math.hypot(rx, rz);
      const along = rx * nx + rz * nz;
      const lateral = Math.abs(rx * nz - rz * nx);
      if (species[i] !== 3 && state < 5) {
        if (d < nearest) nearest = d;
        if (along > 0 && lateral < 12 + along * 0.08 && d < nearestAhead) nearestAhead = d;
        if (along < 0 && lateral < 14 && d < nearestBehind) nearestBehind = d;
      }

      // Project every upright trunk into normalized viewport coordinates. Maximum
      // dominance catches one foreground pole without punishing many distant trunks.
      if (state === 7 || along <= 2 || along >= focusDist - 10) continue;
      const trunkH = 6.0 * scale;
      const trunkR = 0.38 * scale + 0.08;
      const depth0 = rx * fwdX + (by - ey) * fwdY + rz * fwdZ;
      const depth1 = rx * fwdX + (by + trunkH - ey) * fwdY + rz * fwdZ;
      if (depth0 <= 0.5 || depth1 <= 0.5) continue;
      const x0 = (rx * rightX + rz * rightZ) / (depth0 * tanHalfX);
      const x1 = (rx * rightX + rz * rightZ) / (depth1 * tanHalfX);
      const y0 = (rx * upX + (by - ey) * upY + rz * upZ) / (depth0 * tanHalfY);
      const y1 = (rx * upX + (by + trunkH - ey) * upY + rz * upZ) / (depth1 * tanHalfY);
      const nearDepth = Math.min(depth0, depth1);
      const padX = trunkR / (nearDepth * tanHalfX), padY = trunkR / (nearDepth * tanHalfY);
      const xMin = Math.min(x0, x1) - padX, xMax = Math.max(x0, x1) + padX;
      const yMin = Math.min(y0, y1) - padY, yMax = Math.max(y0, y1) + padY;
      const widthFrac = Math.max(0, Math.min(1, xMax) - Math.max(-1, xMin)) * 0.5;
      const heightFrac = Math.max(0, Math.min(1, yMax) - Math.max(-1, yMin)) * 0.5;
      if (widthFrac > 0 && heightFrac > 0) {
        const centerX = clamp((xMin + xMax) * 0.5, -1, 1);
        const centerWeight = 1 - 0.35 * Math.abs(centerX);
        const dominance = widthFrac * smoothstep(0.30, 0.70, heightFrac) * centerWeight;
        trunkDominance = Math.max(trunkDominance, dominance);
      }
    }

    let visibility = 0;
    let centralSubject = false;
    let centralPlume = false;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 5; col++) {
        const tx = fx + px * colOffsets[col];
        const tz = fz + pz * colOffsets[col];
        const ty = focusGround + rowHeights[row];
        const dx = tx - ex, dy = ty - ey, dz = tz - ez;
        const horizontal = Math.hypot(dx, dz);
        let blocked = false;

        // Terrain LOS from the real human eye; no former +6 m observer-height cheat.
        const terrainSteps = Math.max(2, Math.floor(horizontal / 5));
        for (let s = 1; s < terrainSteps; s++) {
          const t = s / terrainSteps;
          if (t >= 0.92) break;
          const sx = ex + dx * t, sz = ez + dz * t;
          if (this.heightAtWorld(sx, sz) + 0.25 > ey + dy * t) { blocked = true; break; }
        }

        // Segment-vs-ellipsoid crown test. t<0.92 keeps subject-area trees from
        // being mistaken for foreground obstruction.
        if (!blocked) {
          const minX = Math.min(ex, tx), maxX = Math.max(ex, tx);
          const minZ = Math.min(ez, tz), maxZ = Math.max(ez, tz);
          for (let i = 0; i < this.sim.treeCount; i++) {
            const state = states[i];
            // Upright trunks remain opaque after foliage loss. Test an inflated vertical
            // cylinder first so charred trees and snags cannot pass the crown-only scorer.
            // Ignore the last 8% of the ray: trunks inside the fire subject belong in-shot.
            const scale = p[i * 4 + 3];
            const cx = p[i * 4], baseY = p[i * 4 + 1], cz = p[i * 4 + 2];
            if (state !== 7) {
              const denomXZ = dx * dx + dz * dz;
              const trunkT = ((cx - ex) * dx + (cz - ez) * dz) / Math.max(denomXZ, 1e-6);
              if (trunkT > 0.02 && trunkT < 0.92) {
                const hx = ex + dx * trunkT - cx, hz = ez + dz * trunkT - cz;
                const trunkR = 0.32 * scale + 0.14; // base radius + bend/wobble allowance
                const rayY = ey + dy * trunkT;
                if (hx * hx + hz * hz < trunkR * trunkR && rayY > baseY - 0.2 && rayY < baseY + 6.2 * scale) {
                  blocked = true;
                  break;
                }
              }
            }

            if (species[i] === 3 || state >= 5 || state === 4) continue;
            const cr = 2.4 * scale + 0.5;
            if (cx < minX - cr || cx > maxX + cr || cz < minZ - cr || cz > maxZ + cr) continue;
            const ry = 4.4 * scale;
            const cy = p[i * 4 + 1] + 5.2 * scale;
            const ox = (ex - cx) / cr, oy = (ey - cy) / ry, oz = (ez - cz) / cr;
            const qx = dx / cr, qy = dy / ry, qz = dz / cr;
            const A = qx * qx + qy * qy + qz * qz;
            const B = 2 * (ox * qx + oy * qy + oz * qz);
            const C = ox * ox + oy * oy + oz * oz - 1;
            const disc = B * B - 4 * A * C;
            if (disc < 0 || A < 1e-8) continue;
            const root = Math.sqrt(disc);
            const t0 = (-B - root) / (2 * A), t1 = (-B + root) / (2 * A);
            if ((t0 > 0.02 && t0 < 0.92) || (t1 > 0.02 && t1 < 0.92)) { blocked = true; break; }
          }
        }

        if (!blocked) {
          visibility += colWeights[col] * rowWeights[row];
          if (col === 2 && row <= 1) centralSubject = true;
          if (row === 2 && col >= 1 && col <= 3) centralPlume = true;
        }
      }
    }

    const C = smoothstep(5, 15, nearest);
    const E = smoothstep(14, 28, nearestAhead) * (1 - smoothstep(10, 24, nearestBehind));
    const R = clamp(1 - Math.abs(focusDist - 115) / 50, 0, 1);
    const trunkCost = smoothstep(0.018, 0.065, trunkDominance);
    return {
      score: 0.67 * visibility + 0.15 * C + 0.08 * E + 0.10 * R - 0.28 * trunkCost,
      visibility,
      centralSubject,
      centralPlume,
      trunkDominance,
    };
  }

  // ---------------------------------------------------------------- trees
  private buildTreeMeshes() {
    const cfg = this.cfg, U = this.U, veg = this.veg;
    const rng = mulberry32(cfg.seed * 7 + 3);
    // per-species instanced meshes (4 draws), 2 geometry variants each handled by aVariant
    this.treeMeshes = [];
    let stateOffset = 0;
    for (let sp = 0; sp < 4; sp++) {
      const idxs: number[] = [];
      for (let i = 0; i < veg.treeCount; i++) if (veg.treeSpecies[i] === sp) idxs.push(i);
      if (idxs.length === 0) continue;
      const count = idxs.length;
      const base = buildTreeGeometry(sp, rng);
      const geo = new THREE.InstancedBufferGeometry();
      geo.index = base.index;
      geo.setAttribute('position', base.getAttribute('position'));
      geo.setAttribute('normal', base.getAttribute('normal'));
      geo.setAttribute('aPart', base.getAttribute('aPart'));
      geo.setAttribute('aUv', base.getAttribute('aUv'));
      const aTree = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4);
      const aState = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
      const aTimer = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
      const aPhase = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
      // The shaders branch on aSpecies for bark/needle/leaf/snag colouring, but
      // nothing ever supplied it, so every tree in the forest shaded as a pine.
      // It is constant per mesh (one mesh per species), just uploaded per instance.
      const aSpecies = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
      aState.setUsage(THREE.DynamicDrawUsage);
      aTimer.setUsage(THREE.DynamicDrawUsage);
      for (let k = 0; k < count; k++) {
        const i = idxs[k];
        aTree.array[k*4] = veg.treePos[i*4]; aTree.array[k*4+1] = veg.treePos[i*4+1];
        aTree.array[k*4+2] = veg.treePos[i*4+2]; aTree.array[k*4+3] = veg.treePos[i*4+3];
        aPhase.array[k] = (i * 0.61803) % 1;
        aSpecies.array[k] = sp;
        this.treeIndexMap[i] = { mesh: sp, k };
      }
      geo.setAttribute('aTree', aTree);
      geo.setAttribute('aState', aState);
      geo.setAttribute('aTimer', aTimer);
      geo.setAttribute('aPhase', aPhase);
      geo.setAttribute('aSpecies', aSpecies);
      geo.instanceCount = count;
      const mat = new THREE.ShaderMaterial({
        uniforms: U as unknown as Record<string, THREE.IUniform>,
        vertexShader: TREE_VERT, fragmentShader: TREE_FRAG,
        // branch sprays are single-sided planes: show both faces and let the
        // fragment shader flip the normal for whichever side we are looking at
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.treeMeshes.push({ mesh, aState, aTimer, idxs, species: sp });
    }
    // global state arrays mirrored into per-mesh attributes
    this.treeStateArr = new Float32Array(veg.treeCount);
    this.treeTimerArr = new Float32Array(veg.treeCount);
  }
  private treeMeshes: { mesh: THREE.Mesh; aState: THREE.InstancedBufferAttribute; aTimer: THREE.InstancedBufferAttribute; idxs: number[]; species: number }[] = [];
  private treeIndexMap: { mesh: number; k: number }[] = [];

  // ---------------------------------------------------------------- grass
  private buildGrassMesh() {
    const U = this.U, veg = this.veg;
    const geo = new THREE.InstancedBufferGeometry();
    const tuft = buildGrassTuftGeometry();
    geo.index = tuft.index;
    geo.setAttribute('position', tuft.getAttribute('position'));
    geo.setAttribute('uv', tuft.getAttribute('uv'));
    const count = veg.grassCount;
    geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(veg.grassOffset, 3));
    geo.setAttribute('aBlade', new THREE.InstancedBufferAttribute(veg.grassBlade, 4));
    geo.instanceCount = count;
    const mat = new THREE.ShaderMaterial({
      uniforms: U as unknown as Record<string, THREE.IUniform>,
      vertexShader: GRASS_VERT, fragmentShader: GRASS_FRAG,
      transparent: true, depthWrite: true, side: THREE.DoubleSide,
    });
    this.grassMesh = new THREE.Mesh(geo, mat);
    this.grassMesh.frustumCulled = false;
    this.scene.add(this.grassMesh);
  }

  private buildBushMesh() {
    const U = this.U, veg = this.veg;
    const rng = mulberry32(this.cfg.seed * 3 + 1);
    const bushGeo = buildBushGeometry(rng);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = bushGeo.index;
    geo.setAttribute('position', bushGeo.getAttribute('position'));
    geo.setAttribute('normal', bushGeo.getAttribute('normal'));
    const count = veg.bushCount;
    const aOff = new THREE.InstancedBufferAttribute(veg.bushOffset, 3);
    const aScale = new THREE.InstancedBufferAttribute(veg.bushScale, 4);
    geo.setAttribute('aOffset', aOff);
    geo.setAttribute('aScale', aScale);
    geo.instanceCount = count;
    const mat = new THREE.ShaderMaterial({
      uniforms: U as unknown as Record<string, THREE.IUniform>,
      vertexShader: BUSH_VERT, fragmentShader: BUSH_FRAG,
      side: THREE.DoubleSide,
    });
    this.bushMesh = new THREE.Mesh(geo, mat);
    this.bushMesh.frustumCulled = false;
    this.scene.add(this.bushMesh);
  }

  private buildRockMesh() {
    const U = this.U, veg = this.veg;
    const rng = mulberry32(this.cfg.seed * 5 + 2);
    const rockGeo = buildRockGeometry(rng);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = rockGeo.index;
    geo.setAttribute('position', rockGeo.getAttribute('position'));
    geo.setAttribute('normal', rockGeo.getAttribute('normal'));
    const aOff = new THREE.InstancedBufferAttribute(veg.rockOffset, 3);
    const aScale = new THREE.InstancedBufferAttribute(veg.rockScale, 4);
    geo.setAttribute('aOffset', aOff);
    geo.setAttribute('aScale', aScale);
    geo.instanceCount = veg.rockCount;
    const mat = new THREE.ShaderMaterial({
      uniforms: U as unknown as Record<string, THREE.IUniform>,
      vertexShader: ROCK_VERT, fragmentShader: ROCK_FRAG,
    });
    this.rockMesh = new THREE.Mesh(geo, mat);
    this.rockMesh.frustumCulled = false;
    this.scene.add(this.rockMesh);
  }

  // ------------------------------------------------------------ particles
  private buildParticleSystems() {
    const U = this.U, cfg = this.cfg;
    // premultiplied-alpha over: blendFunc(ONE, ONE_MINUS_SRC_ALPHA)
    // depthWrite MUST stay false: premultiplied transparent flames writing depth
    // punched holes in each other and in the smoke — hard edges, flames
    // occluding flames. depthTest still on so terrain/trees clip them.
    this.flames = new ParticleBatch(cfg.flamePool, FLAME_VERT, FLAME_FRAG, this.flameQuadGeo, {
      uTime: U.uTime, uWind: U.uWind, uCamPos: U.uCamPos, uNoiseTex: U.uNoiseTex, uNight: U.uNight,
    }, THREE.CustomBlending, false);
    this.smoke = new ParticleBatch(cfg.smokePool, SMOKE_VERT, SMOKE_FRAG, this.billboardGeo, {
      uTime: U.uTime, uWind: U.uWind, uCamPos: U.uCamPos, uSunDir: U.uSunDir, uSunColor: U.uSunColor,
      uSkyAmbient: U.uSkyAmbient, uNight: U.uNight, uFireLights: U.uFireLights, uFireCount: U.uFireCount,
      uWorldSize: U.uWorldSize, uGridN: U.uGridN, uFireTex: U.uFireTex, uNoiseTex: U.uNoiseTex,
    }, THREE.CustomBlending, false);
    this.embers = new ParticleBatch(cfg.emberPool, EMBER_VERT, EMBER_FRAG, this.quadGeo, {
    }, THREE.AdditiveBlending, false);
    this.ashBatch = new ParticleBatch(512, EMBER_VERT, EMBER_FRAG, this.quadGeo, {
    }, THREE.NormalBlending, false);
    this.smokePool = new SmokePool(cfg.smokePool);
    this.flamePool = new FlamePool(cfg.flamePool);
    premultiply(this.flames.mat);
    premultiply(this.smoke.mat);
    // Transparent draw order is explicit: the fire has to composite OVER its own
    // plume, otherwise three sorts back-to-front by distance and a puff drifting
    // in front of the front hides it completely.
    this.ashBatch.mesh.renderOrder = 4;
    this.smoke.mesh.renderOrder = 8;
    this.flames.mesh.renderOrder = 12;
    this.embers.mesh.renderOrder = 14;
    this.scene.add(this.flames.mesh, this.smoke.mesh, this.embers.mesh, this.ashBatch.mesh);
  }

  // ----------------------------------------------------- tactical overlays
  private buildTacticalOverlay() {
    this.tacticalField = new Float32Array(this.sim.S);
    const perimeterGeo = new THREE.BufferGeometry();
    this.tacticalPerimeterAttr = new THREE.BufferAttribute(this.tacticalPerimeterPos, 3).setUsage(THREE.DynamicDrawUsage);
    perimeterGeo.setAttribute('position', this.tacticalPerimeterAttr);
    perimeterGeo.setDrawRange(0, 0);
    const perimeterMat = new THREE.MeshBasicMaterial({
      color: 0xff5a16, transparent: true, opacity: 0.82,
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false,
      side: THREE.DoubleSide, toneMapped: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    this.tacticalPerimeter = new THREE.Mesh(perimeterGeo, perimeterMat);
    this.tacticalPerimeter.frustumCulled = false;
    this.tacticalPerimeter.renderOrder = 30;
    this.tacticalPerimeter.visible = false;

    const windGeo = new THREE.BufferGeometry();
    this.tacticalWindAttr = new THREE.BufferAttribute(this.tacticalWindPos, 3).setUsage(THREE.DynamicDrawUsage);
    windGeo.setAttribute('position', this.tacticalWindAttr);
    windGeo.setDrawRange(0, 0);
    const windMat = new THREE.MeshBasicMaterial({
      color: 0x67dfff, transparent: true, opacity: 0.82,
      depthWrite: false, depthTest: false, side: THREE.DoubleSide, toneMapped: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    this.tacticalWind = new THREE.Mesh(windGeo, windMat);
    this.tacticalWind.frustumCulled = false;
    this.tacticalWind.renderOrder = 29;
    this.tacticalWind.visible = false;
    this.scene.add(this.tacticalPerimeter, this.tacticalWind);
  }

  private updateTacticalOverlay(dt: number) {
    // visible from the satellite rig, and during the showcase's analysis phase
    // (scripted overhead camera, so rig.mode is 'scripted' there)
    const visible = this.rig.mode === 'satellite' || (this.show.active && this.show.phase === 1);
    this.tacticalPerimeter.visible = visible;
    this.tacticalWind.visible = visible;
    if (!visible) { this.tacticalT = 1; return; }
    this.tacticalT += dt;
    if (this.tacticalT < 0.35) return;
    this.tacticalT = 0;

    const sim = this.sim, n = sim.n, ws = this.cfg.worldSize, half = ws * 0.5;
    const threshold = 0.12;
    const field = this.tacticalField;
    const activeAt = (i: number) => sim.state[i] === CellState.Burning ? 0.55 + sim.intensity[i] * 0.45 : 0;
    // Small weighted blur closes one-cell holes in a mature front while a lone
    // sufficiently intense spot fire still produces its own contour.
    for (let gz = 0; gz < n; gz++) {
      const zm = Math.max(0, gz - 1), zp = Math.min(n - 1, gz + 1);
      for (let gx = 0; gx < n; gx++) {
        const xm = Math.max(0, gx - 1), xp = Math.min(n - 1, gx + 1), i = gz * n + gx;
        field[i] = (activeAt(i) * 4 +
          (activeAt(gz * n + xm) + activeAt(gz * n + xp) + activeAt(zm * n + gx) + activeAt(zp * n + gx)) * 2 +
          activeAt(zm * n + xm) + activeAt(zm * n + xp) + activeAt(zp * n + xm) + activeAt(zp * n + xp)) / 16;
      }
    }
    const P = this.tacticalPerimeterPos;
    let pn = 0;
    const valueAt = (gx: number, gz: number) => field[gz * n + gx];
    const edgePoint = (edge: number, gx: number, gz: number, vals: number[]) => {
      let ax = gx, az = gz, bx = gx, bz = gz, va = 0, vb = 0;
      if (edge === 0) { bx = gx + 1; va = vals[0]; vb = vals[1]; }
      else if (edge === 1) { ax = gx + 1; bx = gx + 1; bz = gz + 1; va = vals[1]; vb = vals[2]; }
      else if (edge === 2) { ax = gx + 1; az = gz + 1; bz = gz + 1; va = vals[2]; vb = vals[3]; }
      else { az = gz + 1; va = vals[3]; vb = vals[0]; }
      const t = Math.abs(vb - va) > 1e-5 ? clamp((threshold - va) / (vb - va), 0, 1) : 0.5;
      const cx = lerp(ax, bx, t), cz = lerp(az, bz, t);
      return { x: ((cx + 0.5) / n) * ws - half, z: ((cz + 0.5) / n) * ws - half };
    };
    const putPerimeter = (x: number, z: number) => {
      if (pn + 3 > P.length) return;
      P[pn++] = x; P[pn++] = this.heightAtWorld(x, z) + 0.9; P[pn++] = z;
    };
    const strip = (ax: number, az: number, bx: number, bz: number) => {
      if (pn + 18 > P.length) return;
      const dx = bx - ax, dz = bz - az, l = Math.hypot(dx, dz) || 1;
      const nx = -dz / l * 0.72, nz = dx / l * 0.72;
      putPerimeter(ax + nx, az + nz); putPerimeter(ax - nx, az - nz); putPerimeter(bx - nx, bz - nz);
      putPerimeter(ax + nx, az + nz); putPerimeter(bx - nx, bz - nz); putPerimeter(bx + nx, bz + nz);
    };

    for (let gz = 0; gz < n - 1 && pn + 36 <= P.length; gz++) {
      for (let gx = 0; gx < n - 1 && pn + 36 <= P.length; gx++) {
        const vals = [valueAt(gx, gz), valueAt(gx + 1, gz), valueAt(gx + 1, gz + 1), valueAt(gx, gz + 1)];
        const code = (vals[0] >= threshold ? 1 : 0) | (vals[1] >= threshold ? 2 : 0) |
          (vals[2] >= threshold ? 4 : 0) | (vals[3] >= threshold ? 8 : 0);
        for (const pair of TACTICAL_MS[code]) {
          const a = edgePoint(pair[0], gx, gz, vals), b = edgePoint(pair[1], gx, gz, vals);
          strip(a.x, a.z, b.x, b.z);
        }
      }
    }
    this.tacticalPerimeter.geometry.setDrawRange(0, pn / 3);
    this.tacticalPerimeterAttr.updateRanges = [{ start: 0, count: pn }];
    this.tacticalPerimeterAttr.needsUpdate = true;

    const W = this.tacticalWindPos;
    let wn = 0;
    const putWind = (x: number, z: number) => {
      if (wn + 3 > W.length) return;
      W[wn++] = x; W[wn++] = this.heightAtWorld(x, z) + 2.4; W[wn++] = z;
    };
    const tri = (a: [number, number], b: [number, number], c: [number, number]) => {
      putWind(a[0], a[1]); putWind(b[0], b[1]); putWind(c[0], c[1]);
    };
    const arrows = 9;
    for (let iz = 1; iz <= arrows; iz++) {
      for (let ix = 1; ix <= arrows; ix++) {
        const x = -half + (ix / (arrows + 1)) * ws, z = -half + (iz / (arrows + 1)) * ws;
        const w = sim.windAtWorld(x, z), wl = Math.hypot(w.x, w.z) || 1;
        const dx = w.x / wl, dz = w.z / wl, nx = -dz, nz = dx;
        const len = 8 + Math.min(14, w.s * 1.15), shaft = len * 0.67;
        const hx = x + dx * shaft, hz = z + dz * shaft;
        const tipX = x + dx * len, tipZ = z + dz * len;
        const sw = 0.58, hw = 2.25;
        tri([x + nx * sw, z + nz * sw], [x - nx * sw, z - nz * sw], [hx - nx * sw, hz - nz * sw]);
        tri([x + nx * sw, z + nz * sw], [hx - nx * sw, hz - nz * sw], [hx + nx * sw, hz + nz * sw]);
        tri([hx + nx * hw, hz + nz * hw], [hx - nx * hw, hz - nz * hw], [tipX, tipZ]);
      }
    }
    this.tacticalWind.geometry.setDrawRange(0, wn / 3);
    this.tacticalWindAttr.updateRanges = [{ start: 0, count: wn }];
    this.tacticalWindAttr.needsUpdate = true;
  }

  // ------------------------------------------------------- sun shadow pass
  // The renderer has no three.js lights, so shadows are hand-rolled: a depth
  // map rendered from an orthographic camera up-sun, sampled with PCF by the
  // terrain/tree/grass/bush/rock fragment shaders (SHADOW_GLSL). Casters live
  // in a second scene whose meshes SHARE the main meshes' geometry (instanced
  // attributes included) but use depth-only materials that reproduce each
  // material's vertex displacement and alpha cutout exactly.
  private buildShadowPass() {
    const U = this.U;
    if (!this.shadowRT) {
      const depthTex = new THREE.DepthTexture(SHADOW_RES, SHADOW_RES);
      depthTex.type = THREE.UnsignedIntType;
      depthTex.minFilter = THREE.NearestFilter;
      depthTex.magFilter = THREE.NearestFilter;
      this.shadowRT = new THREE.WebGLRenderTarget(SHADOW_RES, SHADOW_RES, {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        generateMipmaps: false,
        depthBuffer: true,
        depthTexture: depthTex,
      });
    }
    U.uShadowMap.value = this.shadowRT.depthTexture;
    U.uShadowParams.value.x = 1 / SHADOW_RES;
    U.uShadowParams.value.z = (SHADOW_HALF * 2) / SHADOW_RES;   // metres per texel
    U.uShadowParams.value.w = 0.4 / SHADOW_FAR;                 // ~0.4 m constant depth bias

    // restart() disposes the geometries these meshes share — rebuild the list
    for (let i = this.shadowScene.children.length - 1; i >= 0; i--) {
      const m = this.shadowScene.children[i] as THREE.Mesh;
      this.shadowScene.remove(m);
      (m.material as THREE.Material).dispose();
    }
    const u = U as unknown as Record<string, THREE.IUniform>;
    const caster = (geo: THREE.BufferGeometry, vert: string, frag: string, side: THREE.Side) => {
      const mat = new THREE.ShaderMaterial({ uniforms: u, vertexShader: vert, fragmentShader: frag, side });
      mat.colorWrite = false;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      this.shadowScene.add(mesh);
    };
    caster(this.terrainMesh.geometry, TERRAIN_DEPTH_VERT, DEPTH_FRAG, THREE.FrontSide);
    for (const tm of this.treeMeshes) caster(tm.mesh.geometry, TREE_DEPTH_VERT, TREE_DEPTH_FRAG, THREE.DoubleSide);
    caster(this.bushMesh.geometry, BUSH_DEPTH_VERT, BUSH_DEPTH_FRAG, THREE.DoubleSide);
    caster(this.rockMesh.geometry, ROCK_DEPTH_VERT, DEPTH_FRAG, THREE.FrontSide);
    caster(this.grassMesh.geometry, GRASS_DEPTH_VERT, GRASS_DEPTH_FRAG, THREE.DoubleSide);
    // NOT casting: flames/smoke/embers (transparent volumes a binary depth map
    // cannot represent) and the tactical overlays.
  }

  private renderShadowPass() {
    if (!this.shadowRT) return;
    const U = this.U;
    const sun = U.uSunDir.value;
    const f = this.shadowTmpF, c = this.shadowTmpC, ax = this.shadowTmpX, ay = this.shadowTmpY;
    // Box centre sits ahead of the eye so the texel budget lands where the
    // camera actually looks; from top-down rigs the forward vector flattens to
    // zero and the box simply centres under the camera.
    this.camera.getWorldDirection(f);
    f.y = 0;
    const fl = f.length();
    if (fl > 1e-4) f.multiplyScalar(1 / fl);
    const lim = this.cfg.worldSize * 0.5;
    const cx = clamp(this.camera.position.x + f.x * SHADOW_HALF * 0.45, -lim, lim);
    const cz = clamp(this.camera.position.z + f.z * SHADOW_HALF * 0.45, -lim, lim);
    c.set(cx, this.heightAtWorld(cx, cz), cz);
    // Light basis, then snap the centre to whole texels in light space —
    // without this the shadow edges crawl every time the camera moves.
    ax.set(0, 1, 0);
    if (Math.abs(sun.y) > 0.95) ax.set(1, 0, 0);
    ax.cross(sun).normalize();
    ay.copy(sun).cross(ax).normalize();
    const texel = (SHADOW_HALF * 2) / SHADOW_RES;
    const lx = Math.floor(c.dot(ax) / texel) * texel;
    const ly = Math.floor(c.dot(ay) / texel) * texel;
    const lz = c.dot(sun);
    c.set(0, 0, 0).addScaledVector(ax, lx).addScaledVector(ay, ly).addScaledVector(sun, lz);
    const cam = this.shadowCam;
    cam.position.copy(c).addScaledVector(sun, SHADOW_DIST);
    cam.up.copy(ay);
    cam.lookAt(c);
    cam.updateMatrixWorld();
    // world -> [0,1]^3 shadow-map space (bias * proj * view)
    U.uShadowMat.value.set(
      0.5, 0, 0, 0.5,
      0, 0.5, 0, 0.5,
      0, 0, 0.5, 0.5,
      0, 0, 0, 1,
    ).multiply(cam.projectionMatrix).multiply(cam.matrixWorldInverse);

    this.renderer.setRenderTarget(this.shadowRT);
    this.renderer.clear(true, true, false);
    this.renderer.render(this.shadowScene, cam);
    this.renderer.setRenderTarget(null);
  }

  // ---------------------------------------------------------------- input
  private buildInput() {
    const canvas = this.renderer.domElement;
    window.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      this.keys[k] = true;
      this.rig.keys[k] = true;
      if (k === ' ') e.preventDefault();
    });
    window.addEventListener('keyup', (e) => {
      const k = e.key.toLowerCase();
      this.keys[k] = false;
      this.rig.keys[k] = false;
    });
    canvas.addEventListener('pointerdown', (e) => {
      try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      this.pointer = { x: e.clientX, y: e.clientY, down: true, button: e.button };
    });
    canvas.addEventListener('pointermove', (e) => {
      if (this.pointer?.down) {
        const dx = e.movementX, dy = e.movementY;
        if (this.rig.mode === 'free') {
          this.rig.free.yaw -= dx * 0.0031;
          this.rig.free.pitch = clamp(this.rig.free.pitch - dy * 0.0031, -1.45, 1.45);
        } else if (this.rig.mode === 'firefighter') {
          this.rig.ff.yaw -= dx * 0.0031;
          this.rig.ff.pitch = clamp(this.rig.ff.pitch - dy * 0.0031, -0.9, 0.9);
        }
      }
      this.pointer = { x: e.clientX, y: e.clientY, down: this.pointer?.down ?? false, button: 0 };
    });
    canvas.addEventListener('pointerup', () => { if (this.pointer) this.pointer.down = false; });
    canvas.addEventListener('wheel', (e) => { e.preventDefault(); }, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // =========================================================== FRAME =====
  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const dtRaw = this.clock.getDelta();
    // Deterministic capture: the rAF loop keeps draining the clock but frames
    // are advanced exclusively through stepFrame(dt).
    if (this.manualStep) return;
    this.frame(dtRaw);
  };

  /** Manual-stepping hook for deterministic capture (scripts/showcase-capture.mjs):
   *  advances the whole world — intro, sim, particles, camera, showcase timeline —
   *  by exactly dtRaw seconds and renders one frame. Call setManualStepping(true)
   *  first so wall-clock rAF frames stop competing with injected ones. */
  stepFrame(dtRaw: number) {
    if (this.disposed) return;
    this.frame(dtRaw);
  }
  setManualStepping(on: boolean) { this.manualStep = on; }
  private manualStep = false;

  private frame(dtRaw: number) {
    const dt = Math.min(dtRaw, 0.05);
    this.time += dt;

    // fps
    this.fpsN++;
    this.fpsT += dtRaw;
    if (this.fpsT >= 0.5) {
      this.fps = Math.round(this.fpsN / this.fpsT);
      this.fpsN = 0; this.fpsT = 0;
      // manual stepping: injected dt is not a frame-time measurement, and a
      // pixel-ratio change mid-capture would pop in the encoded video
      if (!this.manualStep) this.adaptResolution();
    }

    // ---- intro sequencing
    // The intro is a timed cinematic, so it runs on unclamped wall-clock time:
    // using the clamped sim dt would stretch a 6 s intro into minutes whenever
    // frames are slow (software GL in CI renders at 1-2 fps).
    if (this.intro.active) {
      this.intro.t += dtRaw;
      if (!this.intro.strikePos && this.intro.t >= this.intro.strikeT - 1.2) {
        // pre-select strike location so camera can frame it
        this.pickLightningTarget();
      }
      if (this.intro.t >= this.intro.strikeT && this.lightningT < 0) {
        this.strikeLightning();
      }
      if (this.intro.t >= this.intro.igniteT && !this.intro.ignited) {
        this.intro.ignited = true;
        this.sim.ignite('lightning');
        if (this.testmode) this.sim.forceNextSpot();
      }
      if (this.intro.t >= this.intro.pullEndT) {
        this.intro.active = false;
        this.intro.done = true;
        this.onIntroDone?.();
      }
    }

    // ---- showcase timeline (scripted capture clip; drives camera/view/speed)
    if (this.show.active) this.updateShowcase(dt);

    // ---- sim
    this.sim.update(dt);

    // ---- shared uniforms
    const U = this.U;
    U.uTime.value = this.time;
    U.uCamPos.value.copy(this.camera.position);
    const w = this.sim.windAtWorld(this.camera.position.x, this.camera.position.z);
    this.windVec.set(w.x * w.s, 0, w.z * w.s);
    U.uWind.value.copy(this.windVec);

    // ---- fire texture upload (throttled to sim tick rate)
    this.sim.packFireTexture(this.fireData);
    this.fireTex.needsUpdate = true;

    // ---- tree states -> GPU
    this.syncTreeStates();

    // ---- fire lights cluster computation
    this.updateFireLights(dt);

    // ---- particles
    // Order matters: every system writes its arrays first, then a single flush
    // uploads the live prefixes. The flush used to sit inside spawnSmoke, which
    // ran before ash and embers wrote theirs, so those two were always uploading
    // last frame's instance count.
    this.updateFlames(dt);
    this.smokePool.update(dt, (x, z) => this.sim.windAtWorld(x, z), this.sim.windSpeed, this.fireLightsData);
    this.spawnSmoke(dt);
    this.updateAsh(dt);
    writeEmbers(this.embers, this.sim.embers, this.camera.position);
    this.flushParticles();

    // ---- lightning visuals
    this.updateLightning(dt);

    // ---- camera
    this.rig.update(dt, this.time, {
      active: this.intro.active, t: this.intro.t,
      strikeT: this.intro.strikeT, igniteT: this.intro.igniteT,
      pullEndT: this.intro.pullEndT, strikePos: this.intro.strikePos,
    });
    this.updateTacticalOverlay(dt);

    // ---- exposure adaptation (eye adaptation toward fire)
    this.targetExposure = this.preset.exposure / (1 + this.fireLightAtCam * 0.55);
    this.exposure = lerp(this.exposure, this.targetExposure, 1 - Math.exp(-dt * 1.6));
    this.heatHaze = lerp(this.heatHaze, Math.min(1, this.fireLightAtCam * 0.8), 1 - Math.exp(-dt * 2));

    // ---- sun screen pos (uv space) + visibility for the god-ray passes.
    // Projecting a point BEHIND the camera yields mirrored garbage NDC, so the
    // projection is gated on the sun being in the forward hemisphere; the
    // visibility factor also fades the shafts as the sun leaves the screen or
    // drops below the horizon, so there is never a phantom sun.
    const camFwd = this.camera.getWorldDirection(this.dofTmpFwd);
    const sunScreen = this.sunScreenUv.set(10, 10);
    let sunVis = 0;
    const sunFacing = camFwd.dot(U.uSunDir.value);
    if (sunFacing > 0.0) {
      const sunNdc = this.sunTmpWorld.copy(U.uSunDir.value).multiplyScalar(3000)
        .add(this.camera.position).project(this.camera);
      sunScreen.set(sunNdc.x * 0.5 + 0.5, sunNdc.y * 0.5 + 0.5);
      const edge = Math.max(Math.abs(sunNdc.x), Math.abs(sunNdc.y));
      sunVis = smoothstep(0.02, 0.22, sunFacing)
        * (1 - smoothstep(1.15, 1.75, edge))
        * smoothstep(-0.03, 0.02, U.uSunDir.value.y);
    }

    // ---- DOF focus distance: what the camera is looking at — the fire when
    // it is framed, otherwise the terrain under the view ray. Eased so a
    // focus pull glides instead of snapping.
    let focusTarget = 400;
    for (let t = 6; t < 420; t += 4 + t * 0.22) {
      const px = this.camera.position.x + camFwd.x * t;
      const pz = this.camera.position.z + camFwd.z * t;
      if (this.heightAtWorld(px, pz) + 0.3 > this.camera.position.y + camFwd.y * t) {
        focusTarget = t;
        break;
      }
    }
    if (this.hasCentroid) {
      // the fire is the subject: when it is framed (within ~55 deg of centre),
      // focus on it OUTRIGHT rather than min() with the terrain hit — the
      // ground camera sits 1.7 m up, where a grass bump a few metres out can
      // win the march and drag focus off the fire line
      const toFire = this.sunTmpWorld.copy(this.centroid).sub(this.camera.position);
      const dFire = toFire.length();
      if (dFire > 1 && toFire.dot(camFwd) / dFire > 0.55) focusTarget = dFire;
    }
    this.dofFocus = lerp(this.dofFocus, clamp(focusTarget, 6, 800), 1 - Math.exp(-dt * 2.0));

    // ---- sun shadow map (must follow rig.update: the box tracks the camera)
    this.renderShadowPass();

    // ---- render (satellite is the scientific view: no defocus there)
    this.post.setDof(this.dofFocus, this.rig.mode === 'satellite' ? 0 : this.dofStrength);
    this.post.setViewParams(
      this.exposure, 0.5 + Math.min(0.35, this.fireLightAtCam * 0.3),
      this.heatHaze, this.preset.night, sunScreen,
      (this.todName === 'afternoon' ? 0.16 : this.todName === 'sunset' ? 0.35 : 0) * sunVis,
      this.preset.sunColor,
    );
    this.post.render(this.renderer, this.camera, this.scene, dt);

    // ---- audio
    this.updateAudio(dt);

    // ---- stats callback
    if (this.onStats) {
      this.onStats({
        fps: this.fps,
        burning: this.sim.burningCells,
        burnedPct: (this.sim.burnedCells / (this.cfg.gridN * this.cfg.gridN) * 100),
        trees: this.veg.treeCount,
        treesBurning: this.sim.treesBurning,
        embers: this.sim.embers.length,
        spots: this.sim.spotFires,
        landings: this.sim.emberLandings,
        collapses: this.sim.collapses,
        smoke: this.smoke.count,
        flames: this.flames.count,
        wind: Math.round(this.sim.windSpeed),
        tod: this.todName,
        cam: this.rig.mode,
      });
    }
  }

  private fireLightAtCam = 0;

  // ---- post-process feed: DOF focus (smoothed) + sun-screen scratch vectors
  private dofFocus = 80;
  private dofStrength = 0.7;   // 0 disables the whole DOF chain
  private dofTmpFwd = new THREE.Vector3();
  private sunTmpWorld = new THREE.Vector3();
  private sunScreenUv = new THREE.Vector2();

  // ------------------------------------------------------- dynamic resolution
  // This renderer is fill-bound: the plume, the flames and the bloom chain all
  // scale with pixel count, so trading a little sharpness for frame rate is the
  // cheapest way to stay smooth when the fire grows. Ramps down fast when we are
  // below target and creeps back up when there is headroom.
  // Discrete levels with hysteresis and a cooldown. The first version stepped by
  // a continuous 0.04-0.09 every 0.5 s inside a narrow 42-56 fps dead band, and
  // every step reallocated the four post-process render targets. Near the fire
  // the frame rate sits *inside* that band, so it rescaled the whole image twice
  // a second, forever — which looks like the ground pulsating, and the
  // reallocation cost fed straight back into the frame time that triggered it.
  private static readonly RES_LEVELS = [1.0, 0.86, 0.74, 0.62];
  private resLevel = 0;
  private resScale = 1;
  private resVotes = 0;
  private resHoldT = 0;
  private adaptResolution() {
    if (this.fps <= 0) return;
    this.resHoldT += 0.5;                       // called once per fps window
    const want = this.fps < 38 ? 1 : this.fps > 58 ? -1 : 0;   // down / up / hold
    // votes must agree several windows running before anything changes
    this.resVotes = (want !== 0 && Math.sign(this.resVotes) === want) ? this.resVotes + want : want;
    if (Math.abs(this.resVotes) < 3 || this.resHoldT < 2.5) return;
    const next = clamp(this.resLevel + Math.sign(this.resVotes), 0, World.RES_LEVELS.length - 1);
    this.resVotes = 0;
    this.resHoldT = 0;
    if (next === this.resLevel) return;
    this.resLevel = next;
    this.resScale = World.RES_LEVELS[next];
    this.applyPixelRatio();
  }
  private applyPixelRatio() {
    const base = Math.min(window.devicePixelRatio || 1, 1.6);
    this.renderer.setPixelRatio(base * this.resScale);
    this.post?.resize(window.innerWidth, window.innerHeight, this.renderer.getPixelRatio());
  }

  // ------------------------------------------------------------- trees
  private syncTreeStates() {
    const trees = this.sim.trees;
    if (!trees) return;
    let dirty = false;
    const states = trees.state, timers = trees.timer;
    // detect change cheaply: sim bumps a version counter? cheap full compare per frame is 9k — fine
    for (let i = 0; i < this.treeMeshes.length; i++) {
      const tm = this.treeMeshes[i];
      const arr = tm.aState.array as Float32Array;
      let d = false;
      for (let k = 0; k < tm.idxs.length; k++) {
        const gi = tm.idxs[k];
        if (arr[k] !== states[gi] || Math.abs(tm.aTimer.array[k] - timers[gi]) > 0.25) {
          arr[k] = states[gi];
          tm.aTimer.array[k] = timers[gi];
          d = true;
        }
      }
      if (d) {
        tm.aState.needsUpdate = true;
        tm.aTimer.needsUpdate = true;
        dirty = true;
      }
    }
    void dirty;
  }

  // -------------------------------------------------------- fire lights
  private updateFireLights(dt: number) {
    // cluster burning cells on a coarse grid (32x32), pick top 8 by intensity
    const sim = this.sim, n = sim.n;
    const C = 32, cw = n / C;
    const acc = this.lightAcc;
    acc.fill(0);
    let cx = 0, cz = 0, cnt = 0, totI = 0;
    const step = Math.max(1, Math.floor(n / 128));
    for (let gz = 0; gz < n; gz += step) {
      for (let gx = 0; gx < n; gx += step) {
        const i = gz * n + gx;
        if (sim.state[i] !== CellState.Burning) continue;
        const I = sim.intensity[i];
        if (I <= 0.02) continue;
        const cxi = Math.min(C - 1, (gx / n * C) | 0);
        const czi = Math.min(C - 1, (gz / n * C) | 0);
        acc[czi * C + cxi] += I;
        cx += gx * I; cz += gz * I; cnt++; totI += I;
      }
    }
    if (cnt > 0) {
      this.centroid.set(
        (cx / totI / n - 0.5) * this.cfg.worldSize,
        8,
        (cz / totI / n - 0.5) * this.cfg.worldSize,
      );
      this.hasCentroid = true;
    }
    // top clusters
    const clusters: { x: number; z: number; v: number }[] = [];
    for (let zi = 0; zi < C; zi++) {
      for (let xi = 0; xi < C; xi++) {
        const v = acc[zi * C + xi];
        if (v > 0.3) clusters.push({ x: xi, z: zi, v });
      }
    }
    clusters.sort((a, b) => b.v - a.v);
    const K = Math.min(MAX_LIGHTS, clusters.length);
    this.lightClusterCount = K;
    for (let k = 0; k < K; k++) {
      const c = clusters[k];
      const wx = ((c.x + 0.5) / C - 0.5) * this.cfg.worldSize;
      const wz = ((c.z + 0.5) / C - 0.5) * this.cfg.worldSize;
      this.fireLightsData[k * 4] = wx;
      this.fireLightsData[k * 4 + 1] = this.heightAtWorld(wx, wz) + 4;
      this.fireLightsData[k * 4 + 2] = wz;
      this.fireLightsData[k * 4 + 3] = Math.min(3.5, c.v * 0.8);
    }
    U_fallback: {
      this.U.uFireLights.value = this.fireLightsData;
      this.U.uFireCount.value = K;
    }
    // exposure driver: strongest light at camera distance
    let near = 0;
    const cp = this.camera.position;
    for (let k = 0; k < K; k++) {
      const dx = this.fireLightsData[k * 4] - cp.x;
      const dz = this.fireLightsData[k * 4 + 2] - cp.z;
      const d2 = dx * dx + dz * dz;
      near = Math.max(near, this.fireLightsData[k * 4 + 3] / (1 + d2 * 0.0006));
    }
    this.fireLightAtCam = lerp(this.fireLightAtCam, Math.min(1.6, near), 1 - Math.exp(-dt * 3));
    void this.smokeShadowT;
  }
  private lightAcc = new Float32Array(32 * 32);

  // ------------------------------------------------------------- flames
  //
  // Emission only. The tongues themselves live in FlamePool. Spawn placement is
  // what builds the FRONT: tongues are rejection-sampled toward high-intensity
  // cells (the head burns tall and dense, the flanks sparse and low), emitted
  // in clumps of 1-3 so the line is made of ragged knots of flame rather than
  // an even sprinkle, rooted by flat coal-bed discs, and topped by occasional
  // detached licks that rise into the convection column.
  private flameSpawnAcc = 0;
  private flameGlowAcc = 0;
  private flameCells: number[] = [];
  private updateFlames(dt: number) {
    const sim = this.sim, n = sim.n;
    const W = this.cfg.worldSize;
    const cam = this.camera.position;
    const camHigh = cam.y > 60;
    const cullR = camHigh ? 340 : 210;
    const cullR2 = cullR * cullR;

    // ---- gather burning cells in view range
    const cand = this.flameCells;
    cand.length = 0;
    const step = Math.max(1, Math.floor(n / 96));
    for (let gz = 0; gz < n; gz += step) {
      for (let gx = 0; gx < n; gx += step) {
        const i = gz * n + gx;
        if (sim.state[i] !== CellState.Burning) continue;
        if (sim.intensity[i] < 0.05) continue;
        const wx = ((gx + 0.5) / n - 0.5) * W;
        const wz = ((gz + 0.5) / n - 0.5) * W;
        const dx = wx - cam.x, dz = wz - cam.z;
        if (dx * dx + dz * dz > cullR2) continue;
        cand.push(i);
      }
    }

    if (cand.length > 0) {
      // ---- tongue budget, time based so the fire looks the same at any frame rate
      // (rate is a fill-cost dial: this renderer is fill-bound and the flame
      // pass scales nearly linearly with live tongues near the camera)
      const perSec = Math.min(this.cfg.flamePool * 0.16, cand.length * 32);
      this.flameSpawnAcc += dt * perSec;
      let budget = Math.floor(this.flameSpawnAcc);
      this.flameSpawnAcc -= budget;
      if (budget > 800) budget = 800;
      while (budget > 0) {
        const i = cand[(this.rand() * cand.length) | 0];
        const I = sim.intensity[i];
        // head-of-fire bias: intense cells win most of the tongues
        if (this.rand() > 0.25 + I * 0.85) { budget--; continue; }
        const gx = i % n, gz = (i / n) | 0;
        const ft = sim.terrain.fuelType[i] as 1 | 2 | 3 | 4;
        const P = FUEL_PARAMS[ft];
        const cx = ((gx + 0.5) / n - 0.5) * W + (this.rand() - 0.5) * 2.0;
        const cz = ((gz + 0.5) / n - 0.5) * W + (this.rand() - 0.5) * 2.0;
        // surface flame height caps at ~5 m — the giant tree figure is what
        // CROWN tongues are for, not the litter burning under the trunk
        const hFuel = Math.min(P.flames, 5.2);
        const kind = ft === 3 ? 2 : ft === 2 ? 1 : 0;
        // clump: one main tongue plus sometimes a satellite → ragged knots.
        // Satellites overlap the main tongue, so they are almost pure overdraw;
        // keep them a minority.
        const clump = 1 + (this.rand() < 0.4 ? 1 : 0);
        for (let c = 0; c < clump && budget > 0; c++, budget--) {
          const wx = cx + (this.rand() - 0.5) * 1.4;
          const wz = cz + (this.rand() - 0.5) * 1.4;
          const gy = this.heightAtWorld(wx, wz);
          const sK = c === 0 ? 1 : 0.55 + this.rand() * 0.35;
          const h = hFuel * (0.55 + I * 0.85) * (0.6 + this.rand() * 0.8) * sK;
          const wdt = h * (0.42 + this.rand() * 0.5);
          const life = 0.45 + this.rand() * 0.55 + h * 0.03;
          // root BELOW ground (deeper for tall flames) so slopes and grass
          // never show a floating flame base or a flat bottom edge
          this.flamePool.spawn(
            wx, gy - Math.max(0.12, h * 0.08), wz, 0,
            h, wdt, life, this.rand(), kind,
            Math.min(1, 0.55 + I * 0.75),
          );
        }
        // detached lick riding the convection column above the knot
        if (this.rand() < 0.16) {
          const gy = this.heightAtWorld(cx, cz);
          const h = hFuel * (0.5 + I * 0.6) * (0.5 + this.rand() * 0.5);
          this.flamePool.spawn(
            cx, gy + hFuel * (0.55 + I * 0.5), cz,
            2.2 + this.rand() * 2.4,
            h, h * 0.55, 0.3 + this.rand() * 0.35, this.rand(), 5,
            Math.min(1, 0.5 + I * 0.4),
          );
        }
      }

      // ---- coal-bed discs: flat ember glow anchoring the line from all views
      const glowSec = Math.min(this.cfg.flamePool * 0.025, cand.length * 4);
      this.flameGlowAcc += dt * glowSec;
      let glow = Math.floor(this.flameGlowAcc);
      this.flameGlowAcc -= glow;
      if (glow > 120) glow = 120;
      while (glow-- > 0) {
        const i = cand[(this.rand() * cand.length) | 0];
        const gx = i % n, gz = (i / n) | 0;
        const I = sim.intensity[i];
        const wx = ((gx + 0.5) / n - 0.5) * W + (this.rand() - 0.5) * 2.6;
        const wz = ((gz + 0.5) / n - 0.5) * W + (this.rand() - 0.5) * 2.6;
        const gy = this.heightAtWorld(wx, wz);
        this.flamePool.spawn(
          wx, gy + 0.3, wz, 0,
          1.0, 2.2 + I * 2.6 + this.rand() * 1.4, 0.9 + this.rand() * 0.8,
          this.rand(), 4, Math.min(1, 0.55 + I * 0.6),
        );
      }
    }

    // ---- crown fires: tall candles enveloping the canopy
    const trees = sim.trees;
    if (trees) {
      const stepT = Math.max(1, Math.floor(sim.treeCount / 4000));
      for (let ti = 0; ti < sim.treeCount; ti += stepT) {
        if (trees.state[ti] !== 4) continue;
        const x = this.veg.treePos[ti * 4], z = this.veg.treePos[ti * 4 + 2];
        const dx = x - cam.x, dz = z - cam.z;
        if (dx * dx + dz * dz > 250 * 250) continue;
        const y = this.veg.treePos[ti * 4 + 1], s = this.veg.treePos[ti * 4 + 3];
        // ~12 tongues per crown per second, independent of frame rate
        if (this.rand() < dt * 12) {
          const a = this.rand() * Math.PI * 2;
          const r = this.rand() * 1.8 * s;
          // rooted INSIDE the canopy so the flame wraps the crown instead of
          // hovering above it
          this.flamePool.spawn(
            x + Math.cos(a) * r, y + (2.0 + this.rand() * 1.4) * s, z + Math.sin(a) * r,
            0,
            (4.5 + this.rand() * 4.5) * s, (2.2 + this.rand() * 1.6) * s,
            0.55 + this.rand() * 0.6, this.rand(), 3, 0.85 + this.rand() * 0.15,
          );
        }
        // occasional detached lick tearing off the crown into the column
        if (this.rand() < dt * 3) {
          this.flamePool.spawn(
            x + (this.rand() - 0.5) * 2 * s, y + (7.0 + this.rand() * 2.0) * s, z + (this.rand() - 0.5) * 2 * s,
            3.0 + this.rand() * 2.5,
            (2.2 + this.rand() * 2.0) * s, (1.2 + this.rand() * 1.0) * s,
            0.35 + this.rand() * 0.4, this.rand(), 5, 0.75,
          );
        }
      }
    }

    this.flamePool.update(dt, (x, z) => this.sim.windAtWorld(x, z));
    this.flamePool.writeTo(this.flames, cam, this.time);
  }

  // ------------------------------------------------------------- smoke
  //
  // Spawn rate is derived from a time-accumulated budget rather than rolled per
  // cell per frame. The old form drew a random number per burning cell each
  // frame against a dt-scaled probability, but the frame dt is clamped upstream,
  // so a fast machine ran the dice ~30x more often per simulated second than a
  // slow one: at 60 fps it saturated the whole 9000-puff pool and the plume
  // became an opaque wall, while headless never got near that. Now the plume
  // population is bounded and looks the same at any frame rate.
  private smokeSpawnAcc = 0;
  private smokeCandidates: number[] = [];
  private spawnSmoke(dt: number) {
    const sim = this.sim, n = sim.n;
    const W = this.cfg.worldSize;
    const step = Math.max(1, Math.floor(n / 64));

    // collect the burning cells worth emitting from (strided sample of the front)
    const cand = this.smokeCandidates;
    cand.length = 0;
    for (let gz = 0; gz < n; gz += step) {
      for (let gx = 0; gx < n; gx += step) {
        const i = gz * n + gx;
        if (sim.state[i] !== CellState.Burning) continue;
        if (sim.intensity[i] < 0.08) continue;
        cand.push(i);
      }
    }

    // puffs per simulated second: grows with the size of the front but saturates,
    // so a 40 %-burned map does not cost 40x the fill of a young fire
    const poolScale = this.cfg.smokePool / 9000;
    const perSec = Math.min(170 * poolScale, cand.length * 1.6) * (this.sim.paused ? 0 : 1);
    this.smokeSpawnAcc += dt * perSec;
    let budget = Math.floor(this.smokeSpawnAcc);
    this.smokeSpawnAcc -= budget;
    if (budget > 240) budget = 240;   // catch-up guard after a long stall

    // intensity-weighted pick: two candidates, keep the hotter one, so the
    // strongest parts of the front produce the densest column
    while (budget-- > 0 && cand.length > 0) {
      const cA = cand[(this.rand() * cand.length) | 0];
      const cB = cand[(this.rand() * cand.length) | 0];
      const i = sim.intensity[cA] >= sim.intensity[cB] ? cA : cB;
      const gx = i % n, gz = (i / n) | 0;
      const I = sim.intensity[i];
      const P = FUEL_PARAMS[sim.terrain.fuelType[i] as 1 | 2 | 3 | 4];
      const wx = ((gx + 0.5) / n - 0.5) * W + (this.rand() - 0.5) * 3;
      const wz = ((gz + 0.5) / n - 0.5) * W + (this.rand() - 0.5) * 3;
      // Spawn above the flame zone. Smoke born at 1.5 m sat right on top of the
      // flames and hid them; a real column goes optically thick a few metres up,
      // leaving the burning front visible underneath.
      const gy = this.heightAtWorld(wx, wz) + 3.4 + this.rand() * 2.5;
      const dark = clamp(0.35 + P.smoke * 0.22 + (sim.terrain.fuelType[i] === 3 ? 0.15 : 0), 0, 0.92);
      const big = sim.terrain.fuelType[i] === 3;
      // Puff sizes: these used to reach 30-54 m, so a handful of particles
      // covered the entire screen and the plume read as one brown mass (and cost
      // tens of full-screen layers of fill). Smaller, shorter-lived puffs let the
      // column build its shape out of many billows instead.
      this.smokePool.spawn(
        wx, gy, wz,
        (this.rand() - 0.5) * 1.2, 3.2 + this.rand() * 2.4 + I * 3.2, (this.rand() - 0.5) * 1.2,
        big ? 2.2 + this.rand() * 1.8 : 1.4 + this.rand() * 1.2,
        big ? 15 + this.rand() * 9 : 9 + this.rand() * 6,
        big ? 17 + this.rand() * 9 : 11 + this.rand() * 6,
        dark, 0.5 + I * 0.3,
      );
    }
    this.spawnTreeSmoke(dt);
  }

  /** Smoke off individual trees. The sim has a "smoking" stage before a tree
   *  takes flame, and torching crowns push their own dark column, but visually
   *  nothing distinguished them - a stand of trees cooking read as tinted
   *  foliage with no smoke of its own. Small, dark, tight puffs at crown height. */
  private treeSmokers: number[] = [];
  private treeSmokeAcc = 0;
  private spawnTreeSmoke(dt: number) {
    const trees = this.sim.trees;
    if (!trees) return;
    const list = this.treeSmokers;
    list.length = 0;
    const stride = Math.max(1, Math.floor(this.sim.treeCount / 2500));
    for (let ti = 0; ti < this.sim.treeCount; ti += stride) {
      const s = trees.state[ti];
      if (s >= 2 && s <= 4) list.push(ti);
    }
    if (list.length === 0) { this.treeSmokeAcc = 0; return; }
    const perSec = Math.min(55 * (this.cfg.smokePool / 9000), list.length * 0.9);
    this.treeSmokeAcc += dt * perSec;
    let n = Math.floor(this.treeSmokeAcc);
    this.treeSmokeAcc -= n;
    if (n > 60) n = 60;
    while (n-- > 0) {
      const ti = list[(this.rand() * list.length) | 0];
      const s = trees.state[ti];
      const x = this.veg.treePos[ti * 4], y = this.veg.treePos[ti * 4 + 1], z = this.veg.treePos[ti * 4 + 2];
      const sc = this.veg.treePos[ti * 4 + 3];
      const torching = s >= 3;
      // smouldering needles make thin pale smoke; a torching crown makes a
      // dark, fast, oily column
      this.smokePool.spawn(
        x + (this.rand() - 0.5) * 1.6 * sc, y + (torching ? 7.5 : 5.5) * sc, z + (this.rand() - 0.5) * 1.6 * sc,
        (this.rand() - 0.5) * 0.8, torching ? 5.5 + this.rand() * 3 : 1.8 + this.rand() * 1.4, (this.rand() - 0.5) * 0.8,
        torching ? 1.6 + this.rand() * 1.2 : 0.7 + this.rand() * 0.6,
        torching ? 11 + this.rand() * 7 : 5 + this.rand() * 4,
        torching ? 14 + this.rand() * 8 : 9 + this.rand() * 5,
        torching ? 0.86 : 0.42, torching ? 0.62 : 0.3,
      );
    }
  }

  /** Advance sim + presentation together. Bare sim.fastForward() left a
   *  fully-grown burn scar with no plume above it, because smoke only spawns from
   *  rendered frames; skipping time should still leave the column it would have
   *  built. Also what makes fast-forwarded screenshots representative. */
  fastForward(seconds: number) {
    const chunk = 0.25;
    for (let t = 0; t < seconds; t += chunk) {
      const step = Math.min(chunk, seconds - t);
      this.sim.fastForward(step);
      this.updateFireLights(step);
      this.spawnSmoke(step);
      this.updateFlames(step);
      this.smokePool.update(step, (x, z) => this.sim.windAtWorld(x, z), this.sim.windSpeed, this.fireLightsData);
    }
  }

  /** upload the live particle prefixes — called once per frame, after every
   *  system has written its data for this frame */
  private flushParticles() {
    this.smokePool.writeTo(this.smoke, this.camera.position);
    this.smoke.flush(this.camera.position);
    this.flames.flush(this.camera.position);
    this.embers.flush(this.camera.position);
    this.ashBatch.flush(this.camera.position);
  }

  // --------------------------------------------------------------- ash
  private updateAsh(dt: number) {
    // spawn ash above burned areas near camera
    if (this.sim.burnedCells > 40 && this.ashParts.length < 380 && Math.random() < dt * 25) {
      const c = this.centroid;
      const a = Math.random() * Math.PI * 2;
      const r = Math.random() * 60;
      this.ashParts.push({
        x: c.x + Math.cos(a) * r, y: this.heightAtWorld(c.x, c.z) + 6 + Math.random() * 26,
        z: c.z + Math.sin(a) * r,
        vx: 0, vy: -0.35 - Math.random() * 0.4, vz: 0,
        life: 0, maxLife: 14 + Math.random() * 10, seed: Math.random(),
      });
    }
    const pos = this.ashBatch.aPos, data = this.ashBatch.aData;
    let n = 0;
    for (let k = this.ashParts.length - 1; k >= 0; k--) {
      const p = this.ashParts[k];
      p.life += dt;
      const w = this.sim.windAtWorld(p.x, p.z);
      p.vx += (w.x * w.s * 0.6 - p.vx) * dt;
      p.vz += (w.z * w.s * 0.6 - p.vz) * dt;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      p.x += Math.sin(p.life * 1.3 + p.seed * 9) * dt * 0.4;
      if (p.life > p.maxLife || p.y < this.heightAtWorld(p.x, p.z)) {
        this.ashParts.splice(k, 1);
        continue;
      }
      if (n < this.ashBatch.capacity) {
        pos[n * 3] = p.x; pos[n * 3 + 1] = p.y; pos[n * 3 + 2] = p.z;
        data[n * 4] = 0.09 + p.seed * 0.08;
        data[n * 4 + 1] = 0.06; // dim grey — ember shader w/ low heat reads grey-orange; use separate color? keep dim
        data[n * 4 + 2] = p.seed;
        data[n * 4 + 3] = 0.1;
        n++;
      }
    }
    this.ashBatch.count = n;
  }

  // ---------------------------------------------------------- lightning
  private pickLightningTarget() {
    // choose a dry treed spot 60-110m from origin, prefer upwind so smoke drifts across view
    for (let k = 0; k < 500; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = 60 + Math.random() * 70;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const gx = clamp(Math.floor((x / this.cfg.worldSize + 0.5) * this.sim.n), 0, this.sim.n - 1);
      const gz = clamp(Math.floor((z / this.cfg.worldSize + 0.5) * this.sim.n), 0, this.sim.n - 1);
      const i = gz * this.sim.n + gx;
      if (this.terrain.fuelType[i] === 3 && this.terrain.moisture[i] < 0.45) {
        this.intro.strikePos = new THREE.Vector3(x, this.heightAtWorld(x, z), z);
        return;
      }
    }
    this.intro.strikePos = new THREE.Vector3(50, this.heightAtWorld(50, 30), 30);
  }

  private strikeLightning() {
    const p = this.intro.strikePos!;
    this.lightningT = 0;
    this.lightningPos.copy(p);
    const height = 240;
    const pts: THREE.Vector3[] = [];
    let x = p.x, z = p.z;
    for (let y = 0; y <= height; y += height / 14) {
      pts.push(new THREE.Vector3(x, p.y + y, z));
      x += (Math.random() - 0.5) * 14;
      z += (Math.random() - 0.5) * 14;
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({ color: 0xeef2ff, transparent: true, opacity: 1 });
    this.lightningMesh = new THREE.Line(geo, mat);
    this.scene.add(this.lightningMesh);
    // thunder shake + audio
    this.rig.addShake(0.8);
  }

  private updateLightning(dt: number) {
    if (this.lightningT < 0) return;
    this.lightningT += dt;
    const lm = this.lightningMesh;
    if (!lm) return;
    const t = this.lightningT;
    const mat = lm.material as THREE.LineBasicMaterial;
    if (t < 0.08) mat.opacity = 1;
    else if (t < 0.16) mat.opacity = 0.15;
    else if (t < 0.24) mat.opacity = 0.9;
    else if (t < 0.5) mat.opacity = Math.max(0, 1 - (t - 0.24) / 0.26);
    else {
      this.scene.remove(lm);
      lm.geometry.dispose();
      mat.dispose();
      this.lightningMesh = null;
      this.lightningT = -1;
    }
  }

  // ---------------------------------------------------------- sim events
  private handleSimEvent(e: any) {
    const veg = this.veg;
    if (e.type === 'treeIgnite' || e.type === 'crownFire' || e.type === 'collapse' || e.type === 'spotFire') {
      let pos: THREE.Vector3;
      if ('tree' in e && typeof e.tree === 'number') {
        pos = new THREE.Vector3(veg.treePos[e.tree * 4], veg.treePos[e.tree * 4 + 1] + 5, veg.treePos[e.tree * 4 + 2]);
      } else {
        pos = new THREE.Vector3(e.x, this.heightAtWorld(e.x, e.z) + 2, e.z);
      }
      const weight = e.type === 'crownFire' ? 1.2 : e.type === 'spotFire' ? 1.4 : e.type === 'collapse' ? 1.0 : 0.55;
      this.eventQueue.unshift({ pos, kind: e.type, t: 0, weight });
      if (this.eventQueue.length > 24) this.eventQueue.pop();
      // event ages
      for (const ev of this.eventQueue) ev.t += 0;
    }
    if (e.type === 'collapse') {
      this.rig.addShake(0.25);
      this.audio?.triggerCollapse?.(Math.random() * 2 - 1);
    }
    if (e.type === 'spotFire' && this.testmode) {
      this.sim.forceNextSpot?.();
    }
  }

  // ------------------------------------------------------------- audio
  private updateAudio(dt: number) {
    void dt;
    if (!this.audio.isRunning) return;
    const sim = this.sim;
    const fire = Math.min(1, sim.totalIntensity / 260);
    const crown = Math.min(1, sim.crownFraction * 30);
    const ember = Math.min(1, sim.embers.length / 240);
    const cp = this.camera.position;
    let d = 1e9;
    for (let k = 0; k < this.lightClusterCount; k++) {
      const dx = this.fireLightsData[k * 4] - cp.x;
      const dz = this.fireLightsData[k * 4 + 2] - cp.z;
      d = Math.min(d, Math.hypot(dx, dz));
    }
    this.audio.setIntensity(fire, crown, ember);
    this.audio.setListenerDistance(d);
    this.audio.setWind(Math.min(1, sim.windSpeed / 16));
    this.audio.tick(dt);
  }

  // ----------------------------------------------------------- showcase
  // Scripted ~22 s capture clip: sunset drone orbit around the established fire
  // (sun swings behind the plume mid-orbit for the light-shaft moment), HARD CUT
  // to the satellite intensity-analysis overlay — the reveal that a real
  // simulation runs underneath — then a hard cut back onto the orbit, settling
  // on the exact loop-start pose so the encoded video loops on the camera.
  // The timeline advances on the same clamped dt as the sim and particles, so
  // fixed-dt stepping (stepFrame) reproduces it identically at any frame rate.
  private static readonly SHOW = {
    orbitEnd: 14,          // [0, orbitEnd)   phase 0: sunset drone orbit
    overlayEnd: 19,        // [orbitEnd, overlayEnd) phase 1: analysis overlay
    total: 22,             // [overlayEnd, total)    phase 2: return to orbit, loops
    az0: 3.75, az1: 2.30,  // orbit azimuth sweep (rad); passes the up-sun axis (~2.77) mid-shot
    // Framed for PROPAGATION, not portraiture. At the old 118-160 m radius the
    // front filled the frame and you could not see it move; pulled back and up,
    // the growing black scar behind the head — the clearest read on spread —
    // stays in shot for the whole orbit.
    r0: 205, r1: 168,      // orbit radius push-in (m)
    h0: 84, h1: 66,        // height above fire-ground during push-in (m)
    returnR: 222,          // phase-2: radial settle back onto (az0, r0, h0) — no azimuth
    returnH: 92,           //   swing, so the world edge never enters the outro frame
    lookUp: 28,            // look height above ground at fire centre — keeps the look-down
                           //   shallow (~9-12°) so sky, sun and plume top stay in frame
    ovH0: 195, ovH1: 175,  // overlay camera altitude push-in (m)
    ovTilt: 28,            // overlay camera z-offset: avoids straight-down lookAt roll
    // overlay-centre clamp: keeps every frame corner's ground ray inside the
    // 512 m world so the map edge/void never shows in the analysis shot
    ovClampX: 30, ovClampZmin: -108, ovClampZmax: 150,
    // Sim speed is what makes spread visible at all: at 1.0 the fire advanced 14
    // seconds' worth across the whole orbit — a couple of metres, i.e. nothing.
    // 14x turns the 22 s clip into ~5 minutes of fire behaviour. Ceiling is ~20:
    // FireSim.update caps at 8 ticks/frame (guard), and 30 fps * (1/12 s tick)
    // means speed > 20 clips ticks and the accumulator falls behind.
    orbitSpeed: 14.0,      // sim speed while orbiting
    overlaySpeed: 14.0,    // sim speed during the overlay hold — the front visibly advances
    windDir: -0.35,        // wind blows roughly toward the sunset sun: backlit plume
    windSpeed: 8.5,
  };
  // center: orbit pivot, FROZEN at clip start so the camera path is a pure
  // function of timeline time and the encoded video loops on an exact pose.
  // ovCenter: overlay pivot, taken fresh at the cut so the analysis shot is
  // centred on wherever the front actually is by then.
  private show = { active: false, t: 0, phase: 0, center: new THREE.Vector3(), ovCenter: new THREE.Vector3() };
  private showPose = { az: 0, r: 0, h: 0 };
  private showPos = new THREE.Vector3();
  private showLook = new THREE.Vector3();

  showcaseActive() { return this.show.active; }
  showcaseInfo() {
    return { active: this.show.active, t: this.show.t, phase: this.show.phase, total: World.SHOW.total };
  }

  /** Set up and start the showcase clip. Skips the intro, ignites if nothing is
   *  burning, fast-forwards to an established fire (front + scar + plume), and
   *  hard-cuts the camera onto the orbit's t=0 pose. */
  startShowcase(opts: { fastForward?: number } = {}) {
    const S = World.SHOW;
    if (this.intro.active) {
      this.intro.active = false;
      this.intro.done = true;
      this.onIntroDone?.();
    }
    this.sim.paused = false;
    this.sim.windDir = S.windDir;
    this.sim.windSpeed = S.windSpeed;
    // the wall-clock intro may have struck lightning before we took over —
    // a fading bolt must not hang in the clip's opening frames
    if (this.lightningMesh) {
      this.scene.remove(this.lightningMesh);
      this.lightningMesh.geometry.dispose();
      (this.lightningMesh.material as THREE.Material).dispose();
      this.lightningMesh = null;
    }
    this.lightningT = -1;
    if (this.sim.burningCells === 0) this.sim.ignite('lightning');
    // Grow the burn sim-only first, then place the camera, then run the last
    // stretch through world.fastForward so smoke/flames/lights build up with the
    // camera already on the orbit (flame spawning culls by camera distance).
    const ffTotal = opts.fastForward ?? 42;
    const ffPresent = Math.min(22, ffTotal);
    this.sim.fastForward(ffTotal - ffPresent);
    this.updateFireLights(0.25);   // establish the burning centroid for framing
    this.applyTod('sunset');
    this.setViewMode(0);
    this.sim.speed = S.orbitSpeed;
    const c = this.rigCentroid();
    this.show.center.set(c ? c.x : 0, 0, c ? c.z : 0);   // frozen orbit pivot
    this.show.t = 0;
    this.show.phase = 0;
    this.show.active = true;
    this.applyShowcaseCamera(true);
    this.fastForward(ffPresent);
    // settle eye adaptation so the clip does not open on an exposure ramp
    this.exposure = this.targetExposure = this.preset.exposure / (1 + this.fireLightAtCam * 0.55);
  }

  /** Composition-probe helper: jump the timeline clock to t seconds. The sim
   *  state is NOT advanced to match, so this is for framing checks (e.g.
   *  verifying the overlay phase without stepping through the whole orbit),
   *  not for exact playback. */
  showcaseSeek(t: number) {
    if (!this.show.active) return;
    this.show.t = clamp(t, 0, World.SHOW.total - 1e-4);
  }

  stopShowcase() {
    if (!this.show.active) return;
    this.show.active = false;
    this.sim.speed = 1;
    this.setViewMode(0);
    this.rig.setMode('drone');
  }

  /** One timeline step; called once per frame from the frame loop. */
  private updateShowcase(dt: number) {
    const S = World.SHOW;
    const sh = this.show;
    sh.t += dt;
    if (sh.t >= S.total) sh.t -= S.total;   // loop
    const phase = sh.t < S.orbitEnd ? 0 : sh.t < S.overlayEnd ? 1 : 2;
    const entered = phase !== sh.phase;
    sh.phase = phase;
    if (phase === 1) {
      if (entered) {
        // THE CUT: analysis reveal — tight overhead frame on the live front,
        // intensity false-colour, tactical perimeter + wind field, sim running
        // fast enough to watch the front advance while we hold.
        this.setViewMode(5);
        this.sim.speed = S.overlaySpeed;
        const c = this.rigCentroid();
        sh.ovCenter.set(c ? c.x : sh.center.x, 0, c ? c.z : sh.center.z);
      } else {
        // slow-track the advancing front so the overlay stays centred at 3x speed
        const c = this.rigCentroid();
        if (c) {
          const k = 1 - Math.exp(-dt * 0.3);
          sh.ovCenter.x = lerp(sh.ovCenter.x, c.x, k);
          sh.ovCenter.z = lerp(sh.ovCenter.z, c.z, k);
        }
      }
      sh.ovCenter.x = clamp(sh.ovCenter.x, -S.ovClampX, S.ovClampX);
      sh.ovCenter.z = clamp(sh.ovCenter.z, S.ovClampZmin, S.ovClampZmax);
      const u = (sh.t - S.orbitEnd) / (S.overlayEnd - S.orbitEnd);
      this.showPos.set(sh.ovCenter.x, lerp(S.ovH0, S.ovH1, u), sh.ovCenter.z + S.ovTilt);
      this.showLook.set(sh.ovCenter.x, 0, sh.ovCenter.z);
      this.rig.setScripted(this.showPos, this.showLook, entered);
      return;
    }
    if (entered) {
      this.setViewMode(0);
      this.sim.speed = S.orbitSpeed;
    }
    // hard cut only when coming BACK from the overlay; the loop wrap (2 -> 0)
    // is pose-continuous by construction
    this.applyShowcaseCamera(entered && phase === 2);
  }

  /** Orbit pose (azimuth/radius/height) as a pure function of timeline time. */
  private showcasePose(t: number, out: { az: number; r: number; h: number }) {
    const S = World.SHOW;
    if (t < S.orbitEnd) {
      const u = smoothstep(0, 1, t / S.orbitEnd);
      out.az = lerp(S.az0, S.az1, u);
      out.r = lerp(S.r0, S.r1, u);
      out.h = lerp(S.h0, S.h1, u);
    } else {
      // radial settle back onto the exact t=0 pose with zero end velocity →
      // seamless loop; azimuth held at az0 (already verified edge-safe)
      const u = smoothstep(0, 1, (t - S.overlayEnd) / (S.total - S.overlayEnd));
      out.az = S.az0;
      out.r = lerp(S.returnR, S.r0, u);
      out.h = lerp(S.returnH, S.h0, u);
    }
  }

  private applyShowcaseCamera(cut: boolean) {
    const S = World.SHOW;
    this.showcasePose(this.show.t, this.showPose);
    const { az, r, h } = this.showPose;
    const cx = this.show.center.x, cz = this.show.center.z;
    const px = cx + Math.cos(az) * r;
    const pz = cz + Math.sin(az) * r;
    const groundC = this.heightAtWorld(cx, cz);
    // height rides above BOTH the fire's ground and the terrain under the drone,
    // so the orbit cannot dip into a hillside
    const py = Math.max(this.heightAtWorld(px, pz) + 26, groundC + h);
    this.showPos.set(px, py, pz);
    this.showLook.set(cx, groundC + S.lookUp, cz);
    this.rig.setScripted(this.showPos, this.showLook, cut);
  }

  // ------------------------------------------------------------- public
  applyTod(name: string) {
    const p = TOD[name];
    if (!p) return;
    this.todName = name;
    this.preset = p;
    this.U.uSunDir.value.copy(p.sunDir);
    this.U.uSunColor.value.copy(p.sunColor);
    this.U.uSkyAmbient.value.copy(p.skyAmbient);
    this.U.uGroundAmb.value.copy(p.groundAmbient);
    this.U.uNight.value = p.night;
    // Shadow strength follows the night factor: hard afternoon shadows, long
    // strong sunset shadows, and a faint moonlight shadow after dark.
    this.U.uShadowParams.value.y = 1.0 - p.night * 0.62;
    this.targetExposure = p.exposure;
  }

  setViewMode(v: number) {
    this.U.uViewMode.value = v;
  }

  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.post?.resize(w, h, this.renderer.getPixelRatio());
  }

  ignite(mode: string) {
    this.intro.active = false;
    this.sim.ignite(mode);
    if (this.testmode) (this.sim as any).spotOverrideNext = true;
  }

  restart(density = 1, seed = Math.floor(Math.random() * 1e9)) {
    this.dispose(false);
    // Clear the scene graph before rebuilding. build() only ever adds, so every
    // restart used to leave the previous terrain, forest and particle systems in
    // the scene — drawn on top of the new ones and never freed.
    for (let i = this.scene.children.length - 1; i >= 0; i--) {
      const o = this.scene.children[i] as THREE.Mesh;
      this.scene.remove(o);
      if (o.geometry) o.geometry.dispose();
      const mat = o.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    }
    this.treeMeshes.length = 0;
    this.treeIndexMap.length = 0;
    this.rand = mulberry32(seed * 131 + 17);
    this.cfg = { ...this.cfg, seed };
    this.terrain = new Terrain(this.cfg);
    this.sim = new FireSim(this.cfg, this.terrain, seed);
    this.time = 0;
    this.eventQueue.length = 0;
    this.eventsFill.length = 0;
    this.ashParts.length = 0;
    this.fireLightsData.fill(0);
    this.lightClusterCount = 0;
    this.hasCentroid = false;
    this.lightningMesh = null;
    this.lightningT = -1;
    this.intro.active = false;
    this.intro.t = 0;
    this.intro.strikePos = null;
    this.intro.ignited = false;
    this.intro.done = true;
    this.build(density);
    this.sim.ignite('lightning');
  }

  setExtreme(on: boolean) {
    this.sim.extreme = on;
    if (on) {
      this.sim.moistureMul = 0.55;
      this.sim.windSpeed = Math.max(this.sim.windSpeed, 11);
      this.sim.humidity = 0.2;
      this.sim.recomputeThresholds();
    } else {
      this.sim.moistureMul = 1;
      this.sim.humidity = 0.45;
      this.sim.recomputeThresholds();
    }
  }

  dispose(full = true) {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    if (full) {
      this.shadowRT?.dispose();
      this.shadowRT = null;
      this.renderer.dispose();
      this.scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        const mat = m.material as THREE.Material | THREE.Material[];
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
        else if (mat) mat.dispose();
      });
    }
  }
}

function hashf(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = (h ^ (h >> 13)) | 0;
  h = Math.imul(h, 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967296;
}
