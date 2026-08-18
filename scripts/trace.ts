// Trace: single ignition at centre, wind +x, print fire extent along x over time.
import { TEST } from '../src/config';
import { Terrain } from '../src/sim/terrain';
import { FireSim } from '../src/sim/fireSim';

const terrain = new Terrain(TEST);
const sim = new FireSim(TEST, terrain, 99);
sim.windDir = 0; sim.windSpeed = 10; sim.moistureMul = 0.7;
sim.recomputeThresholds();
const n = sim.n;
const c = (n / 2) | 0;
sim.temp[c * n + c] = sim.igniteThreshold[c * n + c] * 1.5;

let prev = 0;
for (const T of [5, 10, 20, 30]) {
  sim.fastForward(T - prev);
  prev = T;
  let minX = n, maxX = 0, minZ = n, maxZ = 0, cnt = 0;
  for (let gz = 0; gz < n; gz++) for (let gx = 0; gx < n; gx++) {
    if (sim.state[gz * n + gx] !== 0) {
      cnt++;
      if (gx < minX) minX = gx; if (gx > maxX) maxX = gx;
      if (gz < minZ) minZ = gz; if (gz > maxZ) maxZ = gz;
    }
  }
  console.log(`t=${T}s burned=${cnt} x:[${minX}..${maxX}] (centre ${c}) z:[${minZ}..${maxZ}]`);
}

// also dump wind vector as the sim sees it
const w = sim.windAt(c, c);
console.log('windAt centre:', JSON.stringify(w), 'dir=0 means +x');
