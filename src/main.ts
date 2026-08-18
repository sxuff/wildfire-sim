import { World } from './render/world';
import { DEFAULTS, TEST, QUALITY_PRESETS, Config } from './config';
import { buildUI } from './ui/panel';

// ---------------------------------------------------------------------------
// Entry: boots the World, wires the UI, exposes the test bridge.

const params = new URLSearchParams(location.search);
const isTestMode = params.get('testmode') === '1';
const isShowcase = params.get('showcase') === '1';
const quality = params.get('quality') || 'high';

// Fixed seed for the showcase clip so composition tuning survives reloads;
// override with ?seed= as usual.
const SHOWCASE_SEED = 1337;

function resolveConfig(): Config {
  if (isTestMode) {
    const cfg = { ...TEST };
    const trees = params.get('trees');
    if (trees) cfg.treeCount = parseInt(trees, 10);
    return cfg;
  }
  const preset = QUALITY_PRESETS[quality] ?? QUALITY_PRESETS.high;
  const cfg = { ...DEFAULTS, ...preset };
  cfg.seed = params.get('seed') ? parseInt(params.get('seed')!, 10)
    : isShowcase ? SHOWCASE_SEED
    : (Math.random() * 1e9) | 0;
  return cfg;
}

interface AppBridge {
  ready: boolean;
  scene: string;
  errors: string[];
  state: Record<string, unknown>;
  sim: Record<string, unknown>;
  api: Record<string, (...args: any[]) => any>;
  selfTest(): { ok: boolean; details: string[] };
}

const app: AppBridge = {
  ready: false,
  scene: 'intro',
  errors: [],
  state: {},
  sim: {},
  api: {},
  selfTest() { return world ? world.sim.selfTest() : { ok: false, details: ['world not built'] }; },
};

// capture all error channels
window.addEventListener('error', (e) => { app.errors.push(String(e.message)); });
window.addEventListener('unhandledrejection', (e) => { app.errors.push(String(e.reason)); });
const origErr = console.error.bind(console);
console.error = (...args: any[]) => { app.errors.push(args.map(String).join(' ')); origErr(...args); };
(window as any).__app = app;

// WebGL2 check
const canvas = document.getElementById('gl') as HTMLCanvasElement;
let world: World | null = null;
try {
  const gl = canvas.getContext('webgl2');
  if (!gl) throw new Error('WebGL2 unavailable');
} catch {
  const fatal = document.getElementById('fatal')!;
  fatal.hidden = false;
  app.errors.push('WebGL2 unavailable');
}

if (app.errors.length === 0) {
  const cfg = resolveConfig();
  world = new World(canvas, cfg, isTestMode);
  (app as any).world = world;
  app.scene = 'intro';
  try {
    world.build();
    app.ready = true;
  } catch (e: any) {
    app.errors.push('build: ' + String(e?.message ?? e) + (e?.stack ? ' | ' + String(e.stack).split('\n')[1] : ''));
  }
}

if (world) {
  const ui = buildUI({
    onIgnite: (mode) => world!.ignite(mode),
    onWindDir: (rad) => { world!.sim.windDir = rad; },
    onWindSpeed: (v) => { world!.sim.windSpeed = v; },
    onMoisture: (v) => { world!.sim.moistureMul = v; world!.sim.recomputeThresholds(); },
    onDensity: (v) => { /* applied on restart */ world!._pendingDensity = v; },
    onTod: (name) => world!.applyTod(name),
    onPause: (b) => { world!.sim.paused = b; },
    onSpeed: (v) => { world!.sim.speed = v; },
    onRestart: () => world!.restart(world!._pendingDensity ?? 1),
    onCamera: (mode) => world!.rig.setMode(mode as any),
    onView: (v) => world!.setViewMode(v),
    onExtreme: (b) => world!.setExtreme(b),
    onAudio: (on) => {
      // start() early-returns once the graph exists, so unmuting has to be
      // explicit — otherwise toggling the box off then on stays silent.
      if (on) { world!.audio.setMuted(false); world!.audio.start(); }
      else world!.audio.setMuted(true);
    },
  });

  world.onStats = (s) => {
    ui.setStats(
      `${s.tod} · ${s.cam} cam · ${s.fps} fps<br>` +
      `burning cells <b>${s.burning}</b> · burned <b>${(s.burnedPct as number).toFixed(1)}%</b><br>` +
      `trees on fire <b>${s.treesBurning}</b> / ${s.trees} · embers <b>${s.embers}</b><br>` +
      `spot fires <b>${s.spots}</b> · collapses <b>${s.collapses}</b> · wind ${s.wind} m/s`
    );
    app.sim = s;
  };
  world.onIntroDone = () => {
    app.scene = 'sim';
    const t = document.getElementById('intro-title');
    t?.classList.add('gone');
    setTimeout(() => (t as HTMLElement).style.display = 'none', 2500);
  };

  // title card fade handled by CSS class on intro end; show initially after 1.5s
  const title = document.getElementById('intro-title')!;
  if (!isTestMode && !isShowcase) setTimeout(() => { title.hidden = false; }, 1200);

  // keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'h') {
      const p = document.querySelector('.panel') as HTMLElement | null;
      if (p) p.style.display = p.style.display === 'none' ? '' : 'none';
    } else if (k === ' ') {
      world!.sim.paused = !world!.sim.paused;
      ui.setPaused(world!.sim.paused);
    } else if (k === 't') {
      const order = ['afternoon', 'sunset', 'night'];
      const i = order.indexOf(world!.todName);
      world!.applyTod(order[(i + 1) % 3]);
    } else if (['1', '2', '3', '4', '5'].includes(k)) {
      const modes = ['cinematic', 'free', 'firefighter', 'drone', 'satellite'];
      world!.rig.setMode(modes[parseInt(k, 10) - 1] as any);
      ui.setCamera(modes[parseInt(k, 10) - 1]);
    } else if (k === 'x') {
      const chk = ui.extremeEl;
      chk.checked = !chk.checked;
      world!.setExtreme(chk.checked);
    } else if (k === 'm') {
      const chk = ui.audioEl;
      chk.checked = !chk.checked;
      if (chk.checked) { world!.audio.setMuted(false); world!.audio.start(); }
      else world!.audio.setMuted(true);
    } else if (k === 'r') {
      world!.restart(world!._pendingDensity ?? 1);
    } else if (k === '[' || k === ']') {
      // sim speed step (the bracket keys sit under ^ and $ on AZERTY, so accept
      // those too rather than making French keyboards chord for it)
      const cur = world!.sim.speed;
      const next = k === ']' ? Math.min(6, cur * 1.5) : Math.max(0.25, cur / 1.5);
      world!.sim.speed = next;
      ui.setSpeed(next);
    } else if (k === 'v') {
      viewMode = (viewMode + 1) % 7;
      world!.setViewMode(viewMode);
      ui.setView(viewMode);
    } else if (k === 'g') {
      // cycle ignition sources
      const modes = ['lightning', 'random', 'campfire', 'line', 'extreme'];
      igniteIdx = (igniteIdx + 1) % modes.length;
      world!.ignite(modes[igniteIdx]);
    } else if (k === 'p') {
      // showcase clip: scripted sunset orbit + analysis-overlay reveal
      if (world!.showcaseActive()) app.api.stopShowcase();
      else app.api.startShowcase();
    }
  });
  let viewMode = 0;
  let igniteIdx = -1;

  window.addEventListener('resize', () => world!.resize());

  // audio autoplay: start on first gesture
  const startAudio = () => {
    if (!isTestMode) world!.audio.start();
    window.removeEventListener('pointerdown', startAudio);
    window.removeEventListener('keydown', startAudio);
  };
  window.addEventListener('pointerdown', startAudio);
  window.addEventListener('keydown', startAudio);

  // expose api
  app.api = {
    ignite: (mode: string) => world!.ignite(mode),
    setWind: (dirRad: number, speed: number) => { world!.sim.windDir = dirRad; world!.sim.windSpeed = speed; },
    setTimeOfDay: (t: string) => world!.applyTod(t),
    setPaused: (b: boolean) => { world!.sim.paused = b; },
    setSpeed: (x: number) => { world!.sim.speed = x; },
    setViewMode: (v: number) => world!.setViewMode(v),
    restart: (opts?: { density?: number; seed?: number }) => world!.restart(opts?.density ?? 1, opts?.seed),
    setExtreme: (b: boolean) => world!.setExtreme(b),
    fastForward: (seconds: number) => world!.fastForward(seconds),
    setCamera: (m: string) => world!.rig.setMode(m as any),
    setClean: (on: boolean) => ui.setClean(on),
    forestCentroid: () => world!.forestCentroid(),
    terrainAt: (x: number, z: number) => world!.heightAtWorld(x, z),
    cameraPos: () => ({ x: world!.camera.position.x, y: world!.camera.position.y, z: world!.camera.position.z }),
    freeRig: () => world!.rig.free,
    cutFree: (x: number, y: number, z: number, yaw: number, pitch: number) =>
      world!.rig.cutFree(world!.rig.free.pos.set(x, y, z), yaw, pitch),
    tacticalStats: () => world!.tacticalStats(),
    burningCentroid: () => {
      const c = world!.rigCentroid();
      return c ? { x: c.x, y: c.y, z: c.z } : null;
    },
    // ---- showcase clip (scripted sunset orbit + analysis reveal) ----
    startShowcase: (opts?: { fastForward?: number }) => {
      title.hidden = true;
      (title as HTMLElement).style.display = 'none';
      ui.setClean(true);
      world!.startShowcase(opts);
    },
    stopShowcase: () => {
      ui.setClean(false);
      world!.stopShowcase();
    },
    showcaseInfo: () => world!.showcaseInfo(),
    showcaseSeek: (t: number) => world!.showcaseSeek(t),
    // ---- deterministic capture hooks ----
    stepFrame: (dt: number) => world!.stepFrame(dt),
    setManualStepping: (on: boolean) => world!.setManualStepping(on),
  };
  app.state = new Proxy({}, {
    get: (_t, prop: string) => {
      if (prop === 'cameraMode') return world!.rig.mode;
      if (prop === 'timeOfDay') return world!.todName;
      if (prop === 'windDir') return world!.sim.windDir;
      if (prop === 'windSpeed') return world!.sim.windSpeed;
      if (prop === 'moistureMul') return world!.sim.moistureMul;
      if (prop === 'paused') return world!.sim.paused;
      if (prop === 'simSpeed') return world!.sim.speed;
      if (prop === 'viewMode') return world!.U.uViewMode.value;
      if (prop === 'extreme') return world!.sim.extreme;
      return undefined;
    },
  });

  // ?showcase=1 — run the scripted showcase clip from load (fixed seed, no UI)
  if (isShowcase && app.ready) app.api.startShowcase();
}

// World density-restart support
(World.prototype as any)._pendingDensity = 1;
