import * as THREE from 'three';
import { saturate, clamp, lerp } from '../config';

// Camera systems: free-flight, cinematic auto-director, firefighter ground
// camera, drone, satellite/tactical.

export type CameraModeName = 'free' | 'cinematic' | 'firefighter' | 'drone' | 'satellite' | 'scripted';

export interface CineEvent { pos: THREE.Vector3; kind: string; t: number; weight: number }
export interface GroundViewScore {
  score: number;
  visibility: number;
  centralSubject: boolean;
  centralPlume: boolean;
  trunkDominance: number;
}

export class CameraRig {
  mode: CameraModeName = 'cinematic';
  free = { yaw: 0.4, pitch: -0.08, pos: new THREE.Vector3(10, 6, 26), vel: new THREE.Vector3() };
  keys: Record<string, boolean> = {};
  ff = { pos: new THREE.Vector3(6, 1.7, 16), yaw: Math.PI, pitch: 0.02, vel: new THREE.Vector3(), bob: 0 };
  drone = { pos: new THREE.Vector3(-70, 60, 90), look: new THREE.Vector3(0, 8, 0), vel: new THREE.Vector3() };
  sat = { pos: new THREE.Vector3(0, 420, 160), target: new THREE.Vector3(0, 0, 0) };
  /** showcase-scripted camera: World.updateShowcase writes pos/look every frame */
  scripted = { pos: new THREE.Vector3(0, 80, 150), look: new THREE.Vector3(0, 10, 0) };
  cine = {
    pos: new THREE.Vector3(0, 4, 40), look: new THREE.Vector3(0, 6, 0),
    interest: new THREE.Vector3(0, 6, 0),
    event: null as null | { pos: THREE.Vector3; kind: string; t: number; dur: number },
    shotTimer: 6, shotLen: 11, orbitDir: 1, orbitRadius: 46, orbitHeight: 18,
    seed: Math.random() * 100,
  };
  private camPos = new THREE.Vector3(0, 5, 40);
  private camLook = new THREE.Vector3(0, 6, 0);
  private smoothPos = new THREE.Vector3(0, 5, 40);
  private smoothLook = new THREE.Vector3(0, 6, 0);
  private shake = 0;
  private tmp = new THREE.Vector3();

  constructor(
    public camera: THREE.PerspectiveCamera,
    private worldSize: number,
    private heightAt: (x: number, z: number) => number,
    private groundClear: (x: number, z: number, radius: number) => boolean,
    private scoreGroundView: (x: number, y: number, z: number, tx: number, tz: number) => GroundViewScore,
    private windAtWorld: (x: number, z: number) => { x: number; z: number; s: number },
    private fireLights: Float32Array,
    private fireCount: () => number,
    private eventQueue: () => CineEvent[],
    private burningCentroid: () => THREE.Vector3 | null,
  ) {}

  cutFree(pos: THREE.Vector3, yaw: number, pitch: number) {
    this.mode = 'free';
    this.free.pos.copy(pos);
    this.free.vel.set(0, 0, 0);
    this.free.yaw = yaw;
    this.free.pitch = clamp(pitch, -1.45, 1.45);
    const fwd = new THREE.Vector3(
      Math.sin(yaw) * Math.cos(this.free.pitch),
      Math.sin(this.free.pitch),
      Math.cos(yaw) * Math.cos(this.free.pitch),
    );
    this.camPos.copy(pos);
    this.camLook.copy(pos).add(fwd);
    this.smoothPos.copy(this.camPos);
    this.smoothLook.copy(this.camLook);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
  }

  setMode(m: CameraModeName) {
    if (this.mode === m) return;
    this.mode = m;
    const p = this.camera.position, d = new THREE.Vector3();
    this.camera.getWorldDirection(d);
    if (m === 'free') {
      this.free.pos.copy(this.smoothPos);
      this.free.yaw = Math.atan2(d.x, d.z);
      this.free.pitch = -Math.asin(clamp(d.y, -1, 1));
    } else if (m === 'firefighter') {
      const bc = this.burningCentroid();
      const focus = bc ? bc.clone() : this.smoothLook.clone();
      // Strongest fire-light cluster is a better subject than the arithmetic centroid:
      // it points the shot at visible active fire rather than the middle of the burn scar.
      let strongest = -1;
      for (let i = 0; i < this.fireCount(); i++) {
        const strength = this.fireLights[i * 4 + 3];
        if (strength > strongest) {
          strongest = strength;
          focus.set(this.fireLights[i * 4], this.fireLights[i * 4 + 1], this.fireLights[i * 4 + 2]);
        }
      }
      const spawn = new THREE.Vector3(this.smoothPos.x, 0, this.smoothPos.z);
      if (bc || strongest > 0) {
        const w = this.windAtWorld(focus.x, focus.z);
        const wl = Math.hypot(w.x, w.z) || 1;
        const upwindX = -w.x / wl, upwindZ = -w.z / wl;
        const eye = new THREE.Vector3();
        let accepted: THREE.Vector3 | null = null;
        let acceptedScore = -Infinity;
        let fallback: THREE.Vector3 | null = null;
        let fallbackScore = -Infinity;
        // 6 rings × 32 azimuths = 192 candidates; scoring occurs only on mode entry.
        for (let dist = 70; dist <= 170; dist += 20) {
          for (let ai = 0; ai < 32; ai++) {
            const angle = (ai / 32) * Math.PI * 2;
            const outX = Math.cos(angle), outZ = Math.sin(angle);
            eye.set(focus.x + outX * dist, 0, focus.z + outZ * dist);
            const half = this.worldSize * 0.5 - 6;
            eye.x = clamp(eye.x, -half, half);
            eye.z = clamp(eye.z, -half, half);
            eye.y = this.heightAt(eye.x, eye.z) + 1.7;
            if (!this.groundClear(eye.x, eye.z, 7)) continue;
            const view = this.scoreGroundView(eye.x, eye.y, eye.z, focus.x, focus.z);
            const windAlignment = outX * upwindX + outZ * upwindZ;
            const total = view.score + ((windAlignment + 1) * 0.5) * 0.035;
            if (total > fallbackScore) { fallbackScore = total; fallback = eye.clone(); }
            const validComposition = view.visibility >= 0.65 && view.centralSubject && view.centralPlume && view.trunkDominance < 0.035;
            if (validComposition && total > acceptedScore) {
              acceptedScore = total;
              accepted = eye.clone();
            }
          }
        }
        const vantage = accepted ?? fallback;
        if (vantage) spawn.set(vantage.x, 0, vantage.z);
      }
      this.ff.pos.set(spawn.x, this.heightAt(spawn.x, spawn.z) + 1.7, spawn.z);
      this.ff.yaw = Math.atan2(focus.x - spawn.x, focus.z - spawn.z);
      this.ff.pitch = 0;
      // A smooth path from an aerial/remote camera can travel through terrain and trees.
      // Treat firefighter entry as a deliberate cinematic cut to the validated viewpoint.
      const ffX = Math.sin(this.ff.yaw), ffZ = Math.cos(this.ff.yaw);
      this.camPos.copy(this.ff.pos);
      this.smoothPos.copy(this.ff.pos);
      this.camLook.set(this.ff.pos.x + ffX * 80, this.ff.pos.y + 4, this.ff.pos.z + ffZ * 80);
      this.smoothLook.copy(this.camLook);
      this.camera.position.copy(this.ff.pos);
      this.camera.lookAt(this.camLook);
    } else if (m === 'drone') {
      this.drone.pos.copy(this.smoothPos).add(new THREE.Vector3(0, 24, 0));
      this.drone.look.copy(this.cine.interest);
    } else if (m === 'satellite') {
      const center = this.burningCentroid();
      if (center) this.sat.target.set(center.x * 0.55, center.y, center.z * 0.55);
      this.sat.pos.set(this.sat.target.x, 560, this.sat.target.z + 70);
      this.camPos.copy(this.sat.pos);
      this.camLook.copy(this.sat.target).add(new THREE.Vector3(0, 10, 0));
      this.smoothPos.copy(this.camPos);
      this.smoothLook.copy(this.camLook);
      this.camera.position.copy(this.camPos);
      this.camera.lookAt(this.camLook);
    }
  }

  /** Drive the camera from an external timeline. `cut=true` snaps the smoothing
   *  state so the transition is a hard cut instead of a swooping blend. */
  setScripted(pos: THREE.Vector3, look: THREE.Vector3, cut = false) {
    this.mode = 'scripted';
    this.scripted.pos.copy(pos);
    this.scripted.look.copy(look);
    if (cut) {
      this.camPos.copy(pos);
      this.camLook.copy(look);
      this.smoothPos.copy(pos);
      this.smoothLook.copy(look);
      this.camera.position.copy(pos);
      this.camera.lookAt(look);
    }
  }

  addShake(a: number) { this.shake = Math.min(1.5, this.shake + a); }

  // ---- movement keys: QWERTY (WASD) and AZERTY (ZQSD) both, plus arrows.
  // Keys arrive lower-cased from the layout the user actually types on, so a
  // French keyboard reports 'z' for the key sitting where W is on QWERTY —
  // supporting both sets means neither layout has to think about it.
  private fwdKey() { return this.keys['w'] || this.keys['z'] || this.keys['arrowup']; }
  private backKey() { return this.keys['s'] || this.keys['arrowdown']; }
  private leftKey() { return this.keys['a'] || this.keys['q'] || this.keys['arrowleft']; }
  private rightKey() { return this.keys['d'] || this.keys['arrowright']; }

  /** terrain line-of-sight check: march eye→target, true if no terrain blocks */
  private hasLineOfSight(eye: THREE.Vector3, target: THREE.Vector3): boolean {
    const dx = target.x - eye.x, dz = target.z - eye.z;
    const dist = Math.hypot(dx, dz);
    const steps = Math.max(2, Math.floor(dist / 5));
    const stepX = dx / steps, stepZ = dz / steps;
    const eyeY = eye.y + 6; // look over low vegetation
    const slope = (target.y + 8 - eyeY) / Math.max(steps, 1); // aim slightly above fire base
    for (let i = 1; i < steps; i++) {
      const x = eye.x + stepX * i, z = eye.z + stepZ * i;
      const rayY = eyeY + slope * i;
      if (this.heightAt(x, z) > rayY) return false;
    }
    return true;
  }

  update(dt: number, time: number, intro: { active: boolean; t: number; strikeT: number; igniteT: number; pullEndT: number; strikePos: THREE.Vector3 | null }) {
    this.shake *= Math.exp(-dt * 2.0);
    switch (this.mode) {
      case 'free': this.updateFree(dt); break;
      case 'firefighter': this.updateFF(dt, time); break;
      case 'drone': this.updateDrone(dt, time); break;
      case 'satellite': this.updateSat(dt); break;
      case 'cinematic': this.updateCine(dt, time, intro); break;
      case 'scripted':
        this.camPos.copy(this.scripted.pos);
        this.camLook.copy(this.scripted.look);
        break;
    }
    const k = 1 - Math.exp(-dt * (this.mode === 'satellite' ? 2.4 : 5.5));
    this.smoothPos.lerp(this.camPos, k);
    this.smoothLook.lerp(this.camLook, k);
    this.camera.position.copy(this.smoothPos);
    this.camera.lookAt(this.smoothLook);
    if (this.shake > 0.003) {
      const s = this.shake * 0.1;
      this.camera.position.x += (Math.random() - 0.5) * s;
      this.camera.position.y += (Math.random() - 0.5) * s;
      this.camera.rotateZ((Math.random() - 0.5) * s * 0.02);
    }
  }

  private groundClamp(pos: THREE.Vector3, clearance: number) {
    const h = this.heightAt(pos.x, pos.z) + clearance;
    if (pos.y < h) pos.y = h;
  }

  private updateFree(dt: number) {
    const f = this.free;
    const spd = this.keys['shift'] ? 60 : this.keys['control'] ? 8 : 20;
    const fwd = this.tmp.set(
      Math.sin(f.yaw) * Math.cos(f.pitch),
      Math.sin(f.pitch),
      Math.cos(f.yaw) * Math.cos(f.pitch),
    );
    // Screen-right, not world +X. forward is (sin yaw, *, cos yaw), so at yaw 0
    // the camera looks down +Z — and with Y up in a right-handed frame, +X is
    // then on the viewer's LEFT. three's lookAt() agrees: camera local X comes
    // out as (-1,0,0) there. The old vector was the left vector, so every
    // strafe key drove the opposite way.
    const right = new THREE.Vector3(-Math.cos(f.yaw), 0, Math.sin(f.yaw));
    const acc = new THREE.Vector3();
    if (this.fwdKey()) acc.add(fwd);
    if (this.backKey()) acc.sub(fwd);
    if (this.rightKey()) acc.add(right);
    if (this.leftKey()) acc.sub(right);
    if (this.keys['e'] || this.keys[' ']) acc.y += 1;
    // 'q' is left-strafe on AZERTY, so descend moved to 'c' (and shift+space)
    if (this.keys['c']) acc.y -= 1;
    if (acc.lengthSq() > 0) acc.normalize().multiplyScalar(spd * 4.5);
    f.vel.addScaledVector(acc, dt);
    f.vel.multiplyScalar(Math.exp(-dt * 5.5));
    f.pos.addScaledVector(f.vel, dt);
    const half = this.worldSize * 0.5 + 40;
    f.pos.x = clamp(f.pos.x, -half, half);
    f.pos.z = clamp(f.pos.z, -half, half);
    this.groundClamp(f.pos, 1.2);
    this.camPos.copy(f.pos);
    this.camLook.copy(f.pos).add(fwd);
  }

  private updateFF(dt: number, time: number) {
    const f = this.ff;
    const spd = this.keys['shift'] ? 9 : 4.4;
    const fwd = this.tmp.set(Math.sin(f.yaw), 0, Math.cos(f.yaw));
    // Screen-right, not world +X. forward is (sin yaw, *, cos yaw), so at yaw 0
    // the camera looks down +Z — and with Y up in a right-handed frame, +X is
    // then on the viewer's LEFT. three's lookAt() agrees: camera local X comes
    // out as (-1,0,0) there. The old vector was the left vector, so every
    // strafe key drove the opposite way.
    const right = new THREE.Vector3(-Math.cos(f.yaw), 0, Math.sin(f.yaw));
    const acc = new THREE.Vector3();
    if (this.fwdKey()) acc.add(fwd);
    if (this.backKey()) acc.sub(fwd);
    if (this.rightKey()) acc.add(right);
    if (this.leftKey()) acc.sub(right);
    if (acc.lengthSq() > 0) acc.normalize().multiplyScalar(spd * 6);
    f.vel.addScaledVector(acc, dt);
    f.vel.multiplyScalar(Math.exp(-dt * 7));
    f.pos.addScaledVector(f.vel, dt);
    const half = this.worldSize * 0.5 - 4;
    f.pos.x = clamp(f.pos.x, -half, half);
    f.pos.z = clamp(f.pos.z, -half, half);
    const moving = f.vel.length();
    f.bob += dt * moving * 1.9;
    this.groundClamp(f.pos, 1.68);
    this.camPos.copy(f.pos);
    this.camPos.y += Math.sin(f.bob * 2.0) * 0.045 * Math.min(1, moving / 3);
    // Human-height observer looks toward the crown-fire/plume, not one metre straight into trunks.
    this.camLook.copy(f.pos).addScaledVector(fwd, 80);
    this.camLook.y += 4 + f.pitch * 80 + Math.sin(f.bob * 2.0) * 0.03;
  }

  private updateDrone(dt: number, time: number) {
    const d = this.drone;
    // slow stabilized orbit around fire interest, altitude bob
    const interest = this.pickInterest();
    // orbit angle biased upwind: smoke drifts downwind, so viewing from upwind keeps the plume
    // on-frame but the camera out of it.
    const w = this.windAtWorld(interest.x, interest.z);
    const wl = Math.hypot(w.x, w.z) || 1;
    const windAngle = Math.atan2(-w.z / wl, -w.x / wl); // pointing upwind
    const angle = windAngle + Math.sin(time * 0.021) * 0.55 + Math.sin(time * 0.007) * 0.2;
    const radius = 115 - 25 * Math.sin(time * 0.017);
    const target = this.tmp.set(
      interest.x + Math.cos(angle) * radius,
      0,
      interest.z + Math.sin(angle) * radius,
    );
    // altitude: above local terrain + above the plume's lower dense band, gentle bob
    target.y = Math.max(this.heightAt(target.x, target.z), this.heightAt(interest.x, interest.z)) + 78 + Math.sin(time * 0.05) * 6;
    d.pos.lerp(target, 1 - Math.exp(-dt * 0.9));
    d.look.lerp(interest, 1 - Math.exp(-dt * 1.4));
    this.camPos.copy(d.pos);
    this.camLook.copy(d.look);
  }

  private updateSat(dt: number) {
    const s = this.sat;
    const centroid = this.burningCentroid();
    if (centroid) {
      const k = 1 - Math.exp(-dt * 0.4);
      s.target.x = lerp(s.target.x, centroid.x * 0.55, k);
      s.target.y = lerp(s.target.y, centroid.y, k);
      s.target.z = lerp(s.target.z, centroid.z * 0.55, k);
    }
    this.camPos.set(s.target.x, 560, s.target.z + 70);
    this.camLook.copy(s.target).add(new THREE.Vector3(0, 10, 0));
  }

  private pickInterest(): THREE.Vector3 {
    // strongest fire light or event queue head or centroid
    const q = this.eventQueue();
    if (q.length > 0 && q[0].weight > 0.5) return q[0].pos;
    if (this.fireCount() > 0) {
      let best = -1, bx = 0, by = 0, bz = 0;
      for (let i = 0; i < this.fireCount(); i++) {
        const w = this.fireLights[i * 4 + 3];
        if (w > best) { best = w; bx = this.fireLights[i * 4]; by = this.fireLights[i * 4 + 1]; bz = this.fireLights[i * 4 + 2]; }
      }
      if (best > 0) return new THREE.Vector3(bx, by, bz);
    }
    const c = this.burningCentroid();
    if (c) return c;
    return this.cine.interest;
  }

  private updateCine(dt: number, time: number, intro: { active: boolean; t: number; strikeT: number; igniteT: number; pullEndT: number; strikePos: THREE.Vector3 | null }) {
    const c = this.cine;
    if (intro.active) {
      // ---- opening shot: quiet forest dolly, then lightning, then pull up
      const sp = intro.strikePos ?? new THREE.Vector3(0, 0, -60);
      if (intro.t < intro.strikeT) {
        // slow lateral dolly in the calm forest
        const t = intro.t / intro.strikeT;
        this.camPos.set(sp.x + 26 - t * 9, this.heightAt(sp.x + 20, sp.z + 24) + 2.1, sp.z + 24 - t * 4);
        this.camLook.set(sp.x + 2, this.heightAt(sp.x, sp.z) + 6.5, sp.z);
      } else if (intro.t < intro.igniteT) {
        // hold on the strike point
        this.camPos.set(sp.x + 20, this.heightAt(sp.x + 20, sp.z + 20) + 2.4, sp.z + 20);
        this.camLook.set(sp.x, this.heightAt(sp.x, sp.z) + 7, sp.z);
      } else {
        // slow pull up + back revealing the fire
        const t = saturate((intro.t - intro.igniteT) / (intro.pullEndT - intro.igniteT));
        const e = t * t * (3 - 2 * t);
        const hx = sp.x + 20, hz = sp.z + 20;
        this.camPos.set(
          lerp(hx, sp.x + 55, e),
          lerp(this.heightAt(hx, hz) + 2.4, 46, e),
          lerp(hz, sp.z + 78, e),
        );
        this.camLook.set(sp.x, lerp(this.heightAt(sp.x, sp.z) + 7, 14, e), sp.z);
      }
      return;
    }
    // ---- auto-director
    c.shotTimer -= dt;
    const q = this.eventQueue();
    // pick a new event focus when timer expires or a big event arrives
    let bigEvent: CineEvent | null = null;
    for (const e of q) { if (e.weight >= 1.0 && e.t < 3) { bigEvent = e; break; } }
    if (c.shotTimer <= 0 || (bigEvent && !c.event)) {
      c.shotTimer = c.shotLen * (0.7 + Math.random() * 0.6);
      c.orbitDir = Math.random() < 0.5 ? -1 : 1;
      c.orbitRadius = 30 + Math.random() * 45;
      c.orbitHeight = 7 + Math.random() * 26;
      c.seed = Math.random() * 100;
      if (bigEvent) { c.event = { pos: bigEvent.pos.clone(), kind: bigEvent.kind, t: 0, dur: 5 }; }
    }
    const interest = this.pickInterest();
    c.interest.lerp(interest, 1 - Math.exp(-dt * 0.8));
    // event shots: push in close
    let radius = c.orbitRadius, height = c.orbitHeight;
    if (c.event) {
      c.event.t += dt;
      const et = c.event.t / c.event.dur;
      radius = lerp(c.orbitRadius, 16, Math.sin(saturate(et) * Math.PI));
      height = lerp(c.orbitHeight, c.event.kind === 'crownFire' ? 20 : 6, Math.sin(saturate(et) * Math.PI));
      if (c.event.t > c.event.dur) c.event = null;
    }
    const ang = time * 0.06 * c.orbitDir + c.seed;
    const px = c.interest.x + Math.cos(ang) * radius;
    const pz = c.interest.z + Math.sin(ang) * radius;
    this.camPos.set(px, this.heightAt(px, pz) + height, pz);
    this.groundClamp(this.camPos, 2.2);
    this.camLook.copy(c.interest);
    this.camLook.y += 3;
  }
}
