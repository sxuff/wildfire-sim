// DOM UI: minimal control panel. Dark, translucent, thin. Fades out when idle.

let panel: HTMLDivElement | null = null;
let panelVisible = true;
let idleTimer = 0;

export interface UIHooks {
  onIgnite: (mode: string) => void;
  onWindDir: (rad: number) => void;
  onWindSpeed: (v: number) => void;
  onMoisture: (v: number) => void;
  onDensity: (v: number) => void;
  onTod: (name: string) => void;
  onPause: (b: boolean) => void;
  onSpeed: (v: number) => void;
  onRestart: () => void;
  onCamera: (mode: string) => void;
  onView: (v: number) => void;
  onExtreme: (b: boolean) => void;
  onAudio: (b: boolean) => void;
}

export function buildUI(hooks: UIHooks) {
  const root = document.getElementById('ui-root')!;
  const css = document.createElement('style');
  css.textContent = `
    #ui-root { position: fixed; inset: 0; pointer-events: none; z-index: 10;
      font-family: 'Segoe UI', system-ui, sans-serif; color: #d8dee9; }
    .panel { position: absolute; right: 14px; top: 14px; width: 246px;
      background: rgba(10, 12, 16, 0.72); border: 1px solid rgba(255,255,255,0.09);
      border-radius: 10px; padding: 12px 14px; pointer-events: auto;
      backdrop-filter: blur(8px); transition: opacity .5s, transform .5s; }
    .panel.hidden { opacity: 0; transform: translateX(12px); pointer-events: none; }
    .panel h2 { margin: 0 0 8px; font-size: 10px; letter-spacing: .18em; font-weight: 600;
      color: #8b949e; text-transform: uppercase; }
    .row { display: flex; align-items: center; gap: 8px; margin: 7px 0; font-size: 12px; }
    .row label { flex: 0 0 74px; color: #a8b2bd; }
    .row input[type=range] { flex: 1; accent-color: #e8722a; height: 14px; }
    .row .val { flex: 0 0 34px; text-align: right; color: #7cd0ff; font-variant-numeric: tabular-nums; font-size: 11px; }
    .btnrow { display: flex; flex-wrap: wrap; gap: 5px; margin: 8px 0; }
    .btn { border: 1px solid rgba(255,255,255,.14); background: rgba(255,255,255,.05);
      color: #cfd6dd; border-radius: 6px; padding: 4px 8px; font-size: 11px; cursor: pointer; }
    .btn:hover { background: rgba(255,255,255,.12); }
    .btn.active { background: rgba(232,114,42,.85); border-color: rgba(232,114,42,.6); color: #fff; }
    .toggle { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #a8b2bd; margin: 7px 0; cursor: pointer; }
    .toggle input { accent-color: #e8722a; }
    #hint { position: absolute; left: 14px; bottom: 12px; font-size: 11px; color: rgba(216,222,233,.55);
      pointer-events: none; text-shadow: 0 1px 2px rgba(0,0,0,.8); }
    #stats { position: absolute; left: 14px; top: 12px; font-size: 11px; color: rgba(216,222,233,.75);
      pointer-events: none; text-shadow: 0 1px 2px rgba(0,0,0,.8); line-height: 1.55;
      font-variant-numeric: tabular-nums; }
    #intro-title { position: fixed; inset: 0; display: flex; flex-direction: column; justify-content: flex-end;
      padding: 6vh 7vw; pointer-events: none; z-index: 9;
      background: linear-gradient(to top, rgba(4,5,8,.68), transparent 55%); transition: opacity 2s; }
    #intro-title.gone { opacity: 0; }
    .it-kicker { font-size: 11px; letter-spacing: .34em; color: rgba(255,255,255,.6); margin-bottom: 8px; }
    .it-name { font-size: 58px; font-weight: 200; letter-spacing: .12em; color: rgba(255,255,255,.94);
      text-shadow: 0 2px 30px rgba(0,0,0,.5); }
    .it-sub { font-size: 13px; letter-spacing: .2em; color: rgba(255,255,255,.5); margin-top: 6px; }
    #tactical[hidden] { display: none !important; }
    #tactical { position: fixed; inset: 0; pointer-events: none; z-index: 8; }
  `;
  document.head.appendChild(css);

  panel = document.createElement('div');
  panel.className = 'panel';
  root.appendChild(panel);

  const section = (title: string) => {
    const h = document.createElement('h2'); h.textContent = title; panel!.appendChild(h);
  };
  const slider = (label: string, min: number, max: number, step: number, value: number, cb: (v: number, el: HTMLSpanElement) => void) => {
    const row = document.createElement('div'); row.className = 'row';
    const lab = document.createElement('label'); lab.textContent = label;
    const inp = document.createElement('input'); inp.type = 'range';
    inp.min = String(min); inp.max = String(max); inp.step = String(step); inp.value = String(value);
    const val = document.createElement('span'); val.className = 'val'; val.textContent = fmt(value);
    inp.addEventListener('input', () => { const v = parseFloat(inp.value); val.textContent = fmt(v); cb(v, val); });
    row.append(lab, inp, val); panel!.appendChild(row);
    return { inp, val };
  };
  const btnrow = () => { const d = document.createElement('div'); d.className = 'btnrow'; panel!.appendChild(d); return d; };
  const btn = (parent: HTMLElement, text: string, cb: (el: HTMLButtonElement) => void) => {
    const b = document.createElement('button'); b.className = 'btn'; b.textContent = text;
    b.addEventListener('click', () => cb(b)); parent.appendChild(b); return b;
  };
  function fmt(v: number) { return v.toFixed(v < 10 ? 1 : 0); }

  // ---- simulation
  section('Simulation');
  const simBtns = btnrow();
  let paused = false;
  const pauseBtn = btn(simBtns, '⏸ pause', (b) => {
    paused = !paused; hooks.onPause(paused);
    b.textContent = paused ? '▶ resume' : '⏸ pause';
    b.classList.toggle('active', paused);
  });
  void pauseBtn;
  btn(simBtns, '↺ restart', () => hooks.onRestart());
  const speedRow = slider('speed', 0.25, 6, 0.25, 1, (v) => hooks.onSpeed(v));

  // ---- ignition
  section('Ignition');
  const ignBtns = btnrow();
  const ignModes: [string, string][] = [
    ['lightning', '⚡ lightning'], ['random', '-random points'], ['campfire', '△ campfire'],
    ['line', '— line'], ['extreme', '☠ extreme'],
  ];
  for (const [mode, label] of ignModes) {
    btn(ignBtns, label, () => hooks.onIgnite(mode));
  }

  // ---- weather
  section('Weather');
  const windDir = slider('wind dir', 0, 360, 1, 34, (v) => hooks.onWindDir(v * Math.PI / 180));
  const windSpd = slider('wind', 0, 22, 0.5, 6, (v) => hooks.onWindSpeed(v));
  const moist = slider('moisture', 0.35, 1.6, 0.05, 1, (v) => hooks.onMoisture(v));
  const extremeToggle = document.createElement('label');
  extremeToggle.className = 'toggle';
  extremeToggle.innerHTML = `<input type="checkbox" id="extreme-chk"> extreme conditions`;
  panel.appendChild(extremeToggle);
  extremeToggle.querySelector('input')!.addEventListener('change', (e) => {
    hooks.onExtreme((e.target as HTMLInputElement).checked);
  });

  // ---- world
  section('World');
  const todBtns = btnrow();
  const tods: [string, string][] = [['afternoon', 'afternoon'], ['sunset', 'sunset'], ['night', 'night']];
  const todBtnEls = tods.map(([name, label]) => btn(todBtns, label, (b) => {
    todBtnEls.forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    hooks.onTod(name);
  }));
  todBtnEls[0].classList.add('active');
  const density = slider('density', 0.4, 1.6, 0.1, 1, (v) => hooks.onDensity(v));

  // ---- camera
  section('Camera');
  const camBtns = btnrow();
  const cams: [string, string][] = [
    ['cinematic', 'cinematic'], ['free', 'free'], ['firefighter', 'ground'],
    ['drone', 'drone'], ['satellite', 'tactical'],
  ];
  const camBtnEls = cams.map(([mode, label]) => btn(camBtns, label, (b) => {
    camBtnEls.forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    hooks.onCamera(mode);
  }));
  camBtnEls[0].classList.add('active');

  // ---- analysis overlays
  section('Analysis');
  const viewBtns = btnrow();
  const views: [number, string][] = [
    [0, 'off'], [1, 'temperature'], [2, 'moisture'], [3, 'fuel'],
    [4, 'wind'], [5, 'intensity'], [6, 'burn state'],
  ];
  const viewBtnEls = views.map(([v, label]) => btn(viewBtns, label, (b) => {
    viewBtnEls.forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    hooks.onView(v);
  }));
  viewBtnEls[0].classList.add('active');

  // audio toggle
  section('Sound');
  const audioRow = document.createElement('label');
  audioRow.className = 'toggle';
  audioRow.innerHTML = `<input type="checkbox" id="audio-chk" checked> procedural ambience`;
  panel.appendChild(audioRow);
  audioRow.querySelector('input')!.addEventListener('change', (e) => {
    hooks.onAudio((e.target as HTMLInputElement).checked);
  });

  // hint + stats
  const hint = document.createElement('div');
  hint.id = 'hint';
  hint.innerHTML = `drag look · WASD move · <b>H</b> hide panel · <b>1-5</b> cameras · <b>space</b> pause · <b>T</b> time`;
  root.appendChild(hint);
  const stats = document.createElement('div');
  stats.id = 'stats';
  root.appendChild(stats);

  // idle auto-hide
  const wake = () => {
    panelVisible = true;
    panel?.classList.remove('hidden');
    idleTimer = 0;
  };
  window.addEventListener('pointermove', wake);
  window.addEventListener('keydown', wake);
  setInterval(() => {
    idleTimer += 1;
    if (idleTimer > 6) {
      panelVisible = false;
      panel?.classList.add('hidden');
    }
  }, 1000);

  return {
    setStats(html: string) { stats.innerHTML = html; },
    /** hide ALL ui (panel, hint, stats) for pristine captures */
    setClean(on: boolean) {
      document.documentElement.classList.toggle('clean', on);
      if (on) { panel?.classList.add('hidden'); (hint as HTMLElement).style.display = 'none'; stats.style.display = 'none'; }
      else { panel?.classList.remove('hidden'); (hint as HTMLElement).style.display = ''; stats.style.display = ''; }
    },
    setCamera(mode: string) {
      const i = cams.findIndex(([m]) => m === mode);
      camBtnEls.forEach((x) => x.classList.remove('active'));
      if (i >= 0) camBtnEls[i].classList.add('active');
    },
    setWindDirDeg(deg: number) { windDir.inp.value = String(deg); },
    /** reflect a view mode chosen by keyboard (V) back onto the buttons */
    setView(v: number) {
      const i = views.findIndex(([val]) => val === v);
      viewBtnEls.forEach((x) => x.classList.remove('active'));
      if (i >= 0) viewBtnEls[i].classList.add('active');
    },
    setPaused(b: boolean) {
      paused = b;
      pauseBtn.textContent = b ? '▶ resume' : '⏸ pause';
      pauseBtn.classList.toggle('active', b);
    },
    setSpeed(v: number) { speedRow.inp.value = String(v); },
    extremeEl: extremeToggle.querySelector('input') as HTMLInputElement,
    audioEl: audioRow.querySelector('input') as HTMLInputElement,
  };
}
