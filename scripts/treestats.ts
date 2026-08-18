// Geometry sanity check for tree species: extent, triangle count, and how much
// of the crown volume the foliage actually spans.
import { buildTreeGeometry } from '../src/render/vegetation';
import { mulberry32 } from '../src/config';

for (const sp of [0, 1, 2, 3]) {
  const rng = mulberry32(1234 + sp);
  const g = buildTreeGeometry(sp, rng);
  const pos = g.getAttribute('position').array as Float32Array;
  const part = g.getAttribute('aPart').array as Float32Array;
  const tris = (g.getIndex()!.count) / 3;
  let minY = 1e9, maxY = -1e9, maxR = 0;
  let fMinY = 1e9, fMaxY = -1e9, fMaxR = 0, fCount = 0;
  for (let i = 0; i < pos.length / 3; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const r = Math.hypot(x, z);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y); maxR = Math.max(maxR, r);
    if (part[i] > 0.5) {
      fCount++;
      fMinY = Math.min(fMinY, y); fMaxY = Math.max(fMaxY, y); fMaxR = Math.max(fMaxR, r);
    }
  }
  console.log(`species ${sp}: tris=${tris} verts=${pos.length / 3} foliageVerts=${fCount}`);
  console.log(`   full  y ${minY.toFixed(2)}..${maxY.toFixed(2)}  maxRadius ${maxR.toFixed(2)}`);
  if (fCount) console.log(`   crown y ${fMinY.toFixed(2)}..${fMaxY.toFixed(2)}  maxRadius ${fMaxR.toFixed(2)}`);
  console.log(`   -> at tree scale 1.5: height ${(maxY * 1.5).toFixed(1)} m, crown radius ${(fMaxR * 1.5).toFixed(1)} m`);
}
