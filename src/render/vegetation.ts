import * as THREE from 'three';
import { Config, FuelType, mulberry32, clamp, saturate, lerp } from '../config';
import { Terrain } from '../sim/terrain';

// ---------------------------------------------------------------------------
// Procedural vegetation: tree geometry (trunk + canopy layers per species),
// stratified placement with clustering, grass, bushes, rocks.
// ---------------------------------------------------------------------------

export interface VegetationData {
  treePos: Float32Array;    // xyz*scale (aTree) — count*4
  treeSpecies: Uint8Array;
  treeDead: Uint8Array;
  treeMoist: Float32Array;
  treeCount: number;
  grassOffset: Float32Array;   // count*3
  grassBlade: Float32Array;    // count*4 (height, lean, phase, dryness)
  grassCount: number;
  bushOffset: Float32Array;    // count*3
  bushScale: Float32Array;     // count*4 (radius, height, phase, dry)
  bushCount: number;
  rockOffset: Float32Array;    // count*3
  rockScale: Float32Array;     // count*4
  rockCount: number;
}

export function buildVegetation(cfg: Config, terrain: Terrain, densityMul: number): VegetationData {
  const rng = mulberry32(cfg.seed * 101 + 9);
  const n = cfg.gridN;
  const W = cfg.worldSize;
  const half = W / 2;

  // ---------------- trees: stratified by forest field with jittered clusters
  // Sample candidate points; accept by local forest density + species rules.
  const targetTrees = Math.round(cfg.treeCount * densityMul);
  const treePos = new Float32Array(targetTrees * 4);
  const treeSpecies = new Uint8Array(targetTrees);
  const treeDead = new Uint8Array(targetTrees);
  const treeMoist = new Float32Array(targetTrees);
  let tc = 0;
  const minDist2 = (2.6 * 2.6) * (1 / Math.max(0.3, densityMul)); // looser when denser
  const gridCell = 4; // coarse hash for spacing
  const bins = new Map<number, number[]>();
  const binAt = (x: number, z: number) => {
    const bx = Math.floor((x + half) / gridCell), bz = Math.floor((z + half) / gridCell);
    return bx * 4096 + bz;
  };
  const cellOf = (gx: number, gz: number) => gz * n + gx;

  let attempts = 0;
  const maxAttempts = targetTrees * 90;
  while (tc < targetTrees && attempts < maxAttempts) {
    attempts++;
    const u = rng(), v = rng();
    const x = (u - 0.5) * W, z = (v - 0.5) * W;
    const gx = clamp(Math.floor((x / W + 0.5) * n), 0, n - 1);
    const gz = clamp(Math.floor((z / W + 0.5) * n), 0, n - 1);
    const ci = cellOf(gx, gz);
    const fo = terrain.forest[ci];
    if (terrain.fuelType[ci] === FuelType.Rock) continue;
    // cluster acceptance: dense forest accepts most, open field rare lonely trees
    const pTree = Math.pow(fo, 1.35) * 0.96 + 0.02;
    if (rng() > pTree) continue;
    // spacing
    const bx = binAt(x, z);
    let ok = true;
    for (let dz = -1; dz <= 1 && ok; dz++) {
      for (let dx = -1; dx <= 1 && ok; dx++) {
        const arr = bins.get(bx + dx * 4096 * 0 + (dx !== 0 || dz !== 0 ? dx * 4096 + dz : 0));
        void arr;
      }
    }
    // (simpler: linear scan of 3x3 bins)
    const bxs = Math.floor((x + half) / gridCell), bzs = Math.floor((z + half) / gridCell);
    for (let dzz = -1; dzz <= 1 && ok; dzz++) {
      for (let dxx = -1; dxx <= 1 && ok; dxx++) {
        const key = (bxs + dxx) * 4096 + (bzs + dzz);
        const arr = bins.get(key);
        if (!arr) continue;
        for (let k = 0; k < arr.length; k++) {
          const j = arr[k];
          const dx = treePos[j * 4] - x, dz2 = treePos[j * 4 + 2] - z;
          if (dx * dx + dz2 * dz2 < minDist2) { ok = false; break; }
        }
      }
    }
    if (!ok) continue;

    const h = terrain.height[ci];
    // species by moisture: pine on dry, fir mid, broadleaf in moist valleys, snags scattered
    const m = terrain.moisture[ci];
    let sp: number = 0;
    const rr = rng();
    if (m < 0.34) sp = rr < 0.8 ? 0 : 3;               // dry: pine + snags
    else if (m < 0.5) sp = rr < 0.55 ? 0 : rr < 0.9 ? 1 : 3;
    else sp = rr < 0.5 ? 1 : rr < 0.85 ? 2 : 3;
    const dead = sp === 3 ? 1 : (rng() < 0.055 ? 1 : 0);
    if (dead) sp = 3;
    // scale variation by age — mature stand: most trees 12-20 m, few suppressed saplings
    const age = 0.75 + Math.pow(rng(), 1.6) * 0.75;
    const scale = age * lerp(1.05, 1.5, fo);
    treePos[tc * 4] = x;
    treePos[tc * 4 + 1] = h - 0.15;
    treePos[tc * 4 + 2] = z;
    treePos[tc * 4 + 3] = scale;
    treeSpecies[tc] = sp;
    treeDead[tc] = dead;
    treeMoist[tc] = clamp(m * (0.8 + rng() * 0.4), 0.05, 0.95);
    const key = bxs * 4096 + bzs;
    let arr = bins.get(key);
    if (!arr) { arr = []; bins.set(key, arr); }
    arr.push(tc);
    tc++;
  }

  // ---------------- grass: dense where fuelType grass/litter, dry by moisture
  const targetGrass = Math.round(cfg.grassPatches * densityMul);
  const grassOffset = new Float32Array(targetGrass * 3);
  const grassBlade = new Float32Array(targetGrass * 4);
  let gc = 0;
  for (let k = 0; k < targetGrass * 3 && gc < targetGrass; k++) {
    const u = rng(), v = rng();
    const x = (u - 0.5) * W, z = (v - 0.5) * W;
    const gx = clamp(Math.floor(u * n), 0, n - 1);
    const gz = clamp(Math.floor(v * n), 0, n - 1);
    const ci = cellOf(gx, gz);
    const ft = terrain.fuelType[ci];
    if (ft === FuelType.Rock) continue;
    if (ft === FuelType.Tree && rng() < 0.5) continue;   // some grass under canopy
    const fo = terrain.forest[ci];
    if (rng() > 0.3 + fo * 0.5) continue;
    const h = terrain.height[ci];
    grassOffset[gc * 3] = x; grassOffset[gc * 3 + 1] = h; grassOffset[gc * 3 + 2] = z;
    const dry = clamp(1.15 - terrain.moisture[ci] * 1.5, 0.05, 1);
    grassBlade[gc * 4] = 0.35 + rng() * 0.75;
    grassBlade[gc * 4 + 1] = rng() * Math.PI * 2;
    grassBlade[gc * 4 + 2] = rng();
    grassBlade[gc * 4 + 3] = dry;
    gc++;
  }

  // ---------------- bushes: thickets at forest edges (fo ~ 0.25..0.55)
  const targetBush = Math.round(cfg.bushCount * densityMul);
  const bushOffset = new Float32Array(targetBush * 3);
  const bushScale = new Float32Array(targetBush * 4);
  let bc = 0;
  for (let k = 0; k < targetBush * 8 && bc < targetBush; k++) {
    const u = rng(), v = rng();
    const x = (u - 0.5) * W, z = (v - 0.5) * W;
    const gx = clamp(Math.floor(u * n), 0, n - 1);
    const gz = clamp(Math.floor(v * n), 0, n - 1);
    const ci = cellOf(gx, gz);
    if (terrain.fuelType[ci] === FuelType.Rock) continue;
    const fo = terrain.forest[ci];
    // edges: moderate forest field
    const edge = 1 - Math.abs(fo - 0.38) * 2.6;
    if (edge < 0 || rng() > edge * 0.75) continue;
    const h = terrain.height[ci];
    bushOffset[bc * 3] = x; bushOffset[bc * 3 + 1] = h; bushOffset[bc * 3 + 2] = z;
    bushScale[bc * 4] = 0.7 + rng() * 1.1;
    bushScale[bc * 4 + 1] = 0.7 + rng() * 0.9;
    bushScale[bc * 4 + 2] = rng();
    bushScale[bc * 4 + 3] = clamp(1.1 - terrain.moisture[ci] * 1.3, 0.05, 1);
    bc++;
  }

  // ---------------- rocks: on rocky slopes + scattered boulders
  const rockOffset = new Float32Array(cfg.rockCount * 3);
  const rockScale = new Float32Array(cfg.rockCount * 4);
  let rc = 0;
  for (let k = 0; k < cfg.rockCount * 9 && rc < cfg.rockCount; k++) {
    const u = rng(), v = rng();
    const x = (u - 0.5) * W, z = (v - 0.5) * W;
    const gx = clamp(Math.floor(u * n), 0, n - 1);
    const gz = clamp(Math.floor(v * n), 0, n - 1);
    const ci = cellOf(gx, gz);
    const rk = terrain.rocky[ci];
    if (rng() > 0.15 + rk * 0.85) continue;
    const h = terrain.height[ci];
    rockOffset[rc * 3] = x; rockOffset[rc * 3 + 1] = h - 0.2 * rng(); rockOffset[rc * 3 + 2] = z;
    rockScale[rc * 4] = (0.5 + Math.pow(rng(), 2.2) * 3.2) * (0.6 + rk);
    rockScale[rc * 4 + 1] = (0.4 + rng() * 0.5);
    rockScale[rc * 4 + 2] = rng() * Math.PI * 2;
    rockScale[rc * 4 + 3] = rng();
    rc++;
  }

  return {
    treePos, treeSpecies, treeDead, treeMoist, treeCount: tc,
    grassOffset, grassBlade, grassCount: gc,
    bushOffset, bushScale, bushCount: bc,
    rockOffset, rockScale, rockCount: rc,
  };
}

// ---------------------------------------------------------------------------
// Tree geometry.
//
// Conifers are built the way a real one is: a tapered trunk plus whorls of
// branches, each branch a drooping spray that tapers to a tip. The silhouette is
// what makes a tree readable, and a spray of branches gives you a ragged, spiky
// outline. The previous version stacked smooth 10x5 hemispheres, which at any
// close range showed up as metre-wide flat facets - the "giant flat leaves" look.
//
// Broadleaves fork into a few real branches carrying clusters of leaf blobs.
//
// Attributes: position, normal, aPart (0 trunk / 1 foliage), aUv (u across a
// frond, v along it - the fragment shader erodes the outline with it so the
// foliage breaks into clumps instead of ending on a straight polygon edge).
// Authored normals are kept deliberately: computeVertexNormals() on this kind of
// geometry averages across the sprays and flattens all the shading out.
// ---------------------------------------------------------------------------

export function buildTreeGeometry(species: number, rng: () => number): THREE.BufferGeometry {
  const pos: number[] = [];
  const norm: number[] = [];
  const parts: number[] = [];
  const idx: number[] = [];
  const uv: number[] = [];

  const push = (p: THREE.Vector3, nn: THREE.Vector3, part: number, u = 0.5, v = 0.5) => {
    pos.push(p.x, p.y, p.z); norm.push(nn.x, nn.y, nn.z); parts.push(part); uv.push(u, v);
    return pos.length / 3 - 1;
  };

  // ---- a drooping branch spray: 3 tapering quads along a curved spine -------
  const V = THREE.Vector3;
  const frond = (
    base: THREE.Vector3, dirX: number, dirZ: number, len: number,
    droop: number, rise: number, width: number, part = 1,
  ) => {
    const dir = new V(dirX, 0, dirZ).normalize();
    const side = new V(-dir.z, 0, dir.x);
    // spine: lifts off the trunk, then bends over and hangs at the tip
    const spine = [0, 0.42, 0.76, 1].map((t) => base.clone()
      .addScaledVector(dir, len * t)
      .add(new V(0, rise * len * Math.sin(t * 2.2) - droop * len * t * t, 0)));
    const w = [0.34, 0.40, 0.26, 0.03].map((k) => k * width);
    const rows: number[][] = [];
    for (let s = 0; s < 4; s++) {
      const v = s / 3;
      // normal tilts with the droop so lighting reads as a surface, not a card
      const nrm = new V(-dir.x * droop * 0.5, 1, -dir.z * droop * 0.5).normalize();
      rows.push([
        push(spine[s].clone().addScaledVector(side, -w[s]), nrm, part, 0, v),
        push(spine[s].clone().addScaledVector(side, w[s]), nrm, part, 1, v),
      ]);
    }
    for (let s = 0; s < 3; s++) {
      const [a, b] = rows[s], [c, d] = rows[s + 1];
      idx.push(a, b, d, a, d, c);
    }
  };

  // --- trunk: tapered, slightly bent cylinder
  // conifers carry their crown on a tall bole; broadleaves fork lower down
  const trunkH = species === 0 ? 8.2 + rng() * 1.8
    : species === 1 ? 7.0 + rng() * 1.6
      : species === 2 ? 5.2 + rng() * 1.4
        : 5.0 + rng() * 2.0;
  const r0 = 0.16 + rng() * 0.12;
  const segH = 5, segR = 7;
  const bendX = (rng() - 0.5) * 0.35, bendZ = (rng() - 0.5) * 0.35;
  const trunkRing: number[][] = [];
  for (let i = 0; i <= segH; i++) {
    const t = i / segH;
    const y = t * trunkH;
    const r = r0 * (1 - t * 0.55) * (species === 3 ? 0.7 : 1);
    const off = new THREE.Vector3(bendX * t * t, 0, bendZ * t * t);
    const ring: number[] = [];
    for (let j = 0; j < segR; j++) {
      const a = (j / segR) * Math.PI * 2;
      const wob = 1 + (Math.sin(a * 3 + rng() * 6) * 0.07);
      const p = new THREE.Vector3(Math.cos(a) * r * wob, y, Math.sin(a) * r * wob).add(off);
      const nrm = new THREE.Vector3(Math.cos(a), 0.12, Math.sin(a)).normalize();
      ring.push(push(p, nrm, 0));
    }
    trunkRing.push(ring);
  }
  for (let i = 0; i < segH; i++) {
    for (let j = 0; j < segR; j++) {
      const j2 = (j + 1) % segR;
      const a = trunkRing[i][j], b = trunkRing[i][j2], c = trunkRing[i + 1][j2], d = trunkRing[i + 1][j];
      idx.push(a, b, c, a, c, d);
    }
  }

  // --- crown -------------------------------------------------------------
  const canopyBase = trunkH * (species === 0 ? 0.30 : species === 1 ? 0.26 : 0.52);
  if (species === 0 || species === 1) {
    // CONIFER: whorls of drooping branch sprays. Radius follows a cone profile,
    // whorls are rotated by the golden angle so branches interleave instead of
    // stacking into rings, and each spray droops more the longer it is.
    const isPine = species === 0;
    const whorls = isPine ? 10 : 9;
    const rMax = (isPine ? 2.9 : 3.4) * (0.88 + rng() * 0.24);
    const droop = isPine ? 0.30 : 0.20;
    const crownTop = trunkH * 1.0;
    for (let wI = 0; wI < whorls; wI++) {
      const t = wI / (whorls - 1);
      const y = canopyBase + t * (crownTop - canopyBase);
      // cone taper, slightly convex so the lower skirt stays broad
      const R = rMax * (Math.pow(1 - t, 0.78) * 0.94 + 0.09) * (0.9 + rng() * 0.2);
      if (R < 0.12) continue;
      const branches = 7 + ((rng() * 3) | 0);
      const a0 = wI * 2.39996 + rng() * 0.5;         // golden angle per whorl
      const tx = bendX * (y / trunkH) * (y / trunkH), tz = bendZ * (y / trunkH) * (y / trunkH);
      for (let b = 0; b < branches; b++) {
        const a = a0 + (b / branches) * Math.PI * 2 + (rng() - 0.5) * 0.35;
        const len = R * (0.82 + rng() * 0.36);
        const base = new THREE.Vector3(tx + Math.cos(a) * r0 * 0.6, y + (rng() - 0.5) * 0.18, tz + Math.sin(a) * r0 * 0.6);
        frond(base, Math.cos(a), Math.sin(a), len, droop * (0.7 + rng() * 0.6), 0.11, len * (0.85 + rng() * 0.3));
      }
    }
    // leader: the shoot that closes the top, otherwise the cone looks decapitated
    const leadBase = new THREE.Vector3(bendX, crownTop - 0.25, bendZ);
    for (let b = 0; b < 3; b++) {
      const a = b * 2.1 + rng();
      frond(leadBase, Math.cos(a) * 0.35, Math.sin(a) * 0.35, 0.85 + rng() * 0.4, -0.15, 0.5, 0.42);
    }
  } else if (species === 2) {
    // BROADLEAF: fork into real branches, hang clustered leaf blobs off them
    const nb = 4 + ((rng() * 2) | 0);
    const blobAt = (c: THREE.Vector3, rad: number, flat = 0.52) => {
      const segs = 7, rings = 4;
      const ringIdx: number[][] = [];
      for (let ri = 0; ri <= rings; ri++) {
        const phi = (ri / rings) * Math.PI;          // full sphere, squashed
        const ring: number[] = [];
        for (let j = 0; j < segs; j++) {
          const a = (j / segs) * Math.PI * 2;
          // lumpy: per-vertex radius jitter keeps the blob from reading as a ball
          const rr = rad * Math.sin(phi) * (0.78 + rng() * 0.42);
          const p = new THREE.Vector3(
            c.x + Math.cos(a) * rr * 1.25,
            c.y + Math.cos(phi) * rad * flat,
            c.z + Math.sin(a) * rr * 1.25,
          );
          const nrm = p.clone().sub(c).normalize();
          ring.push(push(p, nrm, 1, j / segs, ri / rings));
        }
        ringIdx.push(ring);
      }
      for (let ri = 0; ri < rings; ri++) {
        for (let j = 0; j < segs; j++) {
          const j2 = (j + 1) % segs;
          idx.push(ringIdx[ri][j], ringIdx[ri][j2], ringIdx[ri + 1][j2],
                   ringIdx[ri][j], ringIdx[ri + 1][j2], ringIdx[ri + 1][j]);
        }
      }
    };
    for (let b = 0; b < nb; b++) {
      const a = b * 2.39996 + rng() * 0.6;
      const up = 0.55 + rng() * 0.45;
      const len = 1.5 + rng() * 1.1;
      const dir = new THREE.Vector3(Math.cos(a), up, Math.sin(a)).normalize();
      const start = new THREE.Vector3(bendX * 0.7, trunkH * (0.62 + rng() * 0.22), bendZ * 0.7);
      // tapered limb
      const seg = 3, sides = 5, rr0 = r0 * 0.55;
      const rings: number[][] = [];
      for (let s = 0; s <= seg; s++) {
        const st = s / seg;
        const c = start.clone().addScaledVector(dir, st * len);
        const rr = rr0 * (1 - st * 0.7);
        const ring: number[] = [];
        for (let j = 0; j < sides; j++) {
          const aa = (j / sides) * Math.PI * 2;
          const sideV = new THREE.Vector3(Math.cos(aa), 0, Math.sin(aa));
          ring.push(push(c.clone().addScaledVector(sideV, rr), sideV, 0, j / sides, st));
        }
        rings.push(ring);
      }
      for (let s = 0; s < seg; s++) {
        for (let j = 0; j < sides; j++) {
          const j2 = (j + 1) % sides;
          idx.push(rings[s][j], rings[s][j2], rings[s + 1][j2], rings[s][j], rings[s + 1][j2], rings[s + 1][j]);
        }
      }
      // leaf clusters along the limb — several smaller blobs read as foliage,
      // where two big ones read as a pair of spheres
      const tip = start.clone().addScaledVector(dir, len);
      blobAt(tip, 0.78 + rng() * 0.34);
      blobAt(start.clone().addScaledVector(dir, len * 0.70), 0.62 + rng() * 0.3);
      blobAt(start.clone().addScaledVector(dir, len * 0.45)
        .add(new THREE.Vector3((rng() - 0.5) * 0.6, 0.2 + rng() * 0.3, (rng() - 0.5) * 0.6)), 0.5 + rng() * 0.26);
    }
    // crown filler over the fork so there is no hole looking straight down
    blobAt(new THREE.Vector3(bendX, trunkH * 1.02, bendZ), 0.95 + rng() * 0.35);
  } else {
    // snag: bare broken trunk + few branch stubs
    const nb = 2 + ((rng() * 3) | 0);
    for (let b = 0; b < nb; b++) {
      const t = 0.4 + rng() * 0.5;
      const y = t * trunkH;
      const a = rng() * Math.PI * 2;
      const len = 0.7 + rng() * 1.1;
      const dir = new THREE.Vector3(Math.cos(a), 0.35 + rng() * 0.4, Math.sin(a)).normalize();
      const start = new THREE.Vector3(bendX * t * t + Math.cos(a) * r0, y, bendZ * t * t + Math.sin(a) * r0);
      const seg = 3;
      const prevRing: number[][] = [];
      const rr0 = 0.05 + rng() * 0.04;
      for (let s = 0; s <= seg; s++) {
        const st = s / seg;
        const c = start.clone().add(dir.clone().multiplyScalar(st * len));
        const rr = rr0 * (1 - st * 0.6);
        const ring: number[] = [];
        for (let j = 0; j < 5; j++) {
          const aa = (j / 5) * Math.PI * 2;
          const side = new THREE.Vector3(Math.cos(aa), 0, Math.sin(aa));
          const p = c.clone().add(side.multiplyScalar(rr));
          ring.push(push(p, side, 0));
        }
        prevRing.push(ring);
      }
      for (let s = 0; s < seg; s++) {
        for (let j = 0; j < 5; j++) {
          const j2 = (j + 1) % 5;
          idx.push(prevRing[s][j], prevRing[s][j2], prevRing[s + 1][j2], prevRing[s][j], prevRing[s + 1][j2], prevRing[s + 1][j]);
        }
      }
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(parts, 1));
  g.setAttribute('aUv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  // No computeVertexNormals(): the authored normals carry the branch droop and
  // the blob curvature. Recomputing averages them across the sprays and the
  // whole crown flattens into one shade of green.
  return g;
}

/** single blade / tuft geometry for grass (3 crossing quads) */
export function buildGrassTuftGeometry(): THREE.BufferGeometry {
  const pos: number[] = []; const uv: number[] = []; const idx: number[] = [];
  const quads = 3;
  for (let q = 0; q < quads; q++) {
    const a = (q / quads) * Math.PI + 0.4;
    const dx = Math.cos(a) * 0.5, dz = Math.sin(a) * 0.5;
    const w = 0.16 + q * 0.02;
    const base = pos.length / 3;
    // blade quad: from ground (y0) to tip (y1), tilted slightly along its dir
    pos.push(-dx * w, 0, -dz * w); uv.push(0, 0);
    pos.push(dx * w, 0, dz * w); uv.push(1, 0);
    pos.push(dx * w * 0.4 + dx * 0.45, 1, dz * w * 0.4 + dz * 0.45); uv.push(1, 1);
    pos.push(-dx * w * 0.4 + dx * 0.45, 1, -dz * w * 0.4 + dz * 0.45); uv.push(0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/** bush: 3-4 noisy spheres */
export function buildBushGeometry(rng: () => number): THREE.BufferGeometry {
  const pos: number[] = []; const norm: number[] = []; const idx: number[] = [];
  const blobs = 3 + ((rng() * 2) | 0);
  for (let b = 0; b < blobs; b++) {
    const cx = (rng() - 0.5) * 1.1, cz = (rng() - 0.5) * 1.1;
    const cy = 0.35 + rng() * 0.5;
    const r = 0.45 + rng() * 0.4;
    const segs = 7, rings = 4;
    const ringIdx: number[][] = [];
    for (let ri = 0; ri <= rings; ri++) {
      const phi = -0.25 + (ri / rings) * (Math.PI * 0.5 + 0.25);
      const ring: number[] = [];
      for (let j = 0; j < segs; j++) {
        const a = (j / segs) * Math.PI * 2;
        const wob = 1 + (rng() - 0.5) * 0.3;
        const rr = Math.cos(phi) * r * wob;
        const p = new THREE.Vector3(cx + Math.cos(a) * rr, cy + Math.sin(phi) * r * 0.8, cz + Math.sin(a) * rr);
        const nrm = new THREE.Vector3(p.x - cx, p.y - cy, p.z - cz).normalize();
        ring.push(pos.length / 3);
        pos.push(p.x, p.y, p.z); norm.push(nrm.x, nrm.y, nrm.z);
      }
      ringIdx.push(ring);
    }
    for (let ri = 0; ri < rings; ri++) {
      for (let j = 0; j < segs; j++) {
        const j2 = (j + 1) % segs;
        const a = ringIdx[ri][j], b2 = ringIdx[ri][j2], c = ringIdx[ri + 1][j2], d = ringIdx[ri + 1][j];
        idx.push(a, b2, c, a, c, d);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
  g.setIndex(idx);
  return g;
}

/** rock: displaced icosphere */
export function buildRockGeometry(rng: () => number): THREE.BufferGeometry {
  const g0 = new THREE.IcosahedronGeometry(1, 1);
  const p = g0.attributes.position as THREE.BufferAttribute;
  const v = new THREE.Vector3();
  const offs: number[] = [];
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const h = Math.sin(v.x * 3.1 + rng() * 2) * Math.cos(v.z * 2.7 + rng() * 2) * 0.22 + (rng() - 0.5) * 0.1;
    offs.push(1 + h);
  }
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).multiplyScalar(offs[i]);
    v.y *= 0.55 + rng() * 0.2;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g0.computeVertexNormals();
  return g0;
}
