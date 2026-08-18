import * as THREE from 'three';
import { Config } from '../config';
import { Terrain } from '../sim/terrain';
import { TERRAIN_VERT, TERRAIN_FRAG, SKY_VERT, SKY_FRAG } from './shaders';

// Scene-object builders + the shared uniform record handed to every material
// (three.js keeps uniform objects by reference, so one update hits all).

export interface SharedUniforms {
  uTime: { value: number };
  uCamPos: { value: THREE.Vector3 };
  uSunDir: { value: THREE.Vector3 };
  uSunColor: { value: THREE.Color };
  uSkyAmbient: { value: THREE.Color };
  uGroundAmb: { value: THREE.Color };
  uNight: { value: number };
  uFireTex: { value: THREE.DataTexture | null };
  uGridN: { value: number };
  uWorldSize: { value: number };
  uFireLights: { value: Float32Array };
  uFireCount: { value: number };
  /** sun shadow map: depth texture rendered from the light's ortho camera */
  uShadowMap: { value: THREE.Texture | null };
  /** world -> shadow map space ([0,1]^3) */
  uShadowMat: { value: THREE.Matrix4 };
  /** x: 1/resolution, y: strength (0 disables), z: world metres per texel, w: depth bias in [0,1] depth units */
  uShadowParams: { value: THREE.Vector4 };
  uWind: { value: THREE.Vector3 };
  uViewMode: { value: number };
  uMoistureTex: { value: THREE.DataTexture | null };
  uMoonDir: { value: THREE.Vector3 };
  uTreeScale: { value: number };
  uGrassScale: { value: number };
  uNoiseTex: { value: THREE.DataTexture | null };
}

// ---------------------------------------------------------------------------
// Baked tileable fBm noise. The smoke and flame fragment shaders used to call
// a 5-octave procedural fbm() up to six times per fragment; on plume-sized
// quads that is ~100 hash evaluations per pixel per layer and it dominated the
// frame. Sampling a prebaked tile gives the same organic character for two
// texture fetches. Channels are decorrelated so one texture feeds several
// independent noise lookups:
//   r 5-octave fBm   g 5-octave fBm (offset domain)   b fine 1-octave   a coarse
// ---------------------------------------------------------------------------
const NOISE_TILE = 256;
/** one baked tile spans this many shader-space units (see nz() in shaders) */
export const NOISE_SPAN = 16;

export function makeNoiseTexture(): THREE.DataTexture {
  const N = NOISE_TILE;
  const data = new Uint8Array(N * N * 4);
  // periodic value noise: lattice hashes wrap at `period`, so the tile seams match
  const hash = (x: number, y: number, period: number, salt: number) => {
    const xi = ((x % period) + period) % period;
    const yi = ((y % period) + period) % period;
    let h = (xi * 374761393 + yi * 668265263 + salt * 981039) | 0;
    h = (h ^ (h >> 13)) | 0;
    h = Math.imul(h, 1274126177) | 0;
    return ((h ^ (h >> 16)) >>> 0) / 4294967296;
  };
  const vnoise = (x: number, y: number, period: number, salt: number) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash(xi, yi, period, salt), b = hash(xi + 1, yi, period, salt);
    const c = hash(xi, yi + 1, period, salt), d = hash(xi + 1, yi + 1, period, salt);
    return (a + (b - a) * u) + ((c + (d - c) * u) - (a + (b - a) * u)) * v;
  };
  // fBm with a periodic lattice: base frequency doubles per octave, and so does
  // the wrap period, which keeps every octave tileable across the same tile.
  const fbmP = (x: number, y: number, baseFreq: number, octaves: number, salt: number) => {
    let amp = 0.5, freq = baseFreq, sum = 0, norm = 0;
    for (let o = 0; o < octaves; o++) {
      sum += amp * vnoise(x * freq, y * freq, Math.round(freq), salt + o * 17);
      norm += amp;
      amp *= 0.5; freq *= 2;
    }
    return sum / norm;
  };
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = x / N, v = y / N;
      const i = (y * N + x) * 4;
      data[i]     = fbmP(u, v, 4, 5, 1) * 255;
      data[i + 1] = fbmP(u, v, 4, 5, 977) * 255;
      data[i + 2] = vnoise(u * 16, v * 16, 16, 313) * 255;
      data[i + 3] = fbmP(u, v, 2, 3, 55) * 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export function makeSharedUniforms(cfg: Config): SharedUniforms {
  return {
    uTime: { value: 0 },
    uCamPos: { value: new THREE.Vector3() },
    uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3).normalize() },
    uSunColor: { value: new THREE.Color(1, 0.96, 0.86) },
    uSkyAmbient: { value: new THREE.Color(0.3, 0.4, 0.55) },
    uGroundAmb: { value: new THREE.Color(0.2, 0.17, 0.13) },
    uNight: { value: 0 },
    uFireTex: { value: null },
    uGridN: { value: cfg.gridN },
    uWorldSize: { value: cfg.worldSize },
    uFireLights: { value: new Float32Array(32) },
    uFireCount: { value: 0 },
    uShadowMap: { value: null },
    uShadowMat: { value: new THREE.Matrix4() },
    uShadowParams: { value: new THREE.Vector4(1 / 2048, 0, 0.107, 0.0002) },
    uWind: { value: new THREE.Vector3(3, 0, 1) },
    uViewMode: { value: 0 },
    uMoistureTex: { value: null },
    uMoonDir: { value: new THREE.Vector3(-0.4, 0.55, -0.62).normalize() },
    uTreeScale: { value: 1.0 },
    uGrassScale: { value: 1.0 },
    uNoiseTex: { value: makeNoiseTexture() },
  };
}

export function buildTerrainMesh(cfg: Config, terrain: Terrain, U: SharedUniforms) {
  const seg = cfg.terrainSegments;
  const geo = new THREE.PlaneGeometry(cfg.worldSize, cfg.worldSize, seg, seg);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    pos.setY(i, terrain.heightAt(pos.getX(i) / cfg.worldSize + 0.5, pos.getZ(i) / cfg.worldSize + 0.5));
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();

  const mat = new THREE.ShaderMaterial({
    uniforms: U as unknown as Record<string, THREE.IUniform>,
    vertexShader: TERRAIN_VERT,
    fragmentShader: TERRAIN_FRAG,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;

  const n = cfg.gridN;
  const eco = new Uint8Array(n * n * 4);
  for (let i = 0; i < n * n; i++) {
    eco[i * 4] = terrain.moisture[i] * 255;
    eco[i * 4 + 1] = (terrain.rocky[i] * 0.65 + terrain.slope[i] * 0.35) * 255;
    eco[i * 4 + 2] = terrain.fuelLoad[i] * 255;
    eco[i * 4 + 3] = 255;
  }
  const ecoTex = new THREE.DataTexture(eco, n, n, THREE.RGBAFormat);
  ecoTex.magFilter = THREE.LinearFilter;
  ecoTex.minFilter = THREE.LinearFilter;
  ecoTex.needsUpdate = true;

  const fireData = new Uint8Array(n * n * 4);
  const fireTex = new THREE.DataTexture(fireData, n, n, THREE.RGBAFormat);
  fireTex.magFilter = THREE.LinearFilter;
  fireTex.minFilter = THREE.LinearFilter;
  fireTex.needsUpdate = true;

  return { mesh, fireTex, ecoTex, fireData };
}

export function buildSkyMesh(U: SharedUniforms) {
  const geo = new THREE.SphereGeometry(3600, 32, 16);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: U.uSunDir, uSunColor: U.uSunColor, uNight: U.uNight,
      uTime: U.uTime, uMoonDir: U.uMoonDir,
    } as unknown as Record<string, THREE.IUniform>,
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -100;
  return mesh;
}
