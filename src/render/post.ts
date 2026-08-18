import * as THREE from 'three';
import {
  POST_VERT, BRIGHT_FRAG, BLUR_FRAG, COMPOSITE_FRAG,
  DOF_COC_FRAG, DOF_BLUR_FRAG, DOF_COMBINE_FRAG,
  GODRAY_MASK_FRAG, GODRAY_BLUR_FRAG,
} from './shaders';

// HDR scene target + 3-level bloom + DOF + god rays + heat-haze composite with
// ACES grade. All fullscreen passes draw a PlaneGeometry(2,2) quad.
//
// Frame anatomy (DOF on):
//   1. OPAQUES  -> sceneRT   (colour + depth texture; sky writes no depth)
//   2. CoC prefilter          sceneRT -> dofRT (half res, colour premul by CoC)
//   3. separable blur         dofRT <-> bloomB (bloomB reused as scratch)
//   4. DOF combine            sceneRT + dofRT -> sceneB (full res)
//   5. TRANSPARENTS -> sceneB (smoke/flames/embers, depth-tested against the
//      SHARED depth texture, drawn after DOF so depth-less particles never
//      inherit the focus of whatever is behind them)
//   6. bright + bloom chain from sceneB (unchanged)
//   7. god-ray mask (sceneB + depth) -> godRT, radial blur x2 (bloomB scratch)
//   8. composite -> screen
// With DOF off, step 1 renders the whole scene into sceneRT and steps 2-5 are
// skipped; god rays are skipped when their strength is 0. Both effects are
// independently gated by their strength uniforms.

/** Objects whose material is transparent AND writes no depth (smoke, flames,
 *  embers, ash, tactical overlays) go to layer 1 and are drawn after DOF.
 *  Grass is transparent but depth-writing alpha-cutout foliage — it stays in
 *  the opaque pass, where its depth participates in the CoC. */
const OVERLAY_LAYER = 1;

export class PostPipeline {
  sceneRT: THREE.WebGLRenderTarget;
  sceneB: THREE.WebGLRenderTarget;
  bloomA: THREE.WebGLRenderTarget;
  bloomB: THREE.WebGLRenderTarget;
  bloomC: THREE.WebGLRenderTarget;
  dofRT: THREE.WebGLRenderTarget;
  godRT: THREE.WebGLRenderTarget;
  private depthTex: THREE.DepthTexture;
  private scene: THREE.Scene = new THREE.Scene();
  private cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private brightMat: THREE.ShaderMaterial;
  private blurMat: THREE.ShaderMaterial;
  private compMat: THREE.ShaderMaterial;
  private dofCocMat: THREE.ShaderMaterial;
  private dofBlurMat: THREE.ShaderMaterial;
  private dofCombineMat: THREE.ShaderMaterial;
  private godMaskMat: THREE.ShaderMaterial;
  private godBlurMat: THREE.ShaderMaterial;
  private quad: THREE.Mesh;
  private w = 2;
  private h = 2;
  private dofStrength = 0;

  constructor(noiseTex: THREE.Texture | null = null) {
    const type = THREE.HalfFloatType;
    // one depth texture SHARED by sceneRT (written by the opaque pass) and
    // sceneB (so the transparents pass depth-tests against opaque depth).
    // three r169 resizes/rebinds a render target's depthTexture on demand.
    this.depthTex = PostPipeline.makeDepthTexture(2, 2);
    this.sceneRT = new THREE.WebGLRenderTarget(2, 2, {
      type, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: true, depthTexture: this.depthTex,
    });
    this.sceneB = new THREE.WebGLRenderTarget(2, 2, {
      type, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: true, depthTexture: this.depthTex,
    });
    const half = { type, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false } as const;
    this.bloomA = new THREE.WebGLRenderTarget(2, 2, half);
    this.bloomB = new THREE.WebGLRenderTarget(2, 2, half);
    this.bloomC = new THREE.WebGLRenderTarget(2, 2, half);
    this.dofRT = new THREE.WebGLRenderTarget(2, 2, half);
    this.godRT = new THREE.WebGLRenderTarget(2, 2, half);
    const mkMat = (frag: string, uniforms: Record<string, THREE.IUniform>) => new THREE.ShaderMaterial({
      uniforms, vertexShader: POST_VERT, fragmentShader: frag, depthTest: false, depthWrite: false,
    });
    this.brightMat = mkMat(BRIGHT_FRAG, { tDiffuse: { value: null }, uThreshold: { value: 1.05 } });
    this.blurMat = mkMat(BLUR_FRAG, { tDiffuse: { value: null }, uDir: { value: new THREE.Vector2() } });
    this.dofCocMat = mkMat(DOF_COC_FRAG, {
      tScene: { value: null }, tDepth: { value: null },
      uNearFar: { value: new THREE.Vector2(0.1, 6000) },
      uDofFocus: { value: 80 }, uDofStrength: { value: 0 }, uDofRange: { value: 1 },
    });
    this.dofBlurMat = mkMat(DOF_BLUR_FRAG, { tDiffuse: { value: null }, uDir: { value: new THREE.Vector2() } });
    this.dofCombineMat = mkMat(DOF_COMBINE_FRAG, { tScene: { value: null }, tDof: { value: null } });
    this.godMaskMat = mkMat(GODRAY_MASK_FRAG, {
      tScene: { value: null }, tDepth: { value: null },
      uNearFar: { value: new THREE.Vector2(0.1, 6000) },
      uSunUv: { value: new THREE.Vector2(10, 10) }, uAspect: { value: 1 },
    });
    this.godBlurMat = mkMat(GODRAY_BLUR_FRAG, {
      tDiffuse: { value: null }, uSunUv: { value: new THREE.Vector2(10, 10) },
      uDensity: { value: 0.3 }, uDecay: { value: 0.95 },
    });
    this.compMat = mkMat(COMPOSITE_FRAG, {
      tScene: { value: null }, tBloom: { value: null }, tGodRay: { value: null },
      uExposure: { value: 1.1 }, uBloomStrength: { value: 0.55 },
      uTime: { value: 0 }, uHeat: { value: 0 },
      uShaftStrength: { value: 0 }, uSunTint: { value: new THREE.Color(1.0, 0.9, 0.75) },
      uAspect: { value: 1 }, uNight: { value: 0 },
      uNoiseTex: { value: noiseTex },   // heat-haze noise (see COMMON/fbmT)
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.brightMat);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
  }

  private static makeDepthTexture(w: number, h: number) {
    const t = new THREE.DepthTexture(w, h);
    t.type = THREE.UnsignedIntType;       // DEPTH_COMPONENT24 — same as the shadow pass
    t.minFilter = THREE.NearestFilter;    // depth textures are not filterable
    t.magFilter = THREE.NearestFilter;
    return t;
  }

  resize(w: number, h: number, pixelRatio: number) {
    this.w = w; this.h = h;
    const pw = Math.max(2, Math.floor(w * pixelRatio));
    const ph = Math.max(2, Math.floor(h * pixelRatio));
    // Fresh shared depth texture: setSize() deallocates the old attachment via
    // the dispose event, and swapping in a new texture keeps both framebuffers
    // rebuilding against the same object instead of racing the deallocation.
    this.depthTex.dispose();
    this.depthTex = PostPipeline.makeDepthTexture(pw, ph);
    this.sceneRT.depthTexture = this.depthTex;
    this.sceneB.depthTexture = this.depthTex;
    this.sceneRT.setSize(pw, ph);
    this.sceneB.setSize(pw, ph);
    const bw = Math.max(2, pw >> 1), bh = Math.max(2, ph >> 1);
    this.bloomA.setSize(bw, bh);
    // bloomB is the ping-pong temp inside blur2() (and the DOF/god-ray scratch);
    // leaving it at its 2x2 initial size collapsed every blur chain through 4
    // pixels, so "bloom" was a flat wash.
    this.bloomB.setSize(bw, bh);
    this.bloomC.setSize(Math.max(2, bw >> 1), Math.max(2, bh >> 1));
    this.dofRT.setSize(bw, bh);
    this.godRT.setSize(bw, bh);
    this.compMat.uniforms.uAspect.value = pw / ph;
    this.godMaskMat.uniforms.uAspect.value = pw / ph;
  }

  bloomUniforms() { return this.compMat.uniforms; }

  /** Route transparent-no-depth-write materials (smoke, flames, embers, ash,
   *  overlays) to the overlay layer, everything else to layer 0. Runs each
   *  frame so dynamically added objects (lightning) are classified too. */
  private partitionScene(scene: THREE.Scene) {
    scene.traverse((o) => {
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat || Array.isArray(mat)) return;
      o.layers.set(mat.transparent === true && mat.depthWrite === false ? OVERLAY_LAYER : 0);
    });
  }

  private fullscreen(renderer: THREE.WebGLRenderer, mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null) {
    this.quad.material = mat;
    renderer.setRenderTarget(target);
    renderer.render(this.scene, this.cam);
  }

  render(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, scene: THREE.Scene, dt: number) {
    const dofOn = this.dofStrength > 0.001;
    const godOn = (this.compMat.uniforms.uShaftStrength.value as number) > 0.001;
    const prevMask = camera.layers.mask;
    this.dofCocMat.uniforms.uNearFar.value.set(camera.near, camera.far);
    this.godMaskMat.uniforms.uNearFar.value.set(camera.near, camera.far);

    // 1. scene → HDR
    let src = this.sceneRT;
    if (dofOn) {
      // opaques own the depth buffer; transparents come back after the combine
      this.partitionScene(scene);
      camera.layers.set(0);
      renderer.setRenderTarget(this.sceneRT);
      renderer.clear(true, true, true);
      renderer.render(scene, camera);

      // CoC prefilter → dofRT (half res), separable blur via bloomB scratch
      this.dofCocMat.uniforms.tScene.value = this.sceneRT.texture;
      this.dofCocMat.uniforms.tDepth.value = this.depthTex;
      this.fullscreen(renderer, this.dofCocMat, this.dofRT);
      this.dofBlurMat.uniforms.tDiffuse.value = this.dofRT.texture;
      this.dofBlurMat.uniforms.uDir.value.set(1 / this.dofRT.width, 0);
      this.fullscreen(renderer, this.dofBlurMat, this.bloomB);
      this.dofBlurMat.uniforms.tDiffuse.value = this.bloomB.texture;
      this.dofBlurMat.uniforms.uDir.value.set(0, 1 / this.dofRT.height);
      this.fullscreen(renderer, this.dofBlurMat, this.dofRT);

      // combine sharp + blurred → sceneB, then transparents on top
      this.dofCombineMat.uniforms.tScene.value = this.sceneRT.texture;
      this.dofCombineMat.uniforms.tDof.value = this.dofRT.texture;
      this.fullscreen(renderer, this.dofCombineMat, this.sceneB);
      camera.layers.set(OVERLAY_LAYER);
      renderer.setRenderTarget(this.sceneB);
      renderer.render(scene, camera);
      src = this.sceneB;
    } else {
      // classic single pass — render every layer regardless of a previous
      // frame's partition so nothing vanishes when DOF is toggled off
      camera.layers.enableAll();
      renderer.setRenderTarget(this.sceneRT);
      renderer.clear(true, true, true);
      renderer.render(scene, camera);
    }
    camera.layers.mask = prevMask;

    // 2. bright pass → bloomA
    this.brightMat.uniforms.tDiffuse.value = src.texture;
    this.fullscreen(renderer, this.brightMat, this.bloomA);

    // 3. blur bloomA → bloomB → bloomC (ping-pong at two scales)
    const blur2 = (s: THREE.WebGLRenderTarget, tmp: THREE.WebGLRenderTarget, dst: THREE.WebGLRenderTarget, w: number, h: number) => {
      // horizontal: s -> tmp
      this.blurMat.uniforms.tDiffuse.value = s.texture;
      this.blurMat.uniforms.uDir.value.set(1 / w, 0);
      this.fullscreen(renderer, this.blurMat, tmp);
      // vertical: tmp -> dst
      this.blurMat.uniforms.tDiffuse.value = tmp.texture;
      this.blurMat.uniforms.uDir.value.set(0, 1 / h);
      this.fullscreen(renderer, this.blurMat, dst);
    };
    blur2(this.bloomA, this.bloomB, this.bloomC, this.bloomA.width, this.bloomA.height);
    // second, wider pass: bloomC -> bloomB(tmp) -> bloomA
    blur2(this.bloomC, this.bloomB, this.bloomA, this.bloomA.width, this.bloomA.height);
    // after these calls bloomA holds the wide blur (composite samples it)

    // 4. god rays: occlusion mask from the post-transparent scene + opaque
    // depth, radially blurred toward the sun twice (bloomB is scratch again)
    if (godOn) {
      this.godMaskMat.uniforms.tScene.value = src.texture;
      this.godMaskMat.uniforms.tDepth.value = this.depthTex;
      this.fullscreen(renderer, this.godMaskMat, this.godRT);
      this.godBlurMat.uniforms.tDiffuse.value = this.godRT.texture;
      this.godBlurMat.uniforms.uDensity.value = 0.32;
      this.godBlurMat.uniforms.uDecay.value = 0.94;
      this.fullscreen(renderer, this.godBlurMat, this.bloomB);
      this.godBlurMat.uniforms.tDiffuse.value = this.bloomB.texture;
      this.godBlurMat.uniforms.uDensity.value = 0.9;
      this.godBlurMat.uniforms.uDecay.value = 0.97;
      this.fullscreen(renderer, this.godBlurMat, this.godRT);
    }

    // 5. composite → screen
    this.compMat.uniforms.tScene.value = src.texture;
    this.compMat.uniforms.tBloom.value = this.bloomA.texture;
    this.compMat.uniforms.tGodRay.value = this.godRT.texture;
    this.compMat.uniforms.uTime.value += dt;
    renderer.setRenderTarget(null);
    renderer.clear(true, false, false);
    this.fullscreen(renderer, this.compMat, null);
  }

  setViewParams(
    exposure: number, bloom: number, heat: number, night: number,
    sunScreenUv: THREE.Vector2, shaft: number, sunTint?: THREE.Color,
  ) {
    const u = this.compMat.uniforms;
    u.uExposure.value = exposure;
    u.uBloomStrength.value = bloom;
    u.uHeat.value = heat;
    u.uNight.value = night;
    u.uShaftStrength.value = shaft;
    if (sunTint) (u.uSunTint.value as THREE.Color).copy(sunTint);
    this.godMaskMat.uniforms.uSunUv.value.copy(sunScreenUv);
    this.godBlurMat.uniforms.uSunUv.value.copy(sunScreenUv);
  }

  /** Depth of field. strength 0 disables every DOF pass (and the opaque /
   *  transparent scene split). focus is in metres; a showcase mode can drive
   *  this directly for a rack focus. range >1 widens the in-focus zone. */
  setDof(focus: number, strength: number, range = 1) {
    this.dofStrength = strength;
    const u = this.dofCocMat.uniforms;
    u.uDofFocus.value = focus;
    u.uDofStrength.value = strength;
    u.uDofRange.value = range;
  }

  dispose() {
    this.sceneRT.dispose();
    this.sceneB.dispose();
    this.bloomA.dispose();
    this.bloomB.dispose();
    this.bloomC.dispose();
    this.dofRT.dispose();
    this.godRT.dispose();
    this.depthTex.dispose();
    this.brightMat.dispose();
    this.blurMat.dispose();
    this.compMat.dispose();
    this.dofCocMat.dispose();
    this.dofBlurMat.dispose();
    this.dofCombineMat.dispose();
    this.godMaskMat.dispose();
    this.godBlurMat.dispose();
    this.quad.geometry.dispose();
    this.scene.clear();
  }
}
