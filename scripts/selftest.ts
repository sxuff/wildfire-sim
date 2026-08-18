// Direct selfTest run + a longer spot-fire census.
import { TEST } from '../src/config';
import { Terrain } from '../src/sim/terrain';
import { FireSim } from '../src/sim/fireSim';

const terrain = new Terrain(TEST);
const sim = new FireSim(TEST, terrain, 1337);
const st = sim.selfTest();
console.log('selfTest ok =', st.ok);
for (const d of st.details) console.log('  ', d);

// spot census: 8 seeds, moderate conditions, 120 s
let spots = 0, runs = 0;
for (let seed = 1; seed <= 8; seed++) {
  const s = new FireSim(TEST, new Terrain(TEST), seed);
  s.windDir = Math.PI / 3; s.windSpeed = 10; s.moistureMul = 0.55;
  s.recomputeThresholds();
  s.ignite('lightning');
  s.fastForward(120);
  spots += s.spotFires; runs++;
  console.log(`seed ${seed}: spots=${s.spotFires} landings=${s.emberLandings}`);
}
console.log(`census: ${spots} spot fires across ${runs} runs`);
