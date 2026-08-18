// Showcase-clip capture: renders the scripted showcase timeline (sunset drone
// orbit -> intensity-analysis reveal -> return to orbit, loopable) to an MP4.
//
// Headless SwiftShader renders at ~1 fps, so real-time rAF capture would be a
// slideshow. Instead the page's rAF loop is frozen (setManualStepping) and the
// world is advanced frame by frame with an exact dt = 1/fps through the
// stepFrame() hook; every subsystem (sim, particles, camera, timeline) shares
// that dt, so the captured sequence is identical to a real-time run at any
// machine speed. Each frame is read straight off the WebGL canvas with
// toDataURL *in the same JS task* as the render — no compositor race, no
// preserveDrawingBuffer needed — then the PNG sequence is encoded with ffmpeg.
//
// usage: node scripts/showcase-capture.mjs
//          [--url http://localhost:5185] [--out out/showcase] [--fps 30]
//          [--w 1280] [--h 720] [--quality high] [--seed 1337]
//          [--frames N] [--gif]
// fps must be >= 20: the app clamps frame dt at 50 ms.
import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
};
const has = (name) => process.argv.includes('--' + name);

const url = arg('url', 'http://localhost:5185').replace(/\/$/, '');
const out = arg('out', 'out/showcase');
const fps = +arg('fps', 30);
const W = +arg('w', 1280);
const H = +arg('h', 720);
const quality = arg('quality', 'high');
const seed = +arg('seed', 1337);
const dt = 1 / fps;
if (dt > 0.05) {
  console.error('fps must be >= 20: the app clamps frame dt to 50 ms, slower stepping desyncs the timeline');
  process.exit(1);
}

const framesDir = path.join(out, 'frames');
fs.rmSync(framesDir, { recursive: true, force: true });
fs.mkdirSync(framesDir, { recursive: true });

const t0 = Date.now();
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(`${url}/?quality=${quality}&seed=${seed}`);
await page.waitForFunction(() => window.__app?.ready === true, null, { timeout: 180000 });
// Freeze the rAF loop BEFORE starting the showcase so no wall-clock time leaks
// into the sim; from here on the world only advances inside stepFrame().
await page.evaluate(() => window.__app.api.setManualStepping(true));
console.log('setting up showcase (ignite + fast-forward)...');
await page.evaluate(() => window.__app.api.startShowcase());
const info = await page.evaluate(() => window.__app.api.showcaseInfo());
// query the sim directly: window.__app.sim only refreshes on rendered frames
const stats = await page.evaluate(() => {
  const w = window.__app.world;
  return {
    burning: w.sim.burningCells,
    burnedPct: +(w.sim.burnedCells / (w.cfg.gridN * w.cfg.gridN) * 100).toFixed(1),
    treesBurning: w.sim.treesBurning,
    wind: w.sim.windSpeed,
    tod: w.todName,
    cam: w.rig.mode,
  };
});
console.log('sim state at clip start:', JSON.stringify(stats));
// --seek <t>: jump the timeline clock (framing probe only — sim state stays at
// clip start, so use it to iterate on a phase without stepping the whole orbit)
const seek = arg('seek', null);
if (seek !== null) {
  await page.evaluate((t) => window.__app.api.showcaseSeek(t), +seek);
  console.log(`seeked timeline to t=${seek}s`);
}
const total = +arg('frames', Math.round((info.total - (seek !== null ? +seek : 0)) * fps));
console.log(`timeline ${info.total}s -> ${total} frames @ ${fps} fps (${W}x${H}, quality=${quality}, seed=${seed})`);

const tStep = Date.now();
for (let i = 1; i <= total; i++) {
  const dataUrl = await page.evaluate((d) => {
    window.__app.api.stepFrame(d);
    // same-task readback: the drawing buffer is still valid right after render
    return document.getElementById('gl').toDataURL('image/png');
  }, dt);
  fs.writeFileSync(
    path.join(framesDir, `f_${String(i).padStart(4, '0')}.png`),
    Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'),
  );
  if (i % 30 === 0 || i === total) {
    const el = (Date.now() - tStep) / 1000;
    console.log(`frame ${i}/${total}  ${(el / i).toFixed(2)} s/frame  eta ${(((total - i) * el) / i / 60).toFixed(1)} min`);
  }
}
const stepSecs = (Date.now() - tStep) / 1000;
const appErrors = await page.evaluate(() => window.__app.errors.slice(0, 6));
console.log('page errors:', JSON.stringify([...appErrors, ...errors.slice(0, 4)]));
await browser.close();

const mp4 = path.join(out, 'showcase.mp4');
const tEnc = Date.now();
const ff = spawnSync('ffmpeg', [
  '-y', '-framerate', String(fps), '-i', path.join(framesDir, 'f_%04d.png'),
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p',
  '-movflags', '+faststart', mp4,
], { stdio: 'inherit' });
if (ff.status !== 0) { console.error('ffmpeg failed'); process.exit(1); }
if (has('gif')) {
  const gif = path.join(out, 'showcase.gif');
  spawnSync('ffmpeg', [
    '-y', '-i', mp4,
    '-vf', 'fps=15,scale=640:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse',
    gif,
  ], { stdio: 'inherit' });
  console.log('gif ->', gif);
}
const encSecs = (Date.now() - tEnc) / 1000;
console.log(`done: ${mp4}`);
console.log(`stepping ${(stepSecs / 60).toFixed(1)} min (${(stepSecs / total).toFixed(2)} s/frame), encode ${encSecs.toFixed(0)} s, total ${((Date.now() - t0) / 60000).toFixed(1)} min`);
