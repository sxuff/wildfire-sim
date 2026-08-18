# WILDFIRE — procedural real-time wildfire simulation

## Scope
A single-page WebGL2 (Three.js) application: procedurally generated forested landscape
(~512 m × 512 m, 2 m simulation grid = 256² cells), an emergent physical fire-spread
simulation (heat accumulation → ignition → fuel consumption → charring), GPU particle
fire/smoke/ember rendering, five camera systems, procedural audio, day/dusk/night.

## Test mode (`?testmode=1`)
- Fixed seed 1337 (mulberry32), reduced counts: grid 128², trees 2600, grass 4200,
  flame pool 9000, smoke pool 2200, embers 700 (see `TEST` in src/config.ts)
- Intro compressed: lightning at t=1.0 s, ignition at t=2.0 s, camera pull finishes by t=6 s.
  The intro timeline runs on unclamped wall-clock time, so it completes on schedule even
  when frames are slow (software GL in CI renders at 1–2 fps).
- First ember landing always ignites a spot fire (forces the spot-fire code path)
- No audio autoplay
- `window.__app` DOM/JS bridge mirrors state; errors captured into `__app.errors`
- Presentation-layer jitter (smoke, ash, lightning) runs off a seeded RNG, not `Math.random()`
- `?trees=N` overrides the tree count; `?quality=low|medium|high|ultra` and `?seed=N`
  apply outside test mode

## Bridge contract (see src/main.ts)
```
window.__app = {
  ready, scene: 'intro'|'sim', errors: string[], world,
  state: { cameraMode, timeOfDay, windDir, windSpeed, moistureMul, paused, simSpeed, viewMode, extreme },
  sim: { burnedPct, burning, spots, trees, treesBurning, embers, smoke, flames, collapses, fps },
  api: { ignite(mode), setWind(dirRad,speed), setTimeOfDay(t), setPaused(b), setSpeed(x),
         setViewMode(v), restart(opts?), setExtreme(b), fastForward(seconds),
         setCamera(m), setClean(on), forestCentroid(), terrainAt(x,z), cameraPos(),
         freeRig(), burningCentroid() },
  selfTest(): { ok, details[] }   // pure-logic checks: fire spread uphill/downwind, moisture effect
}
```
`fastForward(seconds)` advances the simulation *and* the presentation layer (smoke, flames,
fire lights), so a skipped-ahead fire has the plume and flame front it would have built.

## Acceptance criteria
1. `npm run build` passes (tsc + vite).
2. Playwright smoke test: intro → ignition → `burningCells > 0` within 60 s sim time; spot-fire
   path exercised; screenshots captured; zero captured errors.
3. Visual QA (headless + real-GPU screenshots): fire visibly spreads, smoke plumes rise and
   drift with wind, burned terrain trails the front, night mode dominated by firelight.

## Controls
Mouse drag looks. Movement supports QWERTY, AZERTY and arrows simultaneously:
forward `W`/`Z`/`↑`, left `A`/`Q`/`←`, back `S`/`↓`, right `D`/`→`, up `E`/`Space`, down `C`,
`Shift` sprint / `Ctrl` slow.

`1`-`5` camera modes, `Space` pause, `[` `]` sim speed, `G` ignition source, `T` time of day,
`V` analysis view, `M` audio, `H` hide panel, `R` restart, `X` extreme conditions.

## Dev harnesses
- `scripts/selftest.ts`, `simtest.ts` — headless CPU sim runs (no browser).
  Bundle and run with esbuild: `npx esbuild scripts/selftest.ts --bundle --platform=node
  --format=esm --outfile=out.mjs && node out.mjs`
- `scripts/burnshot.mjs <url> <label> <outdir>` — headless capture of a mid-burn fire from
  five camera/time-of-day combinations; prints tree-state counts and ms/frame.
- `scripts/treestats.ts` — tree geometry sanity check (extent, triangle count, crown radius).
