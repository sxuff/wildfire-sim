// Node-side simulation harness: run FireSim headless at full speed to verify
// fire propagation, wind asymmetry, moisture effect, spot fires, crown fires.
// Run: npx tsx scripts/simtest.ts   (or ts-node)

import { Config, DEFAULTS, TEST } from '../src/config';
import { Terrain } from '../src/sim/terrain';
import { FireSim } from '../src/sim/fireSim';

function run(name: string, cfg: Config, windDir: number, windSpeed: number, moist: number, seconds: number) {
  const t0 = Date.now();
  const terrain = new Terrain(cfg);
  const sim = new FireSim(cfg, terrain, 99);
  sim.windDir = windDir;
  sim.windSpeed = windSpeed;
  sim.moistureMul = moist;
  sim.recomputeThresholds();
  sim.ignite('lightning');
  sim.fastForward(seconds);
  const n = sim.n;
  let sx = 0, sz = 0, cnt = 0, burning = 0, treesBurn = 0, crowns = 0;
  for (let i = 0; i < sim.S; i++) {
    if (sim.state[i] !== 0) { sx += i % n; sz += (i / n) | 0; cnt++; }
    if (sim.state[i] === 2) burning++;
  }
  if (sim.trees) {
    for (let i = 0; i < sim.treeCount; i++) {
      if (sim.trees.state[i] >= 3) treesBurn++;
      if (sim.trees.state[i] === 4) crowns++;
    }
  }
  const cx = cnt ? (sx / cnt / n - 0.5).toFixed(3) : '-';
  const cz = cnt ? (sz / cnt / n - 0.5).toFixed(3) : '-';
  console.log(`${name}: burned=${cnt} (${(100 * cnt / sim.S).toFixed(1)}%) burning=${burning} centroid=(${cx},${cz}) treesInvolved=${treesBurn}/${sim.treeCount} crowns=${crowns} embers=${sim.embers.length} spots=${sim.spotFires} collapses=${sim.collapses} [${Date.now() - t0}ms]`);
  return sim;
}

console.log('--- wind asymmetry (should drift downwind, dir=0 → +x) ---');
run('dry wind→+x', TEST, 0, 9, 0.7, 60);
run('dry wind→-x', TEST, Math.PI, 9, 0.7, 60);

console.log('--- moisture ---');
run('dry   m=0.45', TEST, 0, 9, 0.45, 60);
run('wet   m=1.35', TEST, 0, 9, 1.35, 60);

console.log('--- extreme ---');
run('extreme', TEST, Math.PI / 4, 18, 0.35, 120);
