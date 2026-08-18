# WILDFIRE

A real-time, procedurally generated wildfire simulation that runs in a browser tab.
No textures, no meshes, no assets of any kind — the terrain, the forest, the flames
and the smoke are all generated at load time.

**[Live demo →](https://sxuff.github.io/wildfire-sim/)** (needs a WebGL2-capable desktop GPU)

## What it actually simulates

The fire is a physical model, not an animation. Nothing about the shape of a burn
is authored — it falls out of fuel, moisture, wind and terrain interacting.

- **Spread** — heat accumulates in a 256×256 grid (2 m cells over 512 m of landscape)
  from burning neighbours, through a radiative kernel biased by wind and slope. Fuel
  ignites when it crosses a threshold that moisture raises.
- **Slope** — fire climbs faster than it descends, via a Rothermel-style exponential
  slope factor: flames tilt into the fuel above them.
- **Fuels** — grass, brush, litter and timber each have their own ignition
  temperature, burn rate, heat output and flame length.
- **Trees** — ~9,000 of them, each running a state machine: healthy → heated →
  smoking → ground fire → crown fire → char → collapse.
- **Spotting** — crown fires loft embers, which advect on the wind, cool in flight,
  and can start spot fires ahead of the main front.
- **Burnout** — fuel is consumed, cells smoulder, then go cold, leaving a scar that
  trails the front.

## Rendering

Custom GLSL throughout — there is no three.js lighting or material in the scene.

Sun shadow mapping (2048² depth pass, camera-following ortho box snapped to texels,
PCF with slope-scaled bias), a pooled flame-tongue system with per-tongue lifetimes,
volumetric god rays carved by the plume, depth of field, HDR bloom with ACES-style
tonemapping, procedural audio, and five camera systems including an auto-director.

## Controls

Mouse drag to look. Movement works on QWERTY, AZERTY and arrows simultaneously:
forward `W`/`Z`/`↑`, left `A`/`Q`/`←`, back `S`/`↓`, right `D`/`→`, up `E`/`Space`,
down `C`, `Shift` to sprint.

| key | action | key | action |
|-----|--------|-----|--------|
| `1`–`5` | camera modes | `T` | time of day |
| `Space` | pause | `V` | analysis overlay |
| `[` `]` | sim speed | `G` | ignition source |
| `R` | restart | `X` | extreme conditions |
| `M` | audio | `H` | hide UI |
| `P` | showcase clip | | |

URL params: `?quality=low|medium|high|ultra`, `?seed=N`, `?showcase=1`, `?testmode=1`.

## Running it

```bash
npm install
npm run dev      # http://localhost:5173
npm run build
npm test         # playwright acceptance test
```

## Analysis views

Press `V` to cycle the scientific overlays that sit underneath the render:
temperature, moisture, fuel load, wind field, fire intensity, and burn state —
plus a tactical view with the live fire perimeter and wind vectors.

## License

MIT
