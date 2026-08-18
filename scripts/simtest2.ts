// Node-side sim harness v2: with trees attached (crown fires), longer runs.

import { Config, TEST } from '../src/config';
import { Terrain } from '../src/sim/terrain';
import { FireSim } from '../src/sim/fireSim';
import { buildVegetation } from '../src/render/vegetation';

function mkSim(cfg: Config, windDir: number, windSpeed: number, moist: number, density = 1) {
  const terrain = new Terrain(cfg);
  const sim = new FireSim(cfg, terrain, 99);
  const veg = buildVegetation(cfg, terrain, density);
  sim.attachTrees(veg.treePos, veg.treeCount, veg.treeSpecies, veg.treeDead, veg.treeMoist);
  sim.windDir = windDir;
  sim.windSpeed = windSpeed;
  sim.moistureMul = moist;
  sim.recomputeThresholds();
  return { sim, veg };
}

function report(name: string, sim: FireSim, ms: number) {
  const n = sim.n;
  let sx = 0, sz = 0, cnt = 0, burning = 0, treesBurn = 0, crowns = 0, snag = 0, collapsed = 0;
  for (let i = 0; i < sim.S; i++) {
    if (sim.state[i] !== 0) { sx += i % n; sz += (i / n) | 0; cnt++; }
    if (sim.state[i] === 2) burning++;
  }
  if (sim.trees) {
    for (let i = 0; i < sim.treeCount; i++) {
      const st = sim.trees.state[i];
      if (st >= 3 && st <= 6) treesBurn++;
      if (st === 4) crowns++;
      if (st === 5) snag++;
      if (st === 7) collapsed++;
    }
  }
  const cx = cnt ? (sx / cnt / n - 0.5).toFixed(3) : '-';
  const cz = cnt ? (sz / cnt / n - 0.5).toFixed(3) : '-';
  console.log(`${name}: burned=${(100 * cnt / sim.S).toFixed(1)}% burning=${burning} centroid=(${cx},${cz}) treesInvolved=${treesBurn}/${sim.treeCount} crowns=${crowns} snag=${snag} collapsed=${collapsed} embers=${sim.embers.length} spots=${sim.spotFires} [${ms}ms]`);
}

function run(name: string, cfg: Config, windDir: number, windSpeed: number, moist: number, seconds: number, density = 1) {
  const t0 = Date.now();
  const { sim } = mkSim(cfg, windDir, windSpeed, moist, density);
  sim.ignite('lightning');
  sim.fastForward(seconds);
  report(name, sim, Date.now() - t0);
  return sim;
}

console.log('--- wind asymmetry ---');
run('wind +x', TEST, 0, 9, 0.7, 90);
run('wind -x', TEST, Math.PI, 9, 0.7, 90);

console.log('--- moisture contrast ---');
run('dry 0.45', TEST, 0, 9, 0.45, 90);
run('wet 1.35', TEST, 0, 9, 1.35, 90);

console.log('--- extreme long run ---');
const t0 = Date.now();
const { sim } = mkSim(TEST, Math.PI / 4, 18, 0.35);
sim.extreme = true;
sim.ignite('line');
sim.fastForward(240);
report('extreme 240s', sim, Date.now() - t0);
