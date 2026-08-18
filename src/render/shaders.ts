// ---------------------------------------------------------------------------
// GLSL library. All shaders are GLSL1-style (three.js WebGL2 accepts these).
// Shared uniforms documented once here:
//   uTime        float
//   uCamPos      vec3
//   uWind        vec3    world wind vector (dir*speed)
//   uSunDir      vec3    TO sun
//   uSunColor    vec3
//   uSkyAmbient  vec3    hemisphere ambient
//   uGroundAmb   vec3
//   uNight       float   0 day .. 1 night
//   uFireTex     sampler2D  RGBA8: R intensity G burn-age B smolder A scorch
//   uGridN       float
//   uWorldSize   float
//   uFireLights[8] vec4  xyz + intensity (1/scale) of strongest fire clusters
//   uFireCount   int
//   uShadowMap   sampler2D  sun shadow depth map (see SHADOW_GLSL)
//   uShadowMat   mat4       world -> shadow map [0,1]^3
//   uShadowParams vec4      x 1/res, y strength, z metres/texel, w depth bias
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Sun shadow sampling. The shadow map is a depth texture rendered from an
// orthographic light camera that follows the player camera (world.ts,
// renderShadowPass). Receivers do a 3x3 PCF with a manual depth compare.
// Acne control is two-fold: a normal offset that grows as the sun grazes the
// surface (scaled in world metres per shadow texel, so it adapts if the box or
// resolution changes) plus a small constant depth bias. Shadows fade out over
// the last few metres of the box so the edge never shows as a hard line, and
// uShadowParams.y (set per time of day) fades them at night.
// Included per-shader rather than in COMMON so the flame/smoke/ember programs
// never declare shadow uniforms they do not use.
// ---------------------------------------------------------------------------
export const SHADOW_GLSL = /* glsl */`
  uniform sampler2D uShadowMap;
  uniform mat4 uShadowMat;
  uniform vec4 uShadowParams;
  float sunShadow(vec3 worldPos, vec3 N, vec3 sunDir){
    float strength = uShadowParams.y;
    if(strength <= 0.001) return 1.0;
    float ndl = clamp(dot(N, sunDir), 0.0, 1.0);
    // slope-scaled normal offset: ~1 texel head-on, ~3 texels at grazing angles
    vec3 wp = worldPos + N * (uShadowParams.z * (0.8 + 2.4*(1.0-ndl)));
    vec3 sp = (uShadowMat * vec4(wp, 1.0)).xyz;
    vec2 edge2 = min(sp.xy, 1.0 - sp.xy);
    float edge = min(edge2.x, edge2.y);
    if(edge <= 0.0 || sp.z >= 1.0 || sp.z <= 0.0) return 1.0;   // outside the box: lit
    float ref = sp.z - uShadowParams.w;
    float px = uShadowParams.x;
    float lit = 0.0;
    for(int dy=-1; dy<=1; dy++){
      for(int dx=-1; dx<=1; dx++){
        lit += step(ref, texture2D(uShadowMap, sp.xy + vec2(float(dx), float(dy))*px).r);
      }
    }
    lit /= 9.0;
    float fade = smoothstep(0.0, 0.05, edge);
    return mix(1.0, lit, strength * fade);
  }
`;

export const COMMON = /* glsl */`
  #define PI 3.14159265359

  // ---- hash / value noise (GPU) ----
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
  float fbm(vec2 p){
    float v = 0.0, a = 0.5;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for(int i=0;i<5;i++){ v += a*vnoise(p); p = rot*p*2.03; a *= 0.5; }
    return v;
  }
  float fbm3(vec3 p){
    return fbm(p.xz*1.7 + p.y*0.6) * 0.6 + fbm(p.yz*2.3 + p.x*0.4)*0.4;
  }

  // ---- fire data sampling ----
  vec4 sampleFire(vec2 worldXZ, float worldSize, float gridN, sampler2D tex){
    vec2 uv = worldXZ / worldSize + 0.5;
    if(uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
    return texture2D(tex, uv);
  }

  // ---- fire light contribution at a world point ----
  vec3 fireLightAt(vec3 pos, vec4 fireLights[8], int fireCount, float maxDist){
    vec3 sum = vec3(0.0);
    for(int i=0;i<8;i++){
      if(i>=fireCount) break;
      vec4 L = fireLights[i];
      float d = distance(pos, L.xyz);
      // close-range full firelight, gentle inverse-square shoulder
      float a = L.w / (1.0 + d*d*0.0045);
      if(d > maxDist) continue;
      sum += vec3(1.0, 0.42, 0.13) * a;
    }
    return sum;
  }

  // ---- baked noise (see makeNoiseTexture) ----
  // One tile spans 16 units of the SAME domain the procedural fbm() above uses,
  // so call sites keep their frequencies when swapping fbm() -> fbmT(). Used by
  // the fill-heavy smoke/flame fragment shaders, where a per-fragment 5-octave
  // fbm is unaffordable on plume-sized quads.
  uniform sampler2D uNoiseTex;
  #define NOISE_UV(p) ((p) * 0.0625)
  float fbmT(vec2 p){ return texture2D(uNoiseTex, NOISE_UV(p)).r; }
  float fbmT2(vec2 p){ return texture2D(uNoiseTex, NOISE_UV(p)).g; }
  float nzT(vec2 p){ return texture2D(uNoiseTex, NOISE_UV(p)).b; }

  // physically-inspired fire emissive ramp, t in 0(cool)..1(hot)
  vec3 fireRamp(float t){
    t = clamp(t, 0.0, 1.0);
    vec3 c = vec3(0.0);
    c = mix(c, vec3(0.35, 0.008, 0.0), smoothstep(0.0, 0.22, t));   // deep red
    c = mix(c, vec3(1.0, 0.16, 0.01), smoothstep(0.15, 0.5, t));    // orange-red
    c = mix(c, vec3(1.0, 0.45, 0.05), smoothstep(0.4, 0.72, t));    // orange
    c = mix(c, vec3(1.0, 0.8, 0.25), smoothstep(0.65, 0.9, t));     // yellow
    c = mix(c, vec3(1.0, 0.94, 0.62), smoothstep(0.85, 1.0, t));    // yellow-white (never pure white)
    return c;
  }
`;

// ---------------------------------------------------------------- TERRAIN
export const TERRAIN_VERT = /* glsl */`
  uniform float uGridN;
  uniform float uWorldSize;
  uniform sampler2D uFireTex;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vUv2;
  void main(){
    vWorld = (modelMatrix * vec4(position,1.0)).xyz;
    vNormal = normalize(normalMatrix * normal);
    vUv2 = vWorld.xz / uWorldSize + 0.5;
    gl_Position = projectionMatrix * viewMatrix * vec4(vWorld,1.0);
  }
`;

export const TERRAIN_FRAG = /* glsl */`
  ${COMMON}
  ${SHADOW_GLSL}
  uniform vec3 uCamPos;
  uniform vec3 uSunDir, uSunColor, uSkyAmbient, uGroundAmb;
  uniform float uNight, uTime;
  uniform sampler2D uFireTex;
  uniform float uGridN, uWorldSize;
  uniform vec4 uFireLights[8];
  uniform int uFireCount;
  uniform int uViewMode;
  uniform vec3 uWind;
  uniform sampler2D uMoistureTex;   // r moisture, g fuel type/norm, b forest, a slope
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec2 vUv2;

  void main(){
    vec4 F = texture2D(uFireTex, vUv2);
    vec4 eco = texture2D(uMoistureTex, vUv2);

    // ---- ground material splatting (procedural, worldspace)
    float mLarge = fbm(vWorld.xz * 0.008);
    float mMed   = fbm(vWorld.xz * 0.06);
    float mFine  = vnoise(vWorld.xz * 0.55);
    vec3 soil  = mix(vec3(0.23,0.166,0.115), vec3(0.30,0.235,0.17), mLarge);
    soil = mix(soil, vec3(0.16,0.13,0.10), mMed*0.5);
    vec3 grassCol = mix(vec3(0.10,0.145,0.045), vec3(0.23,0.26,0.08), mMed);
    grassCol = mix(grassCol, vec3(0.30,0.28,0.10), smoothstep(0.55,0.9,eco.r)*0.0); // (dryness handled below)
    vec3 dryGrass = mix(vec3(0.36,0.30,0.12), vec3(0.47,0.40,0.18), mFine);
    vec3 rock  = mix(vec3(0.28,0.27,0.26), vec3(0.42,0.41,0.39), mFine);

    float dryness = clamp(1.0 - eco.r*1.5, 0.0, 1.0);
    vec3 veg = mix(grassCol, dryGrass, dryness*0.75);
    float rockMask = smoothstep(0.45, 0.75, eco.g);   // g channel carries rock
    float vegMask = smoothstep(0.35, 0.6, eco.b) * (1.0-rockMask); // b = vegetation cover
    vec3 albedo = mix(soil, veg, vegMask);
    albedo = mix(albedo, rock, rockMask);

    // ---- scorching: burned terrain blackens with organic noise, ash speckle
    float scorch = F.a;
    float scNoise = fbm(vWorld.xz*0.09);
    vec3 charred = vec3(0.028,0.024,0.022) * (0.6 + scNoise*0.8);
    float ash = smoothstep(0.72, 0.95, vnoise(vWorld.xz*0.4)) * scorch;
    charred = mix(charred, vec3(0.16,0.155,0.15), ash*0.5);
    albedo = mix(albedo, charred, smoothstep(0.1, 0.85, scorch*(0.7+0.5*scNoise)));

    // ---- lighting
    vec3 N = normalize(vNormal);
    float ndl = max(dot(N, uSunDir), 0.0);
    // ambient hemispheric + fog-friendly
    vec3 ambient = mix(uGroundAmb, uSkyAmbient, N.y*0.5+0.5);

    // sun shadow (trees/terrain onto ground)
    float shade = sunShadow(vWorld, N, uSunDir);

    vec3 col = albedo * (ambient + uSunColor * ndl * shade);

    // smolder glow on ground — patchy, only where fuel remains hot
    float smolder = F.b * smoothstep(0.35, 0.85, fbm(vWorld.xz*0.35 + vec2(3.7, 9.1)));
    col += fireRamp(0.35) * smolder * (0.52 + 0.14*sin(uTime*2.6 + scNoise*3.0)) * vec3(1.0,0.35,0.08);

    // Firelight flicker. A fire flickers as a body; it does not strobe in bands.
    // The old phase term (scNoise*40) shifted by tens of radians across a couple
    // of metres, so neighbouring ground oscillated out of phase at ~1.8 Hz and
    // the whole surface near the fire crawled. Low spatial frequency, gentler.
    float flick = 0.88 + 0.12*sin(uTime*5.0 + scNoise*2.5);
    col += albedo * fireLightAt(vWorld, uFireLights, uFireCount, 90.0) * flick;

    // ---- scientific view modes
    if(uViewMode > 0){
      vec3 vc = vec3(0.0);
      if(uViewMode == 1){ // temperature
        float t = clamp(F.r*1.2 + F.b*0.35, 0.0, 1.0);
        vc = fireRamp(t);
        vc = mix(vec3(0.02,0.05,0.2), vc, smoothstep(0.02,0.2,t));
      } else if(uViewMode == 2){ // moisture
        float m = eco.r;
        vc = mix(vec3(0.55,0.16,0.05), vec3(0.05,0.2,0.6), m);
        vc = mix(vc, vec3(0.1,0.5,0.4), smoothstep(0.7,1.0,m));
      } else if(uViewMode == 3){ // fuel load
        float f = eco.b;
        vc = vec3(0.08,0.25,0.05) * (0.3+f*2.2);
        vc = mix(vec3(0.05), vc, smoothstep(0.02,0.3,f));
        if(eco.g > 0.6) vc = vec3(0.35,0.34,0.33);
      } else if(uViewMode == 4){ // wind
        vec2 w = (uFireLights[0].w > 0.0) ? normalize(uWind.xz+vec2(1e-4)) : vec2(1.0,0.0);
        float stripes = smoothstep(0.4,0.6, fract((vWorld.x*uWind.z - vWorld.z*uWind.x)*0.08 - uTime*(0.4+length(uWind.xz)*0.05)));
        float align = 0.5 + 0.5*dot(normalize(vWorld.xz+vec2(1e-4)), normalize(uWind.xz+vec2(1e-4)));
        vc = mix(vec3(0.05,0.2,0.5), vec3(0.2,0.75,0.95), stripes) * (0.25+0.75*align);
      } else if(uViewMode == 5){ // fire intensity
        float t = F.r;
        vc = fireRamp(t*0.9);
        vc = mix(vec3(0.03,0.03,0.06), vc, smoothstep(0.02,0.15,t));
        vc += vec3(0.06,0.02,0.0)*F.a;
      } else if(uViewMode == 6){ // burn state / propagation history
        vec3 unburned = vec3(0.05,0.22,0.08)* (0.4+eco.b);
        vec3 act = fireRamp(0.6+F.r*0.4);
        vec3 burned = vec3(0.05);
        vc = mix(unburned, act, step(0.01, F.r));
        vc = mix(vc, vec3(0.5,0.1,0.03), step(0.01,F.b));
        vc = mix(vc, burned, step(1.0, F.a)*0.85);
      }
      col = vc;
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

// terrain depth-only pass (shadow map): hills shadow their own lee slopes at
// low sun. The terrain mesh sits at the origin so position IS world space.
export const TERRAIN_DEPTH_VERT = /* glsl */`
  void main(){
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const DEPTH_FRAG = /* glsl */`
  void main(){
    gl_FragColor = vec4(1.0);
  }
`;

// ---------------------------------------------------------------- TREES
// Instanced geometry. Attributes:
//   aTree    vec4  x,y,z, scale
//   aSpecies float (0 pine 1 fir 2 broadleaf 3 snag)
//   aState   float (0..7)
//   aTimer   float seconds in state
//   aPhase   float random
// geometry attribute aPart: 0 trunk, 1 canopy

// Shared instance transform: per-instance placement, wind sway, per-tree
// yaw/lean, canopy collapse and foliage loss. Factored out so the shadow depth
// pass reproduces the lit pass EXACTLY — any drift between the two shows up as
// shadows detached from their trees.
export const TREE_TRANSFORM = /* glsl */`
  attribute vec4 aTree;
  attribute float aSpecies;
  attribute float aState;
  attribute float aTimer;
  attribute float aPhase;
  attribute float aPart;
  attribute vec2 aUv;      // u across a branch spray, v along it (0 base .. 1 tip)
  uniform float uTime;
  uniform vec3 uWind;
  uniform float uTreeScale;

  vec3 treeWorldPos(vec3 position, out float height01){
    vec3 wp = position;
    float h = aTree.w * uTreeScale;
    height01 = clamp(position.y / 9.0, 0.0, 1.0);

    // canopy loss: fully burned trees drop foliage
    float canopyAlive = 1.0 - step(5.0, aState) * step(aState, 6.9); // state>=5 -> gone (unless 7 collapsed -> gone too)
    if(aState >= 4.9) canopyAlive = 0.0;

    // wind sway (canopy only, scaled by wind)
    float swayAmp = (0.05 + 0.16*length(uWind.xz)/10.0) * aPart * pow(height01, 1.6);
    // burning trees get agitated
    float burnShake = (aState > 2.5 && aState < 4.9) ? 0.03 : 0.0;
    float t = uTime * (1.1 + aPhase*0.5) + aPhase*17.0;
    vec2 sway = vec2(
      sin(t) * 0.6 + sin(t*2.7+aPhase)*0.3,
      cos(t*0.8+aPhase*3.0)*0.5
    ) * (swayAmp + burnShake);
    wp.xz += sway * h * (uWind.xz != vec2(0.0) ? normalize(uWind.xz + vec2(1e-4)) : vec2(1.0,0.0));

    // collapsed trees (state 7) fold to the ground: pitch 80deg random azimuth
    if(aState > 6.5){
      float az = aPhase * 6.2831;
      float c = cos(1.4), s = sin(1.4);
      vec2 dir = vec2(cos(az), sin(az));
      float y = wp.y;
      wp.y = y * c;
      wp.xz += dir * y * s;
    }

    wp *= h;
    // per-tree variation: yaw, non-uniform crown spread, slight lean — kills the "identical trees" read
    float ang = aPhase * 6.2831;
    float ca = cos(ang), sa = sin(ang);
    wp = vec3(wp.x*ca - wp.z*sa, wp.y, wp.x*sa + wp.z*ca);
    wp.xz *= 0.82 + 0.36 * fract(aPhase * 5.7);
    wp.x += wp.y * (fract(aPhase * 3.3) - 0.5) * 0.22;
    wp.z += wp.y * (fract(aPhase * 9.7) - 0.5) * 0.22;
    wp += aTree.xyz;
    // canopy scale for dead foliage loss on partially burning trees
    if(aPart > 0.5){
      // Foliage loss pulls the crown in toward the trunk. It must only apply once
      // a tree is actually alight (state >= 3): keying it off aTimer alone stripped
      // every merely *heated* tree (state 1, timer up to 6 s) and turned whole
      // stands near the fire into bare spikes.
      float alight = step(2.5, aState);
      float lost = (position.y > 1.0) ? clamp(1.0 - max(0.0, aTimer-4.0)*0.075*alight, 0.25, 1.0) : 1.0;
      wp.xz = mix(wp.xz, aTree.xz, (1.0 - canopyAlive * lost) * 0.9);
      wp.y  = mix(wp.y, aTree.y + h*0.05, (1.0 - canopyAlive * min(lost+0.3,1.0)) * 0.85);
    }
    return wp;
  }
`;

// Shared foliage cutout: erodes branch-spray quads into needle clumps. The
// depth pass runs the identical discard so a conifer casts a dappled shadow,
// not the solid outline of its quads. Uses the PLAYER camera (uCamPos) in both
// passes so the cast shadow always matches what the eye actually sees.
export const TREE_CUTOUT = /* glsl */`
  uniform vec3 uCamPos;
  bool foliageDiscard(float part, vec2 fu, float seed, vec3 world, vec3 N){
    if(part >= 0.5){
      float acrossEdge = abs(fu.x - 0.5) * 2.0;          // 0 spine .. 1 outer edge
      float alongTip  = fu.y;                             // 0 base .. 1 tip
      // Procedural noise here, not the baked tile: foliage is opaque 1x-overdraw
      // geometry so the cost is fine, and the tile sampler reads as 0 in this
      // program, which silently discarded every crown in the forest.
      // Low frequency on purpose. A spray is only ~15 px across at forest
      // distances, so a fine needle pattern turns into per-pixel coin flips and
      // alpha-tests the canopy into speckle. A few big clumps per spray survives
      // minification and still breaks the quad outline.
      float clump = vnoise(vec2(fu.x * 2.6 + seed * 61.0, fu.y * 4.5 - seed * 23.0));
      float needle = vnoise(vec2(fu.x * 6.0 + seed * 13.0, fu.y * 9.0));
      float keep = clamp(0.5 + (mix(clump, needle, 0.3) - 0.5) * 2.2, 0.0, 1.0);
      // Erosion only nibbles the tip and the outer edge - enough to break the
      // straight quad outline into needle clumps, not enough to strip the crown.
      float cut = 0.04 + 0.34 * pow(alongTip, 2.6) + 0.20 * pow(acrossEdge, 3.0);
      // Silhouette erosion: break up the rim where the surface turns away from
      // the eye. This is what stops the broadleaf leaf-clusters from reading as
      // smooth spheres, and it fades frond quads out when they are edge-on
      // instead of leaving them as hard lines.
      vec3 Vv = normalize(uCamPos - world);
      float rim = 1.0 - abs(dot(normalize(N), Vv));
      cut += 0.34 * pow(rim, 2.5);
      // Distance LOD for the cutout. Alpha-testing a high-frequency pattern under
      // minification dissolves the canopy into speckle, so the erosion fades out
      // with range: crisp needle detail up close, solid (and cheaper) canopy far
      // away, where the detail would be sub-pixel regardless.
      cut *= 1.0 - smoothstep(22.0, 60.0, distance(uCamPos, world));
      if(keep < cut) return true;
    }
    return false;
  }
`;

export const TREE_VERT = /* glsl */`
  ${COMMON}
  ${TREE_TRANSFORM}
  varying float vPart;
  varying float vSpecies;
  varying float vState;
  varying float vTimer;
  varying float vHeight01;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  varying vec2 vFoliageUv;

  void main(){
    vPart = aPart; vSpecies = aSpecies; vState = aState; vTimer = aTimer;
    vSeed = aPhase;
    vFoliageUv = aUv;
    float h01;
    vec3 wp = treeWorldPos(position, h01);
    vHeight01 = h01;
    vWorld = wp;
    vNormal = normalize(normal);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

// depth-only pass (shadow map): same transform, same cutout, no shading
export const TREE_DEPTH_VERT = /* glsl */`
  ${TREE_TRANSFORM}
  varying float vPart;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  varying vec2 vFoliageUv;
  void main(){
    vPart = aPart;
    vSeed = aPhase;
    vFoliageUv = aUv;
    float h01;
    vec3 wp = treeWorldPos(position, h01);
    vWorld = wp;
    vNormal = normalize(normal);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

export const TREE_DEPTH_FRAG = /* glsl */`
  ${COMMON}
  ${TREE_CUTOUT}
  varying float vPart;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  varying vec2 vFoliageUv;
  void main(){
    if(foliageDiscard(vPart, vFoliageUv, vSeed, vWorld, vNormal)) discard;
    gl_FragColor = vec4(1.0);
  }
`;

export const TREE_FRAG = /* glsl */`
  ${COMMON}
  ${SHADOW_GLSL}
  ${TREE_CUTOUT}
  uniform vec3 uSunDir, uSunColor, uSkyAmbient, uGroundAmb;
  uniform float uNight, uTime;
  uniform vec3 uWind;
  uniform sampler2D uFireTex;
  uniform float uGridN, uWorldSize;
  uniform vec4 uFireLights[8];
  uniform int uFireCount;
  uniform int uViewMode;
  varying float vPart;
  varying float vSpecies;
  varying float vState;
  varying float vTimer;
  varying float vHeight01;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying float vSeed;
  varying vec2 vFoliageUv;

  void main(){
    float trunk = 1.0 - vPart;

    // ---- foliage cutout (shared with the shadow depth pass) -------------
    // Branch sprays are quads; without this they end on straight polygon edges
    // and a conifer reads as a stack of flat cards. Eroding the outline with
    // noise (strongest toward the tip, where a real spray thins into needles)
    // is what turns them into foliage.
    if(foliageDiscard(vPart, vFoliageUv, vSeed, vWorld, vNormal)) discard;
    float sppine  = step(vSpecies, 0.5);
    float spfir   = step(0.5, vSpecies) * step(vSpecies, 1.5);
    float spbroad = step(1.5, vSpecies) * step(vSpecies, 2.5);

    // bark
    float barkN = fbm(vec2(vSeed*100.0, vHeight01*14.0 + vSeed*40.0));
    vec3 barkCol = mix(vec3(0.21,0.15,0.10), vec3(0.34,0.26,0.19), barkN);
    barkCol = mix(barkCol, vec3(0.42,0.34,0.25), spbroad*0.5);
    // needles / leaves — species read as different greens, not one forest colour:
    // pine yellow-green, fir cooler blue-green, broadleaf lighter and warmer
    vec3 pineCol = mix(vec3(0.075,0.125,0.050), vec3(0.115,0.165,0.055), vnoise(vec2(vSeed*77.0, vHeight01*9.0)));
    vec3 firCol  = mix(vec3(0.055,0.115,0.080), vec3(0.080,0.145,0.095), vnoise(vec2(vSeed*63.0, vHeight01*7.0)));
    vec3 needleCol = mix(pineCol, firCol, spfir);
    vec3 leafCol = mix(vec3(0.105,0.165,0.045), vec3(0.155,0.180,0.060), vnoise(vec2(vSeed*51.0, 3.0)));
    vec3 canopyCol = mix(mix(needleCol, leafCol, spbroad), vec3(0.28,0.24,0.16), step(2.5,vSpecies)); // snag = bare branches, greyish
    // moisture-driven dryness patches — a shift toward olive, not a brightness boost
    float dry = smoothstep(0.3, 0.8, vnoise(vec2(vSeed*31.0, 2.0)));
    canopyCol = mix(canopyCol, canopyCol*vec3(1.28,1.10,0.62), dry*0.38);
    // per-tree hue/value jitter — breaks the single-green-army look
    float hueJ = (vnoise(vec2(vSeed*57.0, 7.0)) - 0.5) * 0.5;
    canopyCol *= vec3(1.0 - hueJ*0.6, 1.0 + hueJ*0.35, 1.0 + hueJ*0.5);
    canopyCol *= 0.82 + 0.36 * vnoise(vec2(vSeed*13.0, 3.0));

    // ---- burn state visual mapping
    // state: 0 healthy 1 heated 2 smoking 3 ground fire 4 crown 5 charred 6 smolder 7 collapsed
    //
    // Scorch, don't glow. Heat kills needles: they go rust-brown and then dark,
    // from the bottom of the crown upward, and the crown gets DARKER as it dies.
    // Multiplying the green by a bright yellow (as this did) lit the whole stand
    // up like gold foliage - the fire read as sunshine rather than damage.
    if (vState > 0.5 && vState < 4.5 && trunk < 0.5) {
      float heatT = clamp(vTimer * 0.30, 0.0, 1.0);
      // scorch climbs the crown: low needles die first
      float fromBelow = 1.0 - smoothstep(0.0, 0.85, vHeight01 - heatT * 1.25);
      float scorchT = clamp(heatT * 1.15 * fromBelow, 0.0, 1.0);
      vec3 rust = vec3(0.30, 0.115, 0.035) * (0.75 + 0.5 * vnoise(vec2(vSeed*44.0, vHeight01*7.0)));
      vec3 dead = vec3(0.115, 0.055, 0.028);
      canopyCol = mix(canopyCol, rust, smoothstep(0.0, 0.55, scorchT));
      canopyCol = mix(canopyCol, dead, smoothstep(0.5, 1.0, scorchT));
    }
    vec3 albedo = mix(canopyCol, barkCol, trunk);
    float charAmt = 0.0;
    if(vState > 2.5) charAmt = clamp((vState==3.0? vTimer*0.10 : 0.45 + vTimer*0.08), 0.0, 1.0);
    if(vState > 3.5) charAmt = clamp(0.5 + vTimer*0.09, 0.0, 1.0);
    if(vState > 4.5) charAmt = 1.0;
    // charred crowns: not pure black — ash-gray highlights so burn separates from smoke/shadow
    vec3 charCol = vec3(0.02,0.018,0.017) * (0.5 + barkN*0.9);
    if (vState > 4.5 && vState < 5.5 && trunk < 0.5) charCol = mix(charCol, vec3(0.16, 0.15, 0.145) * (0.4 + barkN), 0.45);
    float trunkChar = charAmt * mix(smoothstep(1.2, 0.0, vHeight01), 1.0, step(3.5,vState));
    albedo = mix(albedo, charCol, trunk==1.0 ? trunkChar : charAmt*0.85);

    // ---- lighting
    vec3 N = normalize(vNormal);
    // sprays are drawn DoubleSide, so the back faces need their normal flipped
    // or half the crown lights as if it faced away from the sun
    if(!gl_FrontFacing) N = -N;

    // Foliage is not a hard surface: needles scatter and transmit, and a crown
    // sees sky through its own gaps. Lambert + hemisphere ambient keyed on N.y
    // sends every downward-facing needle to ground ambient, which on dense
    // foliage is black - a forest of bare-looking poles from underneath.
    float lambert = max(dot(N, uSunDir), 0.0);
    float wrapped = pow(clamp(dot(N, uSunDir)*0.5 + 0.5, 0.0, 1.0), 1.5);  // soft terminator
    float ndl = trunk > 0.5 ? lambert : mix(lambert, wrapped, 0.8);
    // light coming through the needles from behind
    float translucency = trunk < 0.5 ? pow(max(dot(-N, uSunDir), 0.0), 1.6) * 0.55 : 0.0;
    // crown ambient leans on the sky regardless of facing; tips are more exposed
    // than the inner crown, which aUv.y gives us for free
    float exposure = trunk < 0.5 ? (0.62 + 0.38 * vFoliageUv.y) : 1.0;
    vec3 ambient = trunk > 0.5
      ? mix(uGroundAmb, uSkyAmbient, N.y*0.5+0.5)
      : mix(uGroundAmb, uSkyAmbient, 0.68) * 1.18 * exposure;

    // sun shadow: neighbouring crowns and terrain shade this tree. Foliage gets
    // a floor so a shadowed crown still reads translucent rather than soot-black.
    float shade = sunShadow(vWorld, N, uSunDir);
    shade = trunk > 0.5 ? shade : max(shade, 0.25);

    vec3 col = albedo * (ambient + (uSunColor * (ndl + translucency)) * shade);
    // Night-only sky rim: preserves black forest masses but separates nearby trunk/crown
    // silhouettes from a featureless foreground. This is directional edge light, not fill.
    vec3 V = normalize(uCamPos - vWorld);
    float skyRim = pow(clamp(1.0 - abs(dot(N, V)), 0.0, 1.0), 3.0) * uNight;
    col += uSkyAmbient * skyRim * mix(0.32, 0.60, trunk);

    // ---- emissive burning
    //
    // A burning tree is not a light bulb. What is actually incandescent is a
    // small fraction of it - embers in bark cracks, pockets of needles caught
    // right now - while everything around them is already char. The flame itself
    // is carried by the flame particles in front of the tree, not by tinting the
    // whole crown. Driving the entire canopy emissive (as this did, at 2.2x a
    // yellow ramp) turned every torching tree into a glowing gold spike.
    float emissive = 0.0;
    if(vState > 2.5 && vState < 4.5){
      float glowN = fbm(vec2(vSeed*91.0, vHeight01*6.0 - uTime*0.8));
      // only the hottest pockets are incandescent; the rest stays dark
      float pocket = smoothstep(0.44, 0.86, glowN);
      float crown = step(3.5, vState);
      // ground fire climbs from the base; crown fire spreads it through the canopy
      float base = trunk > 0.5 ? smoothstep(0.8, 0.0, vHeight01) : 0.0;
      emissive = trunk > 0.5
        ? (base + 0.10) * (0.35 + 0.65 * pocket)
        : pocket * (0.30 + 0.42 * crown);
      float flicker = 0.8 + 0.2*sin(uTime*(9.0+vSeed*6.0) + vSeed*40.0);
      // deep orange-red, not yellow-white: cooling char, not a furnace
      col += fireRamp(0.28 + 0.30*glowN) * emissive * flicker * mix(0.5, 0.95, crown);
    }
    // smolder
    if(vState > 5.5 && vState < 6.9){
      float sm = clamp(1.0 - vTimer/40.0, 0.0, 1.0);
      float glowN = vnoise(vec2(vSeed*91.0, vHeight01*4.0));
      col += fireRamp(0.3) * sm * glowN * 0.5 * (0.6+0.4*sin(uTime*5.0+vSeed*20.0));
    }

    // firelight from neighbours
    col += albedo * fireLightAt(vWorld, uFireLights, uFireCount, 80.0);

    gl_FragColor = vec4(col, 1.0);
  }
`;

// far billboard trees
export const TREE_IMPOSTOR_VERT = /* glsl */`
  attribute vec3 aOffset;
  attribute vec2 aImp; // x: scale, y: species+state packed (species + state/16)
  attribute float aState;
  attribute float aPhase;
  uniform vec3 uCamPos;
  varying vec2 vUv;
  varying float vSpecies;
  varying float vState;
  varying float vSeed;
  void main(){
    vUv = position.xy + 0.5;   // quad geometry provides -0.5..0.5
    vSpecies = floor(aImp.y);
    vState = aState;
    vSeed = aPhase;
    float h = aImp.x;
    vec3 toCam = uCamPos - aOffset;
    vec3 right = normalize(vec3(toCam.z, 0.0, -toCam.x));
    vec3 wp = aOffset + (right * position.x + vec3(0.0,1.0,0.0) * (position.y+0.5)) * h * vec3(1.0,1.6,1.0);
    gl_Position = projectionMatrix * viewMatrix * vec4(wp,1.0);
  }
`;

export const TREE_IMPOSTOR_FRAG = /* glsl */`
  ${COMMON}
  uniform vec3 uSunDir, uSunColor, uSkyAmbient;
  uniform float uNight;
  varying vec2 vUv;
  varying float vSpecies;
  varying float vState;
  varying float vSeed;
  void main(){
    // procedural canopy silhouette
    vec2 p = vUv * 2.0 - 1.0;
    float trunkW = 0.06 + 0.02*vSeed;
    float canopyY = mix(0.42, 0.78, vSeed);
    float inTrunk = (abs(p.x) < trunkW && p.y < 0.15) ? 1.0 : 0.0;
    float crown = length(vec2(p.x*1.5, (p.y-canopyY)*mix(1.9,1.2,vSeed)));
    float noise = fbm(vUv*7.0 + vSeed*40.0);
    float inCrown = smoothstep(0.62, 0.4, crown + (noise-0.5)*0.35);
    float alpha = max(inTrunk, inCrown * step(0.02, 0.99)); 
    if(vState > 4.5){ inCrown = 0.0; alpha = inTrunk; }
    if(alpha < 0.28) discard;
    vec3 canopyCol = mix(vec3(0.07,0.13,0.05), vec3(0.13,0.14,0.04), noise);
    vec3 col = mix(vec3(0.20,0.15,0.11), canopyCol, inCrown);
    if(vState > 2.5) col = mix(col, vec3(0.03), clamp((vState-2.5)*0.4 + (vState>3.5?vState-3.5:0.0),0.0,1.0));
    if(vState > 2.5 && vState < 4.5) col += fireRamp(0.6) * (0.3+0.4*noise) * (vState>3.5?1.5:0.4);
    col *= (uSkyAmbient*0.6 + uSunColor*0.7);
    gl_FragColor = vec4(col, 1.0);
  }
`;

// ---------------------------------------------------------------- FLAMES
// One instanced quad batch per fuel class. CPU decides placement/size;
// GPU sculpts the flame: turbulent scroll, tongue splitting, wind lean.
// aData: x height, y width, z seed, w intensity(0..1)
// aAux:  x kind (0 grass 1 bush 2 trunk-base 3 crown), y ignition time, z wind lean strength, w reserved
export const FLAME_VERT = /* glsl */`
  ${COMMON}
  attribute vec3 aPos;
  attribute vec4 aData;   // x height(m)  y width(m)  z seed  w intensity*fade
  attribute vec4 aAux;    // x kind  y birth time  z lean factor  w life t
  uniform float uTime;
  uniform vec3 uWind;
  uniform vec3 uCamPos;
  varying vec2 vUv;
  varying float vSeed;
  varying float vIntensity;
  varying float vKind;
  varying float vAge;
  varying float vAgeT;
  varying float vH;
  varying float vW;

  void main(){
    float h = aData.x, w = aData.y;
    vSeed = aData.z;
    vIntensity = aData.w;
    vKind = aAux.x;
    vAge = uTime - aAux.y;
    vAgeT = aAux.w;
    vH = h; vW = w;
    vUv = position.xy + 0.5;
    vec3 wp = aPos;

    // ---- kind 4: coal-bed disc lying flat in the ground plane, seed-rotated.
    // Reads as the ember bed of the line from the air (where cylindrical
    // billboards go edge-on) and fills the flame roots from the ground.
    if(vKind > 3.5 && vKind < 4.5){
      float ca = cos(vSeed*6.2831), sa = sin(vSeed*6.2831);
      vec2 q = vec2(position.x*ca - position.y*sa, position.x*sa + position.y*ca);
      wp.xz += q * w;
      gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      return;
    }

    float upness = position.y + 0.5; // 0 base .. 1 tip

    // wind lean grows with height (flag in wind)
    vec2 windXZ = uWind.xz;
    float windLen = length(windXZ);
    vec2 windDir = windLen > 0.001 ? windXZ / windLen : vec2(0.0, 1.0);
    float lean = upness*upness * aAux.z * (0.22 + windLen*0.05);
    wp.xz += windDir * lean * h;
    // low-frequency sway so tongues never look pinned
    wp.x += sin(uTime*(2.1 + vSeed*2.9) + vSeed*37.0 + upness*3.1) * 0.05 * h * upness;
    wp.z += cos(uTime*(1.7 + vSeed*2.3) + vSeed*15.0) * 0.04 * h * upness;

    // cylindrical billboard: vertical axis stays fixed, quad yaws to face camera
    vec2 toCam = uCamPos.xz - aPos.xz;
    float toCamLen = length(toCam);
    vec2 right = toCamLen > 0.001 ? vec2(toCam.y, -toCam.x) / toCamLen : vec2(1.0, 0.0);
    wp.xz += right * position.x * w;
    // quad spans root (aPos.y) to tip (aPos.y + h)
    wp.y += upness * h;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  }
`;

export const FLAME_FRAG = /* glsl */`
  ${COMMON}
  uniform float uTime;
  uniform float uNight;
  varying vec2 vUv;
  varying float vSeed;
  varying float vIntensity;
  varying float vKind;
  varying float vAge;
  varying float vAgeT;
  varying float vH;
  varying float vW;

  // Design notes.
  // Daylight is the acceptance test: a flame only reads as fire next to sunlit
  // terrain (~1.0-1.5 HDR into ACES) if its body is OPAQUE and clearly brighter
  // than the ground, with a yellow-white core that saturates the tonemapper.
  // Thin translucent orange over lit sand is exactly "autumn foliage".
  //   - body:  ~2 HDR, G/B pulled down so ACES keeps it orange, alpha near 1
  //   - core:  field-keyed boost to ~6-8 HDR -> tonemaps to yellow-white
  //   - night: HDR eased off so the front doesn't clip to a white wall
  // The noise domain is WORLD-scaled (metres, not uv) so a 10 m crown flame
  // carries several licks while a 1 m grass flame carries one, and it scrolls
  // downward in uv: the flame streams upward while the quad stays rooted.

  void main(){
    if(vIntensity <= 0.004) discard;

    // ---------------- kind 4: coal-bed disc ----------------
    if(vKind > 3.5 && vKind < 4.5){
      vec2 c = vUv*2.0 - 1.0;
      float r = length(c);
      if(r > 1.1) discard;
      vec2 nc = c * vW * 0.30 + vSeed*47.0;
      float n  = fbmT(nc + vec2(uTime*0.28, -uTime*0.2));
      float n2 = fbmT2(nc*2.2 + vec2(-uTime*0.23, uTime*0.17));
      float d = 1.0 - smoothstep(0.2, 1.0, r + (n-0.5)*0.9);
      if(d < 0.025) discard;
      // ember bed: deep orange, hot cracks where the second channel spikes
      float crack = smoothstep(0.55, 0.95, n2);
      vec3 col = fireRamp(0.30 + n*0.25 + crack*0.4);
      float hdr = mix(2.2, 1.25, uNight);
      float alpha = clamp(d * (0.55 + 0.4*n) * vIntensity, 0.0, 1.0);
      gl_FragColor = vec4(col * vec3(hdr, hdr*0.9, hdr*0.85) * alpha, alpha*0.9);
      return;
    }

    // ---------------- flame tongues ----------------
    float yy = vUv.y;
    float xx = vUv.x*2.0 - 1.0;
    float ts = vAge * (2.3 + vSeed*1.1 + vH*0.16) + vSeed*19.0;

    // Per-tongue identity. Everything below this point used one fixed taper
    // profile and one warp amplitude, so every lick came out the same clean
    // teardrop and a close-up read as one sprite stamped over and over. These
    // three numbers are derived from the seed and give each tongue its own
    // proportions, curl and raggedness.
    float sA = fract(vSeed*7.13), sB = fract(vSeed*13.79), sC = fract(vSeed*23.31);
    float mirror = sC < 0.5 ? -1.0 : 1.0;         // flip half of them
    float taperPow = 0.75 + sA*1.5;               // blunt .. needle
    float baseW = 0.72 + sB*0.42;                 // narrow .. fat
    float curl = 0.55 + sC*1.7;                   // lazy .. whipping
    float shred = 0.55 + sA*1.1;                  // solid .. torn apart
    xx *= mirror;

    // horizontal domain warp, growing with height: bends the whole tongue and
    // destroys the straight quad-triangle silhouette the linear profile leaves
    float wN = nzT(vec2(yy*vH*0.35 - ts*0.3, vSeed*53.0));
    xx += (wN - 0.5) * (0.3 + 1.2*yy*yy) * curl;
    // second, slower bend so tall tongues can S-curve rather than only lean
    xx += (nzT(vec2(yy*vH*0.13 + vSeed*31.0, -ts*0.11)) - 0.5) * yy * 0.55 * curl;

    // silhouette — reject outside before the remaining texture fetches
    float widthP = mix(0.94*baseW, 0.24*baseW, pow(yy, taperPow));
    float side = 1.0 - abs(xx)/max(widthP, 1e-3);
    if(side <= 0.0) discard;

    // world-scaled scrolling noise
    vec2 nc = vec2(xx * vW, yy * vH) * 0.42;
    nc.x += vSeed*43.0;
    float n1 = fbmT (nc*1.15 + vec2(0.0, -ts*0.45));
    float n2 = fbmT2(nc*2.5  + vec2(vSeed*7.0, -ts*0.85));
    float n = n1*0.62 + n2*0.55;

    // potential: solid wide base thinning to the tip, eroded by noise —
    // erosion grows with height so tips shred into separate licks
    float pot = side * (0.60 + 0.40*(1.0 - yy));
    float field = pot*2.1 - (1.0-n)*(0.62 + 1.0*yy) * shred;
    // noise-jittered top clip: no flat quad edge at the apex, ragged tips instead
    field *= 1.0 - smoothstep(0.5, 0.98, yy + (0.5-n)*0.5);
    // ...and a hard guarantee of zero at the quad's top edge: high noise values
    // let the jittered clip leak through to yy=1, which printed flat-topped
    // flames wherever a lick happened to be strong
    field *= 1.0 - smoothstep(0.84, 0.99, yy);
    // base fade: grounded tongues sink their bottom edge below terrain, but on
    // downslopes (and always for airborne kind-5 licks) the quad bottom shows
    // as a razor-straight cut — soften it
    field *= smoothstep(0.0, vKind > 4.5 ? 0.25 : 0.05, yy);
    if(vKind > 2.5 && vKind < 3.5) field *= 0.78 + 0.55*n2;   // crown churn
    if(field < 0.035) discard;

    // heat keyed to the eroded field: the interior lick structure stays
    // visible as temperature banding instead of a flat orange cutout
    float heat = field * (0.78 + 0.5*vIntensity) * (1.0 - yy*0.26);
    heat *= 1.0 - vAgeT*0.28;
    if(vKind > 4.5) heat *= 0.62 - vAgeT*0.3;   // detached licks cool as they rise
    heat = clamp(heat, 0.0, 1.35);

    vec3 col = fireRamp(min(heat*0.88, 1.0));
    // yellow-white core: only the deepest pockets of the field, broken up by
    // the noise so it reads as hot POCKETS, never a flat white slab
    float core = smoothstep(1.02, 1.35, heat) * smoothstep(0.42, 0.72, n);
    col = mix(col, vec3(1.30, 1.16, 0.86), core*0.85);
    // sooty top on dying licks — hands the tip off to the smoke
    float soot = smoothstep(0.6, 1.0, vAgeT) * yy;
    col = mix(col, vec3(0.16, 0.11, 0.09), soot*0.5);

    // Feathered edge. A tight ramp gave every tongue a hard vector outline —
    // clean cutout shapes rather than something burning. Widening it lets the
    // noise structure show through the boundary as flame does.
    float alpha = smoothstep(0.02, 0.52, field) * min(vIntensity*1.35, 1.0);
    alpha = clamp(alpha, 0.0, 1.0) * 0.94;

    // day: the flame must out-shine sunlit terrain; night: the glow carries it
    float hdr = mix(2.2, 1.15, uNight) * (0.85 + 0.45*vIntensity);
    hdr *= 1.0 + core*1.8;
    // G/B pulled down so ACES keeps the body orange instead of washing it yellow
    vec3 outc = col * vec3(hdr, hdr*0.88, hdr*0.80);
    gl_FragColor = vec4(outc * alpha, alpha);   // premultiplied
  }
`;

// ---------------------------------------------------------------- SMOKE
// aPos: current position; aData: x size, y seed, z opacityScale, w density
// aVel: velocity for stretch + lighting normal estimate
export const SMOKE_VERT = /* glsl */`
  ${COMMON}
  attribute vec3 aPos;
  attribute vec4 aData;
  attribute vec4 aAux;  // x birth, y seed, z darkness, w opacity
  uniform float uTime;
  uniform vec3 uCamPos;
  uniform vec3 uWind;
  varying vec2 vUv;
  varying float vSeed;
  varying float vDark;
  varying float vOpacity;
  varying float vAgeS;
  varying vec3 vWorld;

  void main(){
    vUv = position.xy + 0.5;      // single billboard quad
    vSeed = aAux.y;
    vDark = aAux.z;
    vOpacity = aAux.w;
    vAgeS = aAux.x;
    // Camera-facing billboard. This used to be a world-space cross of two
    // perpendicular quads, which from an angle showed up as two separate discs
    // per particle - the "blobs pasted on the sky" look - and cost twice the
    // fill. A single screen-facing quad per puff is both softer and cheaper.
    vec4 mv = viewMatrix * vec4(aPos, 1.0);
    float ang = vSeed*6.2831 + uTime*(vSeed-0.5)*0.12;   // slow individual roll
    float ca = cos(ang), sa = sin(ang);
    vec2 q = vec2(position.x*ca - position.y*sa, position.x*sa + position.y*ca) * aData.x;
    mv.xy += q;
    // world position for lighting/fade still tracks the puff centre
    vWorld = aPos;
    gl_Position = projectionMatrix * mv;
  }
`;

export const SMOKE_FRAG = /* glsl */`
  ${COMMON}
  uniform vec3 uCamPos, uSunDir, uSunColor, uSkyAmbient;
  uniform float uNight, uTime;
  uniform vec4 uFireLights[8];
  uniform int uFireCount;
  uniform float uWorldSize, uGridN;
  uniform sampler2D uFireTex;
  varying vec2 vUv;
  varying float vSeed;
  varying float vDark;
  varying float vOpacity;
  varying float vAgeS;
  varying vec3 vWorld;

  void main(){
    if(vOpacity <= 0.004) discard;
    vec2 uv = vUv*2.0 - 1.0;
    float r = length(uv);
    // Cheap early-out: the corners of the quad are always empty, so reject them
    // before touching a texture. Saves most of the fill on a full-screen plume.
    if(r > 1.25) discard;
    // layered puffs — two decorrelated channels of the baked tile instead of
    // two procedural 5-octave fbm evaluations
    vec2 P1 = uv*2.4 + vSeed*37.0 + vec2(uTime*0.05, -uTime*0.07);
    vec2 P2 = uv*4.8 - vSeed*19.0 + vec2(-uTime*0.04, uTime*0.05);
    float a1 = fbmT(P1);
    float a2 = fbmT2(P2);
    float puff = mix(a1, a2, 0.45);
    float disk = 1.0 - smoothstep(0.35, 1.0, r + (puff-0.5)*0.9);
    if(disk <= 0.012) discard;
    float density = disk * vOpacity * (0.45 + 0.75*puff);

    // ---- lighting
    // fake normal from the density gradient (light comes from above/sun);
    // forward differences off the same tile — 2 fetches instead of 4 fbm calls
    const float E = 0.14;
    vec2 grad = vec2(
      fbmT(P1 + vec2(E, 0.0)) - a1,
      fbmT(P1 + vec2(0.0, E)) - a1
    );
    vec3 N = normalize(vec3(-grad*8.0, 1.0));
    float ndl = max(dot(N, uSunDir), 0.0);
    // silver lining: forward scattering when sun is behind the smoke
    vec3 viewDir = normalize(uCamPos - vWorld);
    float forward = pow(max(dot(viewDir, uSunDir), 0.0), 3.0);
    float edge = 1.0 - smoothstep(0.1, 0.9, density);

    // Wildfire smoke reads light grey / tan where sunlit and dark slate in
    // shadow. The old palette was too dark and too warm, which combined with the
    // amber underlight below to turn the whole plume into a brown wall.
    vec3 base = mix(vec3(0.52,0.51,0.50), vec3(0.17,0.17,0.18), vDark);
    base = mix(base, vec3(0.72,0.72,0.73), smoothstep(40.0, 150.0, vWorld.y)*0.7); // lighten with altitude
    // night: sky/sun contribution collapses first...
    float nightMul = mix(1.0, 0.10, uNight);
    vec3 col = base * uSkyAmbient * 0.55 * nightMul;
    col += base * uSunColor * (0.35 + 0.65*ndl) * (1.0 - vDark*0.35) * nightMul;
    col += uSunColor * forward * edge * (0.5 + 0.5*(1.0-vDark)) * 0.8 * nightMul;   // rim glow
    // Firelight is strongest on young lower billows and thin rims. Mature smoke keeps a
    // dark core instead of accumulating two broad amber illumination terms.
    // Amber underlight belongs on the young billows right above the flame zone,
    // not across the whole column: a broad range here tinted every puff on
    // screen orange and hid the fire behind its own glow.
    float young = 1.0 - smoothstep(3.0, 10.0, vAgeS);
    vec3 nearFire = min(fireLightAt(vWorld, uFireLights, uFireCount, 70.0), vec3(1.25, 0.72, 0.36));
    float underlight = 0.02 + edge * 0.10 + young * (0.14 + edge * 0.30);
    col += nearFire * underlight * mix(vec3(1.0), vec3(1.0,0.6,0.3), 0.65);

    float alpha = clamp(density, 0.0, 1.0);
    // Puffs are meant to accumulate into a plume, so each one stays thin.
    alpha *= 0.74;
    // At night the eye must see flame depth through the plume; preserve billows but avoid an opaque amber wall.
    alpha *= mix(1.0, 0.68, uNight);
    // Near-camera fade: without this, one puff drifting over the lens seals the
    // whole view. Puffs dissolve within a few metres and ramp back in by ~18 m.
    alpha *= smoothstep(2.5, 18.0, distance(uCamPos, vWorld));
    // tactical/satellite view: thin the smoke so burn scar + perimeter stay readable from high above
    alpha *= 1.0 - smoothstep(90.0, 240.0, uCamPos.y - vWorld.y) * 0.62;
    gl_FragColor = vec4(col*alpha, alpha); // premultiplied
  }
`;

// ---------------------------------------------------------------- EMBERS
export const EMBER_VERT = /* glsl */`
  attribute vec3 aPos;
  attribute vec4 aData; // x size(m), y heat, z seed, w velocity magnitude (stretch)
  attribute vec3 aVel;
  varying float vHeat;
  varying float vSeed;
  varying vec2 vUv;
  void main(){
    vHeat = aData.y;
    vSeed = aData.z;
    // cross-plane: quad A spans X, quad B spans Z — pick the moving axis
    float uAx = (abs(position.x) > 0.25) ? position.x : position.z;
    vUv = vec2(uAx + 0.5, position.y + 0.5);
    vec4 mv = viewMatrix * vec4(aPos, 1.0);
    float d = max(-mv.z, 0.6);
    // screen-facing right/up in view space
    vec2 right = vec2(1.0, 0.0);
    vec2 up = vec2(0.0, 1.0);
    // rotate by velocity direction (view space) and stretch
    vec3 vmv = (viewMatrix * vec4(normalize(aVel + vec3(1e-5)), 0.0)).xyz;
    vec2 dir2 = normalize(vmv.xy + vec2(1e-5, 1e-5));
    float stretch = 1.0 + aData.w * 2.4;
    // world-size ember, distance-compensated for visibility but clamped near camera
    float s = aData.x * (0.9 + 1.6 * clamp(d / 90.0, 0.0, 1.0));
    vec2 p = vec2(uAx, position.y) * s;
    p = vec2(dot(p, dir2), dot(p, vec2(-dir2.y, dir2.x)));
    p.x *= stretch;
    mv.xy += p;
    gl_Position = projectionMatrix * mv;
  }
`;

export const EMBER_FRAG = /* glsl */`
  ${COMMON}
  varying float vHeat;
  varying float vSeed;
  varying vec2 vUv;
  void main(){
    vec2 uv = vUv*2.0 - 1.0;
    float r = length(uv);
    float disk = 1.0 - smoothstep(0.25, 1.0, r);
    if(disk <= 0.02 || vHeat <= 0.01) discard;
    vec3 col = fireRamp(clamp(vHeat*0.9 + 0.15, 0.0, 1.0));
    float twinkle = 0.7 + 0.3*sin(vSeed*90.0);
    gl_FragColor = vec4(col * disk * vHeat * 2.2 * twinkle, disk * vHeat);
  }
`;

// ---------------------------------------------------------------- SKY
export const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  void main(){
    vDir = position;
    vec4 mv = modelViewMatrix * vec4(position,1.0);
    gl_Position = projectionMatrix * mv;
  }
`;

export const SKY_FRAG = /* glsl */`
  ${COMMON}
  uniform vec3 uSunDir, uSunColor;
  uniform float uNight, uTime;
  uniform vec3 uMoonDir;
  varying vec3 vDir;

  float starHash(vec3 p){
    return fract(sin(dot(p, vec3(12.9898,78.233, 37.719))) * 43758.5453);
  }

  void main(){
    vec3 d = normalize(vDir);
    float h = clamp(d.y, -0.2, 1.0);

    // day gradient
    float sunH = uSunDir.y;
    vec3 dayZenith = vec3(0.22,0.42,0.72);
    vec3 dayHorizon = vec3(0.74,0.82,0.90);
    // sunset gradient
    vec3 sunsetZenith = vec3(0.16,0.16,0.32);
    vec3 sunsetHorizon = vec3(0.98,0.52,0.22);
    // night
    vec3 nightZenith = vec3(0.012,0.016,0.035);
    vec3 nightHorizon = vec3(0.035,0.045,0.08);

    float sunAmount = smoothstep(-0.12, 0.25, sunH) * (1.0 - uNight); // explicit night override
    float sunsetAmount = (1.0 - abs(sunH)*2.6) * (1.0 - uNight);
    sunsetAmount = clamp(sunsetAmount, 0.0, 1.0);

    vec3 zenith = mix(nightZenith, dayZenith, sunAmount);
    vec3 horizon = mix(nightHorizon, dayHorizon, sunAmount);
    zenith = mix(zenith, sunsetZenith, sunsetAmount*0.85);
    horizon = mix(horizon, sunsetHorizon, sunsetAmount*0.9);

    float grad = pow(1.0 - clamp(h,0.0,1.0), 2.2);
    vec3 col = mix(zenith, horizon, grad);

    // sun disc + glow
    float sd = dot(d, uSunDir);
    float daylight = 1.0 - uNight;
    col += uSunColor * pow(max(sd,0.0), 900.0) * 6.0 * daylight;
    col += uSunColor * pow(max(sd,0.0), 8.0) * 0.22 * daylight;
    // sunset band across the sun azimuth
    float sunAz = atan(uSunDir.x, uSunDir.z);
    float fragAz = atan(d.x, d.z);
    float azAlign = pow(max(cos(fragAz - sunAz),0.0), 3.0);
    col += vec3(1.0,0.45,0.15) * sunsetAmount * azAlign * pow(1.0-clamp(h,0.0,1.0), 3.0) * 0.8;

    // stars (night)
    if(uNight > 0.02 && d.y > -0.05){
      vec3 sp = floor(d * 220.0);
      float sh = starHash(sp);
      float star = step(0.9975, sh) * pow(fract(sh*91.0), 2.0);
      float twinkle = 0.6 + 0.4*sin(uTime*(1.0+sh*4.0) + sh*50.0);
      col += vec3(0.9,0.95,1.0) * star * twinkle * uNight * smoothstep(0.0,0.25,d.y) * (1.5 - sh);
    }
    // moon
    float md = dot(d, uMoonDir);
    col += vec3(0.85,0.9,1.0) * smoothstep(0.9996, 0.99985, md) * uNight * 2.0;
    col += vec3(0.4,0.5,0.7) * pow(max(md,0.0), 90.0) * uNight * 0.35;

    gl_FragColor = vec4(col, 1.0);
  }
`;

// ---------------------------------------------------------------- GRASS

// Shared instance transform (lit pass + shadow depth pass): wind bending and
// the player-camera distance fade, so grass that is not drawn casts nothing.
export const GRASS_TRANSFORM = /* glsl */`
  attribute vec3 aOffset;
  attribute vec4 aBlade; // x height, y lean dir angle, z phase, w dryness
  uniform float uTime;
  uniform vec3 uWind;
  uniform float uGrassScale;
  uniform vec3 uCamPos;
  vec3 grassWorldPos(vec3 position, vec2 uv, out float fade){
    float h = aBlade.x * uGrassScale;
    float upness = uv.y;
    // wind waves travelling across the field
    float wavePhase = dot(aOffset.xz, normalize(uWind.xz + vec2(1e-4))*0.35) - uTime*(1.2+length(uWind.xz)*0.16);
    float gust = 0.5+0.5*sin(wavePhase + aBlade.z*6.2831);
    float bend = (0.18 + 0.5*gust*length(uWind.xz)/9.0) * pow(upness, 1.7);
    vec2 leanDir = vec2(cos(aBlade.y), sin(aBlade.y));
    vec3 wp = position;
    wp.xz += (leanDir*(0.6) + normalize(uWind.xz+vec2(1e-4))*gust) * bend * h;
    wp.y *= h;
    wp += aOffset;
    float d = distance(uCamPos, wp);
    fade = 1.0 - smoothstep(120.0, 170.0, d);
    return wp;
  }
`;

export const GRASS_VERT = /* glsl */`
  ${COMMON}
  ${GRASS_TRANSFORM}
  varying vec2 vUv;
  varying float vDry;
  varying vec3 vWorld;
  varying float vFade;
  void main(){
    vUv = uv;
    vDry = aBlade.w;
    float fade;
    vec3 wp = grassWorldPos(position, uv, fade);
    vWorld = wp;
    vFade = fade;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp,1.0);
  }
`;

// depth-only pass: keeps the same visibility rules as the lit pass (distance
// fade + burned-away blades) so shadows track what is actually drawn
export const GRASS_DEPTH_VERT = /* glsl */`
  ${GRASS_TRANSFORM}
  varying vec3 vWorld;
  varying float vFade;
  void main(){
    float fade;
    vec3 wp = grassWorldPos(position, uv, fade);
    vWorld = wp;
    vFade = fade;
    gl_Position = projectionMatrix * viewMatrix * vec4(wp,1.0);
  }
`;

export const GRASS_DEPTH_FRAG = /* glsl */`
  ${COMMON}
  uniform sampler2D uFireTex;
  uniform float uGridN, uWorldSize;
  varying vec3 vWorld;
  varying float vFade;
  void main(){
    if(vFade <= 0.0) discard;
    vec4 F = sampleFire(vWorld.xz, uWorldSize, uGridN, uFireTex);
    if(F.a > 0.45) discard;   // burned grass is gone
    gl_FragColor = vec4(1.0);
  }
`;

export const GRASS_FRAG = /* glsl */`
  ${COMMON}
  ${SHADOW_GLSL}
  uniform vec3 uCamPos, uSunDir, uSunColor, uSkyAmbient, uGroundAmb;
  uniform float uNight, uTime;
  uniform sampler2D uFireTex;
  uniform float uGridN, uWorldSize;
  uniform vec4 uFireLights[8];
  uniform int uFireCount;
  varying vec2 vUv;
  varying float vDry;
  varying vec3 vWorld;
  varying float vFade;

  void main(){
    if(vFade <= 0.0) discard;
    vec4 F = sampleFire(vWorld.xz, uWorldSize, uGridN, uFireTex);
    // burned grass is gone
    if(F.a > 0.45) discard;
    float dry = vDry;
    vec3 green = vec3(0.08,0.14,0.04);
    vec3 yellow = vec3(0.42,0.36,0.12);
    vec3 col = mix(green, yellow, dry);
    col *= 0.75 + 0.5*vnoise(vWorld.xz*3.0);
    // scorch darkening before full burn
    col *= 1.0 - smoothstep(0.05,0.45,F.a)*0.7;

    float ndl = 0.6 + 0.4*max(uSunDir.y, 0.0);
    // grass under a tree sits inside the tree's shadow — without this the tufts
    // glow inside every shaded patch and give the "pasted on" look right back
    float shade = sunShadow(vWorld, vec3(0.0, 1.0, 0.0), uSunDir);
    vec3 light = uSkyAmbient*0.5 + uSunColor*ndl*0.8*shade;
    col *= light;
    col += fireRamp(clamp(F.r,0.0,1.0)) * F.r * 1.4;  // burning grass glows at base
    col += col * fireLightAt(vWorld, uFireLights, uFireCount, 50.0);
    float alpha = vFade * (0.85 - 0.35*smoothstep(0.0,1.0,vUv.y)*0.0);
    // tip alpha fade
    alpha *= mix(1.0, 0.0, smoothstep(0.85, 1.0, vUv.y)*0.0);
    gl_FragColor = vec4(col, alpha);
  }
`;

// ---------------------------------------------------------------- POST FX
export const POST_VERT = /* glsl */`
  varying vec2 vUv;
  void main(){
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// bloom prefilter
export const BRIGHT_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform float uThreshold;
  varying vec2 vUv;
  void main(){
    vec3 c = texture2D(tDiffuse, vUv).rgb;
    float l = dot(c, vec3(0.2126,0.7152,0.0722));
    float k = max(l - uThreshold, 0.0) / max(l, 1e-4);
    gl_FragColor = vec4(c * k, 1.0);
  }
`;

export const BLUR_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform vec2 uDir; // (1/w,0) or (0,1/h)
  varying vec2 vUv;
  void main(){
    vec3 s = texture2D(tDiffuse, vUv).rgb * 0.2270270270;
    s += texture2D(tDiffuse, vUv + uDir*1.3846153846).rgb * 0.3162162162;
    s += texture2D(tDiffuse, vUv - uDir*1.3846153846).rgb * 0.3162162162;
    s += texture2D(tDiffuse, vUv + uDir*3.2307692308).rgb * 0.0702702703;
    s += texture2D(tDiffuse, vUv - uDir*3.2307692308).rgb * 0.0702702703;
    gl_FragColor = vec4(s, 1.0);
  }
`;

// Shared by the DOF prefilter and the god-ray occlusion mask: reconstruct
// linear view-space depth (metres) from the scene depth texture. uNearFar is
// the perspective camera's (near, far).
const DEPTH_GLSL = /* glsl */`
  uniform sampler2D tDepth;
  uniform vec2 uNearFar;
  float linearDepth(vec2 uv){
    float z = texture2D(tDepth, uv).r * 2.0 - 1.0;
    return 2.0 * uNearFar.x * uNearFar.y
         / (uNearFar.y + uNearFar.x - z * (uNearFar.y - uNearFar.x));
  }
`;

// ---- depth of field ----
// Half-res prefilter: circle of confusion from linear depth around a focus
// distance, colour PREMULTIPLIED by CoC (a = CoC). Premultiplying means the
// separable blur that follows only spreads out-of-focus pixels: in-focus
// pixels contribute nothing to the blurred image, so sharp subjects do not
// bleed a halo into a blurred background (normalised again in the combine).
export const DOF_COC_FRAG = /* glsl */`
  ${DEPTH_GLSL}
  uniform sampler2D tScene;
  uniform float uDofFocus;    // focus distance, metres
  uniform float uDofStrength; // 0 = off, 1 = full
  uniform float uDofRange;    // >1 widens the in-focus zone
  varying vec2 vUv;
  void main(){
    float d = linearDepth(vUv);
    float f = max(uDofFocus, 1.0);
    // near field sharpens quickly in front of focus; far field eases in over
    // ~2.2x focus distance and never quite reaches full blur (cinematic, not
    // tilt-shift). The max(, m) floors keep close focus from going liquid.
    float nearC = clamp((f - d) / max(f * 0.60 * uDofRange, 4.0), 0.0, 1.0);
    float farC  = clamp((d - f) / max(f * 2.20 * uDofRange, 30.0), 0.0, 1.0) * 0.85;
    float coc = max(nearC, farC) * uDofStrength;
    gl_FragColor = vec4(texture2D(tScene, vUv).rgb * coc, coc);
  }
`;

// RGBA separable gaussian (13-tap equivalent via linear sampling) for the
// premultiplied colour+CoC buffer. Alpha blurs with the colour so the CoC
// itself spreads: foreground blur correctly spills past its own silhouette.
export const DOF_BLUR_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform vec2 uDir; // (1/w,0) or (0,1/h)
  varying vec2 vUv;
  void main(){
    vec4 s = texture2D(tDiffuse, vUv) * 0.1964825501;
    s += texture2D(tDiffuse, vUv + uDir*1.4117647059) * 0.2969069646;
    s += texture2D(tDiffuse, vUv - uDir*1.4117647059) * 0.2969069646;
    s += texture2D(tDiffuse, vUv + uDir*3.2941176471) * 0.0944703978;
    s += texture2D(tDiffuse, vUv - uDir*3.2941176471) * 0.0944703978;
    s += texture2D(tDiffuse, vUv + uDir*5.1764705882) * 0.0103813624;
    s += texture2D(tDiffuse, vUv - uDir*5.1764705882) * 0.0103813624;
    gl_FragColor = s;
  }
`;

// Full-res combine: blend the sharp scene toward the normalised half-res blur
// by the (blurred) CoC. Runs on OPAQUES ONLY — transparents (smoke/flames)
// are drawn on top afterwards so depth-less particles never inherit the
// focus of whatever happens to be behind them.
export const DOF_COMBINE_FRAG = /* glsl */`
  uniform sampler2D tScene; // full-res sharp opaques
  uniform sampler2D tDof;   // half-res blurred (rgb premultiplied by CoC, a = CoC)
  varying vec2 vUv;
  void main(){
    vec3 sharp = texture2D(tScene, vUv).rgb;
    vec4 b = texture2D(tDof, vUv);
    vec3 blurred = b.rgb / max(b.a, 1e-3);
    float k = smoothstep(0.02, 0.85, b.a);
    gl_FragColor = vec4(mix(sharp, blurred, k), 1.0);
  }
`;

// ---- volumetric god rays ----
// Half-res occlusion mask: bright where open sky shows through, dark where
// geometry or the smoke plume covers it. The depth gate (opaque depth at/near
// the far plane — the sky mesh writes no depth) kills flames and lit terrain;
// within the gate the LUMINANCE term lets the plume, which is darker than the
// sky behind it, carve the shafts. Kept to the sun's neighbourhood so bright
// horizon sky elsewhere cannot flood the radial blur.
export const GODRAY_MASK_FRAG = /* glsl */`
  ${DEPTH_GLSL}
  uniform sampler2D tScene;   // scene AFTER transparents — smoke occludes
  uniform vec2 uSunUv;        // sun position, uv space
  uniform float uAspect;
  varying vec2 vUv;
  void main(){
    float sky = smoothstep(1200.0, 2800.0, linearDepth(vUv));
    vec3 c = texture2D(tScene, vUv).rgb;
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
    float m = sky * smoothstep(0.06, 0.7, lum);
    float r = length((vUv - uSunUv) * vec2(uAspect, 1.0));
    m *= smoothstep(1.0, 0.25, r);
    gl_FragColor = vec4(c * m, m);
  }
`;

// Radial blur toward the sun (GPU-Gems-3 style: density/decay-weighted march).
// Run twice at half res — 16 taps short-range then 16 taps long-range over the
// first result — for 256 effective taps without banding.
export const GODRAY_BLUR_FRAG = /* glsl */`
  uniform sampler2D tDiffuse;
  uniform vec2 uSunUv;
  uniform float uDensity; // fraction of the pixel→sun ray covered by the march
  uniform float uDecay;   // per-tap falloff
  varying vec2 vUv;
  void main(){
    vec2 duv = (uSunUv - vUv) * uDensity / 16.0;
    vec2 uv = vUv;
    vec4 acc = vec4(0.0);
    float w = 1.0, wsum = 0.0;
    for(int i = 0; i < 16; i++){
      acc += texture2D(tDiffuse, uv) * w;
      wsum += w;
      w *= uDecay;
      uv += duv;
    }
    gl_FragColor = acc / wsum;
  }
`;

// final composite: god rays + bloom + heat haze + ACES + grade + vignette + grain
export const COMPOSITE_FRAG = /* glsl */`
  ${COMMON}
  uniform sampler2D tScene;
  uniform sampler2D tBloom;
  uniform sampler2D tGodRay;  // radially blurred occlusion mask (GODRAY_* passes)
  uniform float uExposure;
  uniform float uBloomStrength;
  uniform float uTime;
  uniform float uHeat;        // 0..1 global heat-haze amount
  uniform float uShaftStrength; // god-ray strength, 0 = off
  uniform vec3  uSunTint;
  uniform float uAspect;
  uniform float uNight;
  varying vec2 vUv;

  vec3 aces(vec3 x){
    return clamp((x*(2.51*x+0.03))/(x*(2.43*x+0.59)+0.14), 0.0, 1.0);
  }

  void main(){
    vec2 uv = vUv;

    // ---- heat haze: distort sampling near bright fire (bloom tex acts as mask)
    float mask = dot(texture2D(tBloom, uv - vec2(0.0, 0.045)).rgb, vec3(0.33));
    mask = smoothstep(0.22, 0.85, mask);
    if(mask > 0.001 && uHeat > 0.0){
      float n = fbmT(uv*vec2(uAspect,1.0)*9.0 + vec2(0.0, -uTime*0.9));
      float n2 = fbmT2(uv*vec2(uAspect,1.0)*17.0 + vec2(uTime*0.6, -uTime*1.4));
      vec2 off = vec2(n-0.5, n2*0.7-0.35) * 0.005 * mask * uHeat;
      // distortion rises just above fire: bias upward
      off.y -= 0.004 * mask * uHeat;
      uv += off;
    }

    vec3 col = texture2D(tScene, uv).rgb;

    // ---- volumetric god rays: occlusion mask (sky minus geometry minus smoke)
    // radially blurred toward the sun at half res, added back sun-tinted.
    // Pre-tonemap so the shafts grade with the rest of the frame.
    if(uShaftStrength > 0.001){
      col += texture2D(tGodRay, vUv).rgb * uSunTint * uShaftStrength;
    }

    // ---- bloom
    vec3 bloom = texture2D(tBloom, vUv).rgb;
    col += bloom * uBloomStrength;

    // ---- exposure + tonemap
    col *= uExposure;
    col = aces(col);

    // ---- grade: cool shadows at night, warm highlights at sunset (already in lights), gentle lift
    col = pow(col, vec3(0.98, 1.0, 1.04));           // slight warm-cool split
    col = mix(col, col*vec3(0.82,0.9,1.15), uNight*0.45); // night blue shift

    // ---- vignette + grain
    float vg = 1.0 - 0.32*pow(length((vUv-0.5)*vec2(uAspect,1.0)*0.9), 2.4);
    col *= vg;
    float grain = (hash12(vUv*913.0 + fract(uTime)*571.0) - 0.5) * 0.028;
    col += grain;

    gl_FragColor = vec4(col, 1.0);
  }
`;
