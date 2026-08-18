// Bush and rock shaders (split out to keep shaders.ts manageable).

import { SHADOW_GLSL } from './shaders';

// noise helpers shared by the lit and depth fragment shaders in this file
const BR_NOISE = /* glsl */`
  float hash12(vec2 p){
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float vnoise(vec2 p){
    vec2 i = floor(p), f = fract(p);
    vec2 u = f*f*(3.0-2.0*f);
    float a = hash12(i);
    float b = hash12(i+vec2(1.0,0.0));
    float c = hash12(i+vec2(0.0,1.0));
    float d = hash12(i+vec2(1.0,1.0));
    return mix(mix(a,b,u.x), mix(c,d,u.x), u.y);
  }
`;

// Shared instance transform: placement, scale, wind gust. Factored out so the
// shadow depth pass displaces vertices exactly like the lit pass.
const BUSH_TRANSFORM = /* glsl */`
  attribute vec3 aOffset;
  attribute vec4 aScale; // r, h, phase, dry
  uniform float uTime;
  uniform vec3 uWind;
  vec3 bushWorldPos(vec3 position){
    vec3 wp = position;
    float h = aScale.y;
    float up = clamp(position.y / 1.4, 0.0, 1.0);
    vec2 wd = normalize(uWind.xz + vec2(1e-4));
    float gust = 0.5 + 0.5*sin(uTime*1.4 + aScale.z*6.2831 + dot(aOffset.xz, wd)*0.2);
    wp.xz += wd * up*up * (0.06 + 0.3*gust*length(uWind.xz)/9.0) * h;
    wp.xz *= aScale.x;
    wp.y *= h;
    wp += aOffset;
    return wp;
  }
`;

// Shared rim-erosion cutout (lit + depth pass): keeps the cast shadow ragged
// like the drawn scrub instead of a clean sphere outline. Player camera on
// purpose, in both passes, so shadow matches what is drawn.
const BUSH_CUTOUT = /* glsl */`
  uniform vec3 uCamPos;
  bool bushDiscard(vec3 world, vec3 N, float seed){
    vec3 Vv = normalize(uCamPos - world);
    float rim = 1.0 - abs(dot(normalize(N), Vv));
    float leafN = vnoise(vec2(world.x*3.1 + seed*57.0, world.z*3.1 - world.y*2.0));
    float keepB = clamp(0.5 + (leafN - 0.5) * 2.2, 0.0, 1.0);
    float cutB = (0.05 + 0.42 * pow(rim, 2.2)) * (1.0 - smoothstep(20.0, 55.0, distance(uCamPos, world)));
    return keepB < cutB;
  }
`;

export const BUSH_VERT = /* glsl */`
  ${BUSH_TRANSFORM}
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vDry;
  varying float vSeed;
  void main(){
    vDry = aScale.w;
    vSeed = aScale.z;
    vec3 wp = bushWorldPos(position);
    vWorld = wp;
    vNormal = normalize(normal);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

export const BUSH_FRAG = /* glsl */`
  ${BR_NOISE}
  ${BUSH_CUTOUT}
  ${SHADOW_GLSL}
  uniform vec3 uSunDir, uSunColor, uSkyAmbient, uGroundAmb;
  uniform float uNight, uTime;
  uniform sampler2D uFireTex;
  uniform float uGridN, uWorldSize;
  uniform vec4 uFireLights[8];
  uniform int uFireCount;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vDry;
  varying float vSeed;
  float fbm(vec2 p){
    float v = 0.0, a = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for(int i=0;i<4;i++){ v += a*vnoise(p); p = rot*p*2.03; a *= 0.5; }
    return v;
  }
  vec3 fireRamp(float t){
    t = clamp(t, 0.0, 1.0);
    vec3 c = vec3(0.0);
    c = mix(c, vec3(0.35, 0.008, 0.0), smoothstep(0.0, 0.22, t));
    c = mix(c, vec3(1.0, 0.16, 0.01), smoothstep(0.15, 0.5, t));
    c = mix(c, vec3(1.0, 0.45, 0.05), smoothstep(0.4, 0.72, t));
    c = mix(c, vec3(1.0, 0.8, 0.25), smoothstep(0.65, 0.9, t));
    c = mix(c, vec3(1.0, 0.98, 0.75), smoothstep(0.85, 1.0, t));
    return c;
  }
  vec3 fireLightAt(vec3 pos, vec4 fireLights[8], int fireCount, float maxDist){
    vec3 sum = vec3(0.0);
    for(int i=0;i<8;i++){
      if(i>=fireCount) break;
      vec4 L = fireLights[i];
      float d = distance(pos, L.xyz);
      float a = L.w / (1.0 + d*d*0.02);
      if(d > maxDist) continue;
      sum += vec3(1.0, 0.42, 0.13) * a;
    }
    return sum;
  }
  vec4 sampleFire(vec2 worldXZ, float worldSize, float gridN, sampler2D tex){
    vec2 uv = worldXZ / worldSize + 0.5;
    if(uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
    return texture2D(tex, uv);
  }
  void main(){
    vec4 F = sampleFire(vWorld.xz, uWorldSize, uGridN, uFireTex);
    // Break the silhouette. Bushes are low-poly spheres, and thousands of intact
    // spheres carpet the terrain in identical bumps when seen from a drone. The
    // same rim erosion the tree canopy uses turns them into ragged scrub.
    if(bushDiscard(vWorld, vNormal, vSeed)) discard;
    float n1 = vnoise(vec2(vSeed*93.0, vWorld.y*3.0));
    vec3 green = mix(vec3(0.055,0.10,0.04), vec3(0.10,0.14,0.045), n1);
    vec3 dryC = mix(vec3(0.33,0.26,0.10), vec3(0.42,0.33,0.13), n1);
    vec3 albedo = mix(green, dryC, vDry*0.8);
    float ch = smoothstep(0.1, 0.9, F.a);
    albedo = mix(albedo, vec3(0.03,0.026,0.024)*(0.6+0.7*n1), ch);
    vec3 N = normalize(vNormal);
    float ndl = max(dot(N, uSunDir), 0.0);
    float shade = sunShadow(vWorld, N, uSunDir);
    vec3 col = albedo * (mix(uGroundAmb, uSkyAmbient, N.y*0.5+0.5) + uSunColor*ndl*shade);
    float burning = F.r;
    if(burning > 0.01){
      float flick = 0.7+0.3*sin(uTime*10.0+vSeed*40.0);
      col += fireRamp(0.55+0.3*n1) * burning * flick * 1.6;
    }
    col += albedo * fireLightAt(vWorld, uFireLights, uFireCount, 70.0);
    gl_FragColor = vec4(col, 1.0);
  }
`;

// depth-only pass (shadow map)
export const BUSH_DEPTH_VERT = /* glsl */`
  ${BUSH_TRANSFORM}
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  void main(){
    vSeed = aScale.z;
    vec3 wp = bushWorldPos(position);
    vWorld = wp;
    vNormal = normalize(normal);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

export const BUSH_DEPTH_FRAG = /* glsl */`
  ${BR_NOISE}
  ${BUSH_CUTOUT}
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  void main(){
    if(bushDiscard(vWorld, vNormal, vSeed)) discard;
    gl_FragColor = vec4(1.0);
  }
`;

// Shared rock transform (lit + depth pass): uniform scale + yaw + placement.
const ROCK_TRANSFORM = /* glsl */`
  attribute vec3 aOffset;
  attribute vec4 aScale;
  vec3 rockWorldPos(vec3 position){
    float s = aScale.x;
    vec3 wp = position * s;
    float ca = cos(aScale.z), sa = sin(aScale.z);
    wp = vec3(wp.x*ca - wp.z*sa, wp.y, wp.x*sa + wp.z*ca);
    wp += aOffset;
    return wp;
  }
`;

export const ROCK_VERT = /* glsl */`
  ${ROCK_TRANSFORM}
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  void main(){
    vec3 wp = rockWorldPos(position);
    float ca = cos(aScale.z), sa = sin(aScale.z);
    vWorld = wp;
    vNormal = normalize(vec3(normal.x*ca - normal.z*sa, normal.y, normal.x*sa + normal.z*ca));
    vSeed = aScale.w;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

export const ROCK_FRAG = /* glsl */`
  ${BR_NOISE}
  ${SHADOW_GLSL}
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  uniform vec3 uSunDir, uSunColor, uSkyAmbient, uGroundAmb;
  uniform vec4 uFireLights[8];
  uniform int uFireCount;
  float fbm(vec2 p){
    float v = 0.0, a = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for(int i=0;i<4;i++){ v += a*vnoise(p); p = rot*p*2.03; a *= 0.5; }
    return v;
  }
  vec3 fireLightAt(vec3 pos, vec4 fireLights[8], int fireCount, float maxDist){
    vec3 sum = vec3(0.0);
    for(int i=0;i<8;i++){
      if(i>=fireCount) break;
      vec4 L = fireLights[i];
      float d = distance(pos, L.xyz);
      float a = L.w / (1.0 + d*d*0.02);
      if(d > maxDist) continue;
      sum += vec3(1.0, 0.42, 0.13) * a;
    }
    return sum;
  }
  void main(){
    float n = fbm(vWorld.xz*0.8 + vSeed*17.0);
    vec3 albedo = mix(vec3(0.30,0.29,0.28), vec3(0.45,0.44,0.42), n);
    albedo = mix(albedo, vec3(0.24,0.22,0.20), smoothstep(0.5,0.9,vnoise(vWorld.xz*2.0+vSeed)));
    vec3 N = normalize(vNormal);
    float ndl = max(dot(N, uSunDir), 0.0);
    float shade = sunShadow(vWorld, N, uSunDir);
    vec3 col = albedo * (mix(uGroundAmb, uSkyAmbient, N.y*0.5+0.5) + uSunColor*ndl*shade);
    col += albedo * fireLightAt(vWorld, uFireLights, uFireCount, 60.0);
    gl_FragColor = vec4(col, 1.0);
  }
`;

// depth-only pass (shadow map)
export const ROCK_DEPTH_VERT = /* glsl */`
  ${ROCK_TRANSFORM}
  void main(){
    gl_Position = projectionMatrix * viewMatrix * vec4(rockWorldPos(position), 1.0);
  }
`;
