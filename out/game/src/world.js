// World generation for EMBER ISLE v2: one deterministic island, seed 7.
// Terrain height, the three named zones, and every harvest node (74 trees,
// 38 rocks, 26 bushes = 138 nodes) are placed here and nowhere else, so a
// playthrough and a screenshot render the exact same island.
import { WORLD, ZONES, SEED } from './config.js';
import { mulberry32, makeNoise } from './random.js';

export function zoneAt(x, z) {
  const r = Math.hypot(x, z);
  for (const zone of ZONES) {
    if (r >= zone.rMin && r < zone.rMax) return zone;
  }
  return ZONES[0];
}

export function makeWorld(seed = SEED) {
  const rand = mulberry32(seed);
  const noise = makeNoise(seed);

  function heightAt(x, z) {
    const r = Math.hypot(x, z);
    if (r >= WORLD.shore) return -0.6 - (r - WORLD.shore) * 0.08; // seabed
    const falloff = 1 - (r / WORLD.shore) * (r / WORLD.shore) * 0.55;
    const hills = noise(x, z) * 2.2 + 1.1;
    // The volcanic heart rises in the middle.
    const volcano = Math.max(0, 1 - r / 16) * 3.2;
    return Math.max(0.15, hills * falloff + volcano);
  }

  // Scatter nodes with a minimum gap, zone-aware: trees in PINEWOOD, rocks in
  // EMBER ROCK, bushes on the BEACH. A few of each spill into the other zones
  // so no zone is ever empty of work.
  const nodes = [];
  function scatter(kind, count, zoneId, minGap) {
    const zone = ZONES.find((z) => z.id === zoneId);
    let placed = 0, guard = 0;
    while (placed < count && guard++ < 4000) {
      const a = rand() * Math.PI * 2;
      const r = zone.rMin + rand() * (zone.rMax - zone.rMin - 2) + 1;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (Math.hypot(x, z) < WORLD.clearRadius + 2 && kind !== 'bush') {
        // Keep the landing beach clear of trunks and boulders.
        if (Math.hypot(x - 0, z - 30) > 6) { /* fall through */ }
      }
      if (Math.hypot(x, z - 30) < WORLD.clearRadius) continue; // landing beach
      let ok = true;
      for (const n of nodes) {
        if (Math.hypot(n.x - x, n.z - z) < minGap) { ok = false; break; }
      }
      if (!ok) continue;
      const y = heightAt(x, z);
      if (kind === 'tree') nodes.push({ kind, x, z, y, hits: 3, maxHits: 3, scale: 0.85 + rand() * 0.5, rot: rand() * Math.PI * 2 });
      if (kind === 'rock') nodes.push({ kind, x, z, y, hits: 3, maxHits: 3, scale: 0.8 + rand() * 0.7, rot: rand() * Math.PI * 2 });
      if (kind === 'bush') nodes.push({ kind, x, z, y, hits: 1, maxHits: 1, scale: 0.9 + rand() * 0.4, rot: rand() * Math.PI * 2, regrow: 0 });
      placed++;
    }
    return placed;
  }
  // Exact counts — the dossier advertises 74 trees, 38 rocks, 26 bushes (138
  // nodes), so the island holds exactly that many. A few of each spill into
  // the other zones so no zone is ever empty of work.
  const trees = scatter('tree', 68, 'pinewood', 3.4) + scatter('tree', 6, 'beach', 4.0);
  const rocks = scatter('rock', 33, 'ember', 3.0) + scatter('rock', 5, 'pinewood', 4.0);
  const bushes = scatter('bush', 20, 'beach', 3.0) + scatter('bush', 6, 'pinewood', 3.0);

  return {
    seed,
    heightAt,
    nodes,
    counts: {
      trees: nodes.filter((n) => n.kind === 'tree').length,
      rocks: nodes.filter((n) => n.kind === 'rock').length,
      bushes: nodes.filter((n) => n.kind === 'bush').length,
      treesStanding: () => nodes.filter((n) => n.kind === 'tree' && n.hits > 0).length,
      rocksStanding: () => nodes.filter((n) => n.kind === 'rock' && n.hits > 0).length,
      bushesStanding: () => nodes.filter((n) => n.kind === 'bush' && n.hits > 0).length,
    },
    placed: { trees, rocks, bushes },
  };
}
