// ---------------------------------------------------------------------------
// Procedural wildfire ambience — 100% synthesized Web Audio, no samples.
//
// Layers:
//  1. ROAR   — looped brown-noise buffer through a 110-380 Hz lowpass whose
//              cutoff & gain track fire intensity; slow LFO wobble for billow.
//  2. RUMBLE — sub noise LP'd at 45 Hz, rises with crown-fire fraction.
//  3. CRACKLE— Poisson bursts of 2-9 ms bandpassed (1.5-4 kHz) noise impulses,
//              rate scales with intensity, attenuated by listener distance.
//  4. WIND   — bandpass 300-900 Hz noise with gusty slow AM, from setWind().
//  5. EVENTS — triggerCollapse(pan): descending 200→60 Hz filtered thump +
//              crackle cascade; triggerEmberPop(): 4-10 kHz tick, quiet.
// Master goes through a DynamicsCompressor limiter.
// ---------------------------------------------------------------------------

export class FireAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private brownBuf: AudioBuffer | null = null;
  // layers
  private roarGain: GainNode | null = null;
  private roarFilter: BiquadFilterNode | null = null;
  private rumbleGain: GainNode | null = null;
  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private crackleGain: GainNode | null = null;
  // params
  private fire = 0;
  private crown = 0;
  private ember = 0;
  private dist = 40;
  private wind = 0.2;
  private muted = false;
  private started = false;
  private crackleTimer = 0;
  private popTimer = 0;

  get isRunning() { return this.started && !!this.ctx; }

  constructor(ctx?: AudioContext) {
    if (ctx) this.attach(ctx);
  }

  private attach(ctx: AudioContext) {
    this.ctx = ctx;
    const sr = ctx.sampleRate;
    // white noise buffer (2 s)
    const nb = ctx.createBuffer(1, sr * 2, sr);
    const nd = nb.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    this.noiseBuf = nb;
    // brown noise buffer (4 s)
    const bb = ctx.createBuffer(1, sr * 4, sr);
    const bd = bb.getChannelData(0);
    let last = 0;
    for (let i = 0; i < bd.length; i++) {
      const w = Math.random() * 2 - 1;
      last = (last + 0.02 * w) / 1.02;
      bd[i] = last * 3.5;
    }
    this.brownBuf = bb;
  }

  async start() {
    if (this.started) return;
    const AC = (window.AudioContext || (window as any).webkitAudioContext) as typeof AudioContext;
    if (!AC) return;
    const ctx = this.ctx ?? new AC();
    if (!this.ctx) this.attach(ctx);
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch { /* needs gesture */ }
    }
    const c = this.ctx!;

    // master chain
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -18;
    comp.knee.value = 22;
    comp.ratio.value = 8;
    comp.attack.value = 0.004;
    comp.release.value = 0.28;
    const master = c.createGain();
    master.gain.value = 0.9;
    comp.connect(master).connect(c.destination);
    this.master = master;

    // ---- roar
    const roarSrc = c.createBufferSource();
    roarSrc.buffer = this.brownBuf;
    roarSrc.loop = true;
    const roarF = c.createBiquadFilter();
    roarF.type = 'lowpass';
    roarF.frequency.value = 220;
    roarF.Q.value = 0.6;
    const roarG = c.createGain();
    roarG.gain.value = 0;
    // LFO wobble on roar gain
    const lfo = c.createOscillator();
    lfo.frequency.value = 0.13;
    const lfoG = c.createGain();
    lfoG.gain.value = 0.05;
    lfo.connect(lfoG).connect(roarG.gain);
    lfo.start();
    roarSrc.connect(roarF).connect(roarG).connect(comp);
    roarSrc.start();
    this.roarGain = roarG;
    this.roarFilter = roarF;

    // ---- rumble (sub)
    const rumSrc = c.createBufferSource();
    rumSrc.buffer = this.brownBuf;
    rumSrc.loop = true;
    rumSrc.playbackRate.value = 0.5;
    const rumF = c.createBiquadFilter();
    rumF.type = 'lowpass';
    rumF.frequency.value = 45;
    const rumG = c.createGain();
    rumG.gain.value = 0;
    rumSrc.connect(rumF).connect(rumG).connect(comp);
    rumSrc.start();
    this.rumbleGain = rumG;

    // ---- wind
    const windSrc = c.createBufferSource();
    windSrc.buffer = this.noiseBuf;
    windSrc.loop = true;
    const windF = c.createBiquadFilter();
    windF.type = 'bandpass';
    windF.frequency.value = 520;
    windF.Q.value = 0.55;
    const windG = c.createGain();
    windG.gain.value = 0;
    // gust AM
    const wlfo = c.createOscillator();
    wlfo.frequency.value = 0.09;
    const wlfoG = c.createGain();
    wlfoG.gain.value = 0.05;
    wlfo.connect(wlfoG).connect(windG.gain);
    wlfo.start();
    windSrc.connect(windF).connect(windG).connect(comp);
    windSrc.start();
    this.windGain = windG;
    this.windFilter = windF;

    // ---- crackle bus
    const crG = c.createGain();
    crG.gain.value = 1;
    crG.connect(comp);
    this.crackleGain = crG;

    this.started = true;
  }

  stop() {
    this.ctx?.close?.();
    this.ctx = null;
    this.started = false;
    this.master = null;
  }

  setMuted(b: boolean) {
    this.muted = b;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(b ? 0 : 0.9, this.ctx.currentTime, 0.1);
    }
  }

  setIntensity(fire: number, crown: number, ember: number) {
    this.fire = Math.max(0, Math.min(1, fire));
    this.crown = Math.max(0, Math.min(1, crown));
    this.ember = Math.max(0, Math.min(1, ember));
  }

  setWind(level01: number) { this.wind = Math.max(0, Math.min(1, level01)); }

  setListenerDistance(d: number) { this.dist = Math.max(2, d); }

  /** call per frame with dt — schedules crackle/pops + smooths layer gains */
  tick(dt: number) {
    if (!this.started || !this.ctx || this.muted) return;
    const t = this.ctx.currentTime;
    const distAtten = 1 / (1 + this.dist / 40);
    // roar
    if (this.roarGain) {
      const g = this.fire * 0.55 * distAtten + this.crown * 0.12;
      this.roarGain.gain.setTargetAtTime(g, t, 0.4);
      this.roarFilter!.frequency.setTargetAtTime(160 + this.fire * 260 + this.crown * 120, t, 0.6);
    }
    // rumble
    if (this.rumbleGain) {
      this.rumbleGain.gain.setTargetAtTime(this.crown * 0.5 * distAtten + this.fire * 0.06, t, 0.8);
    }
    // wind
    if (this.windGain) {
      this.windGain.gain.setTargetAtTime(0.02 + this.wind * 0.16, t, 0.7);
      this.windFilter!.frequency.setTargetAtTime(380 + this.wind * 420, t, 0.8);
    }
    // crackle Poisson scheduling
    const rate = this.fire * 26 * distAtten * distAtten + this.ember * 6 * distAtten;
    this.crackleTimer -= dt;
    if (this.crackleTimer <= 0 && rate > 0.01) {
      this.crackleTimer = -Math.log(1 - Math.random()) / rate;
      this.burstCrackle();
    }
    // ember pops
    this.popTimer -= dt;
    if (this.popTimer <= 0 && this.ember > 0.03) {
      this.popTimer = 0.2 + Math.random() * 1.4 / this.ember;
      this.triggerEmberPop();
    }
  }

  private burstCrackle() {
    const c = this.ctx;
    if (!c || !this.crackleGain || !this.noiseBuf) return;
    const t = c.currentTime;
    const src = c.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = false;
    const off = Math.random() * 1.5;
    const dur = 0.002 + Math.random() * 0.007;
    const bp = c.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1500 + Math.random() * 2600;
    bp.Q.value = 1 + Math.random() * 3;
    const g = c.createGain();
    const peak = 0.05 + Math.random() * 0.22;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.01);
    const pan = c.createStereoPanner ? c.createStereoPanner() : null;
    src.connect(bp).connect(g);
    if (pan) {
      pan.pan.value = Math.random() * 1.6 - 0.8;
      g.connect(pan).connect(this.crackleGain);
    } else {
      g.connect(this.crackleGain);
    }
    src.start(t, off, dur + 0.05);
    src.stop(t + dur + 0.06);
    src.onended = () => { try { src.disconnect(); bp.disconnect(); g.disconnect(); pan?.disconnect(); } catch { /* ok */ } };
  }

  triggerEmberPop() {
    const c = this.ctx;
    if (!c || !this.crackleGain || !this.noiseBuf) return;
    const t = c.currentTime;
    const osc = c.createOscillator();
    osc.type = 'square';
    osc.frequency.value = 3800 + Math.random() * 5200;
    const g = c.createGain();
    g.gain.setValueAtTime(0.035 + Math.random() * 0.03, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
    const pan = c.createStereoPanner ? c.createStereoPanner() : null;
    if (pan) { pan.pan.value = Math.random() * 1.8 - 0.9; osc.connect(g).connect(pan).connect(this.crackleGain); }
    else osc.connect(g).connect(this.crackleGain);
    osc.start(t);
    osc.stop(t + 0.035);
    osc.onended = () => { try { osc.disconnect(); g.disconnect(); pan?.disconnect(); } catch { /* ok */ } };
  }

  triggerCollapse(pan = 0) {
    const c = this.ctx;
    if (!c || !this.crackleGain || !this.noiseBuf) return;
    const t = c.currentTime;
    // thump: descending filtered noise
    const src = c.createBufferSource();
    src.buffer = this.noiseBuf;
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(220, t);
    lp.frequency.exponentialRampToValueAtTime(55, t + 0.7);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.32, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
    const pn = c.createStereoPanner ? c.createStereoPanner() : null;
    src.connect(lp).connect(g);
    if (pn) { pn.pan.value = pan; g.connect(pn).connect(this.crackleGain); }
    else g.connect(this.crackleGain);
    src.start(t, Math.random(), 1.0);
    src.stop(t + 1.0);
    // crackle cascade
    const n = 4 + ((Math.random() * 5) | 0);
    for (let i = 0; i < n; i++) {
      setTimeout(() => this.burstCrackle(), 120 + i * (60 + Math.random() * 160));
    }
    src.onended = () => { try { src.disconnect(); lp.disconnect(); g.disconnect(); pn?.disconnect(); } catch { /* ok */ } };
  }
}
