// Scripted playthroughs for EMBER ISLE v2: the autopilot plays the real game
// (same functions, same seed, no poked numbers) and each dossier shot freezes
// it at a chosen moment. The same autopilot is the end-to-end test: if it
// cannot survive five nights, no human can either.
import { CLOCK, CRAFT, RECIPES, CREATURES, SEED } from './config.js';
import { createGame, stepGame, canCraft, craft, distToFire } from './sim.js';

const CAMP = { x: 0, z: 30 }; // landing beach: stand here, face north, build camp
const BUILD_ORDER = ['campfire', 'shelter', 'axe', 'torch', 'spear', 'beacon1', 'palisade', 'beacon2', 'snare', 'beacon3'];
const STRUCTURE_CRAFTS = new Set(['campfire', 'shelter', 'palisade', 'snare']);

function wrapAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function createPilot() {
  return { mode: 'day', target: null, pulse: 0, wait: 0, forage: false };
}

// Steer the player toward (tx, tz); returns true when arrived.
function steer(state, input, tx, tz, arrive = 1.4) {
  const p = state.player;
  const dx = tx - p.x, dz = tz - p.z;
  const d = Math.hypot(dx, dz);
  if (d <= arrive) return true;
  const want = Math.atan2(dx, dz);
  const diff = wrapAngle(want - p.angle);
  if (diff > 0.12) input.left = true;
  else if (diff < -0.12) input.right = true;
  if (Math.abs(diff) < 0.6) input.forward = true;
  if (Math.abs(diff) < 0.15 && d > 12) input.sprint = true;
  return false;
}

function nearestNodeOf(state, kinds) {
  const p = state.player;
  let best = null, bestD = Infinity;
  for (const n of state.world.nodes) {
    if (n.hits <= 0) continue;
    if (!kinds.includes(n.kind)) continue;
    const d = Math.hypot(n.x - p.x, n.z - p.z);
    if (d < bestD) { best = n; bestD = d; }
  }
  return best;
}

function nextBuild(state) {
  for (const id of BUILD_ORDER) {
    const c = canCraft(state, id);
    if (c.ok) return id;
    // If it is blocked only by resources, it is the thing to gather for.
    if (c.why && c.why.startsWith('need')) return id;
    // Blocked by a prerequisite or already built: move on.
  }
  return null;
}

function resourcesFor(state, id) {
  const r = RECIPES.find((x) => x.id === id);
  return r || null;
}

// One autopilot decision per sim step. Deterministic: reads only sim state.
export function pilotInput(state, pilot) {
  const input = {
    forward: false, back: false, left: false, right: false, sprint: false,
    turn: 0, gather: false, eat: false, thrust: false, feed: false,
    bandage: false, waterskin: false, craft: null,
  };
  const p = state.player;
  if (state.dead || state.rescued) return input;
  if (pilot.wait > 0) { pilot.wait -= 1 / 30; return input; }

  // Survival first, always.
  if (p.hp < 55 && p.bandages > 0) { input.bandage = true; return input; }
  if (p.hunger < 45 && p.berries > 0) { input.eat = true; return input; }
  if (p.stamina < 25 && p.waterskins > 0) { input.waterskin = true; return input; }

  if (state.phase === 'night') {
    // Night: hold the fire. Feed it, eat, and thrust at anything close.
    const fireD = distToFire(state);
    let threat = null, threatD = Infinity;
    for (const c of state.creatures) {
      if (c.fleeing) continue;
      const d = Math.hypot(c.x - p.x, c.z - p.z);
      if (d < threatD) { threat = c; threatD = d; }
    }
    if (threat && threatD < 3.0 && p.spear) {
      // Face it, then thrust.
      const want = Math.atan2(threat.x - p.x, threat.z - p.z);
      const diff = wrapAngle(want - p.angle);
      if (Math.abs(diff) < 0.5) { input.thrust = true; return input; }
      if (diff > 0) input.left = true; else input.right = true;
      return input;
    }
    if (pilot.forage) {
      // A deliberate night forage (used by the night shot): walk out to a
      // tree, let the pack charge, then come back. Real risk, real numbers.
      // The staging sets pilot.forageLimit when it wants the player further
      // out than the usual 13 m turn-back.
      const node = nearestNodeOf(state, ['tree']);
      if (node && fireD > (pilot.forageLimit || 13)) { pilot.forage = false; }
      else if (node) { steer(state, input, node.x, node.z, 2.6); if (Math.hypot(node.x - p.x, node.z - p.z) < 3.0) input.gather = true; return input; }
      pilot.forage = false;
    }
    if (fireD > 3.2) {
      // Staging only: holdOut keeps the player out in the dark after the
      // forage, standing in the cold while the pack closes in — otherwise
      // the pilot retreats to the fire the moment the forage ends and the
      // cold clock resets before the shutter clicks.
      if (pilot.holdOut) { input.turn = 0.15; return input; }
      steer(state, input, state.fire.x + 1.5, state.fire.z + 1.5, 1.2); return input;
    }
    if (state.fire.lit && state.fire.fuel < 70 && p.wood > 0) { input.feed = true; pilot.wait = 0.2; return input; }
    if (!state.fire.lit && p.wood > 0) { input.feed = true; pilot.wait = 0.2; return input; }
    // Stand guard: slowly turn to watch the ring.
    input.turn = 0.15;
    return input;
  }

  // ---- day ----
  // Dusk prep: from phaseT 80 on, get to camp and stock the fire.
  if (state.phaseT > 80) {
    const fireD = distToFire(state);
    if (state.fire.lit && fireD < 4.5) {
      if (state.fire.fuel < 130 && p.wood > 0) { input.feed = true; pilot.wait = 0.15; return input; }
      if (p.hunger < 70 && p.berries > 0) { input.eat = true; return input; }
      // No wood for the night and still time to cut some: go get it.
      if (p.wood < 3 && state.phaseT < 95) {
        const node = nearestNodeOf(state, ['tree']);
        if (node) { steer(state, input, node.x, node.z, 2.6); if (Math.hypot(node.x - p.x, node.z - p.z) < 3.0) input.gather = true; return input; }
      }
      return input; // hold camp, watch the sun go down
    }
    if (fireD > 4.5) { steer(state, input, state.fire.x + 1.5, state.fire.z + 1.5, 1.5); return input; }
    // No fire yet and dusk is near: build it now, here at camp.
    if (canCraft(state, 'campfire').ok) { input.craft = 'campfire'; return input; }
    const node = nearestNodeOf(state, ['tree']);
    if (node) { steer(state, input, node.x, node.z, 2.6); if (Math.hypot(node.x - p.x, node.z - p.z) < 3.0) input.gather = true; }
    return input;
  }

  // Build in priority order. Structures are raised at camp, facing north.
  // Expensive builds keep a wood reserve: the fire must never starve.
  const build = nextBuild(state);
  if (build && canCraft(state, build).ok) {
    const r = resourcesFor(state, build);
    const reserve = ['beacon2', 'beacon3', 'palisade', 'snare'].includes(build) ? 8 : 0;
    if (p.wood - r.wood < reserve) {
      const node = nearestNodeOf(state, ['tree']);
      if (node) {
        const d = Math.hypot(node.x - p.x, node.z - p.z);
        if (d < 3.0) { if (pilot.pulse <= 0) { input.gather = true; pilot.pulse = 0.45; } else pilot.pulse -= 1 / 30; }
        else { pilot.pulse = 0; steer(state, input, node.x, node.z, 2.6); }
        return input;
      }
    }
    if (STRUCTURE_CRAFTS.has(build)) {
      const stand = build === 'snare' ? { x: 0, z: 34 } : CAMP;
      if (Math.hypot(p.x - stand.x, p.z - stand.z) > 2.5) {
        steer(state, input, stand.x, stand.z, 1.6);
        return input;
      }
      // Face north (toward the island heart) so structures land in camp.
      const diff = wrapAngle(Math.PI - p.angle);
      if (Math.abs(diff) > 0.15) { if (diff > 0) input.left = true; else input.right = true; return input; }
    }
    input.craft = build;
    pilot.wait = 0.2;
    return input;
  }

  // Stock consumables once the build order is done.
  if (!build && p.berries >= 6 && p.bandages < 3 && canCraft(state, 'bandage').ok) { input.craft = 'bandage'; pilot.wait = 0.2; return input; }
  if (!build && p.wood >= 30 && p.stone >= 12 && p.waterskins < 3 && canCraft(state, 'waterskin').ok) { input.craft = 'waterskin'; pilot.wait = 0.2; return input; }

  // Gather what the next build needs. Fully stocked: hold camp and rest —
  // grinding the island bare is not a plan, and the trees stay standing.
  let kinds = ['tree'];
  if (build) {
    const r = resourcesFor(state, build);
    if (r) {
      if (p.wood < r.wood) kinds = ['tree'];
      else if (p.stone < r.stone) kinds = ['rock'];
      else if (p.berries < r.berries) kinds = ['bush'];
      else kinds = ['tree']; // should have been craftable; gather anyway
    }
  } else if (p.berries < 4) kinds = ['bush'];
  else if (p.wood < 40) kinds = ['tree'];
  else if (p.stone < 20) kinds = ['rock'];
  else {
    // Stocked: stand by the fire and wait for dusk.
    if (distToFire(state) > 3.5) { steer(state, input, state.fire.x + 1.5, state.fire.z + 1.5, 1.2); return input; }
    if (state.fire.lit && state.fire.fuel < 100 && p.wood > 0) { input.feed = true; pilot.wait = 0.3; return input; }
    return input;
  }
  const node = nearestNodeOf(state, kinds);
  if (!node) return input; // nothing left to gather of this kind
  const d = Math.hypot(node.x - p.x, node.z - p.z);
  if (d < 3.0) {
    if (pilot.pulse <= 0) { input.gather = true; pilot.pulse = 0.45; }
    else pilot.pulse -= 1 / 30;
    return input;
  }
  pilot.pulse = 0;
  steer(state, input, node.x, node.z, 2.6);
  return input;
}

// Drive the autopilot until `cond(state)` is true, or the step cap hits.
// Returns { steps, done }.
export function driveUntil(state, cond, maxSteps = 400000) {
  const pilot = createPilot();
  const dt = 1 / 30;
  let steps = 0;
  while (!cond(state) && steps < maxSteps && !state.dead && !state.rescued) {
    const input = pilotInput(state, pilot);
    stepGame(state, input, dt);
    steps++;
  }
  return { steps, done: cond(state), pilot };
}

// Drive with a pilot that can be handed a mid-run instruction (used by the
// night shot: forage out into the dark, then freeze mid-charge). Pass an
// existing pilot to continue a run with the same brain (the final shot does
// this: it replays the night-5 forage, then drives on to the rescue).
export function driveWith(state, cond, setup, maxSteps = 400000, pilot = null) {
  if (!pilot) pilot = createPilot();
  if (setup) setup(pilot);
  const dt = 1 / 30;
  let steps = 0;
  while (!cond(state) && steps < maxSteps && !state.dead && !state.rescued) {
    const input = pilotInput(state, pilot);
    stepGame(state, input, dt);
    steps++;
  }
  return { steps, done: cond(state), pilot };
}

// ---- the four dossier shots ----------------------------------------------
export function makeShot(name) {
  const state = createGame(SEED);
  if (name === 'cover') {
    // Night 4, rain coming down on the camp: beacon stage 2 lit, the pack
    // at the fire ring, fire at about a minute, player holding the light.
    const r = driveUntil(state, (s) => s.phase === 'night' && s.day === 4 && s.phaseT >= 18);
    if (!r.done) throw new Error(`cover drive failed (dead=${state.dead} rescued=${state.rescued} day=${state.day} phase=${state.phase})`);
    state.toast = ''; // a leftover eat/gather toast is noise on a dossier frame
    // Staged camera: from the landing beach, over the fire, into the pack.
    return { state, cam: { eye: [2, 6.5, 39], target: [0, 2.5, 25] }, overlay: 'cover' };
  }
  if (name === 'day') {
    // Day 3, 12:43: craft panel open, dusk forecast up, camp built. The player
    // comes back to camp for the shot: fire relit and fed, facing the camp so
    // the craft panel and the fire read in one frame.
    const r = driveUntil(state, (s) => s.phase === 'day' && s.day === 3 && s.phaseT >= 56);
    if (!r.done) throw new Error(`day drive failed (dead=${state.dead} day=${state.day} phase=${state.phase})`);
    const dt = 1 / 30;
    let steps = 0;
    // Walk straight back to the fire (no pilot: this is staging, not play).
    while (steps < 1500 && !state.dead) {
      const input = { forward: false, back: false, left: false, right: false, sprint: false, turn: 0, gather: false, eat: false, thrust: false, feed: false, bandage: false, waterskin: false, craft: null };
      const arrived = steer(state, input, state.fire.x + 1.5, state.fire.z + 1.5, 2.0);
      stepGame(state, input, dt);
      steps++;
      if (arrived) break;
    }
    // Relight / feed the fire from real wood, then face the camp.
    for (let i = 0; i < 4 && state.player.wood > 0 && (!state.fire.lit || state.fire.fuel < 90); i++) {
      stepGame(state, { forward: false, back: false, left: false, right: false, sprint: false, turn: 0, gather: false, eat: false, thrust: false, feed: true, bandage: false, waterskin: false, craft: null }, dt);
    }
    state.toast = '';
    return { state, cam: { eye: [9, 7, 41], target: [-1, 2, 26] }, overlay: 'day' };
  }
  if (name === 'night') {
    // Night 5, storm: the player forages out from the fire and the pack
    // charges — the frame the genre is sold on.
    const r = driveWith(
      state,
      (s) => s.phase === 'night' && s.day === 5 && s.phaseT >= 47,
      (pilot) => { pilot.forageAtNight5 = true; },
    );
    if (!r.done) throw new Error(`night drive failed (dead=${state.dead} day=${state.day} phase=${state.phase})`);
    // Now send the player out toward a tree and freeze mid-charge. The
    // player goes far enough that the beacon's warm radius no longer covers
    // them, so the warmth meter falls on the frame.
    const pilot = r.pilot;
    pilot.forage = true;
    pilot.forageLimit = 18; // out past the beacon warm radius: the cold bites
    pilot.holdOut = true; // stay out there once the forage ends
    const dt = 1 / 30;
    let steps = 0;
    while (steps < 600 && !state.dead) { // up to 20 s out in the dark
      const input = pilotInput(state, pilot);
      stepGame(state, input, dt);
      steps++;
      const charging = state.creatures.some((c) => c.state === 'charge' || c.state === 'dive');
      // Freeze on a real charge after real time in the cold: the warmth
      // meter has fallen by then and the cold warning is honest.
      if (charging && state.coldClock > 6) break;
    }
    // Freeze AT the break: a wolf is mid-charge and the player is out past
    // the beacon's warm radius, warmth falling. Any extra steps let the
    // charge resolve and the player warm up again before the shutter clicks.
    state.toast = '';
    // Higher eye than the first pass: a tree stood between the lens and the
    // fire, hiding the beacon and the player.
    return { state, cam: { eye: [14, 11, 40], target: [0, 2, 26] }, overlay: 'night' };
  }
  if (name === 'final') {
    // Dawn of day 6: beacon stage 3, smoke column, the ship turning in.
    // The run replays the night-5 forage first (same pilot, same staging as
    // the night shot) so the ledger counts real charges broken on the
    // palisade — a run that hides at the fire all night would honestly read
    // CHARGES SURVIVED 0, and the ledger must not read like a failure.
    const r = driveWith(
      state,
      (s) => s.phase === 'night' && s.day === 5 && s.phaseT >= 47,
      (pilot) => { pilot.forageAtNight5 = true; },
    );
    if (!r.done) throw new Error(`final drive (night 5) failed (dead=${state.dead} day=${state.day} phase=${state.phase})`);
    const pilot = r.pilot;
    pilot.forage = true;
    pilot.forageLimit = 18; // out past the beacon warm radius: the cold bites
    pilot.holdOut = true; // stay out there once the forage ends
    const dt = 1 / 30;
    let steps = 0;
    while (steps < 600 && !state.dead) { // up to 20 s out in the dark
      const input = pilotInput(state, pilot);
      stepGame(state, input, dt);
      steps++;
      const charging = state.creatures.some((c) => c.state === 'charge' || c.state === 'dive');
      if (charging && state.coldClock > 6) break;
    }
    pilot.holdOut = false; // the staging is over: back to the fire for the rest of the run
    const r2 = driveWith(state, (s) => s.rescued, null, 900000, pilot);
    if (!r2.done) throw new Error(`final drive failed (dead=${state.dead} day=${state.day} phase=${state.phase} nights=${state.nightsSurvived} beacon=${state.beacon.stage})`);
    state.shipVisible = true;
    state.rescueAt = state.time;
    state.toast = '';
    // Wide target: the frame holds both the beacon smoke and the ship
    // closing in from the south-east.
    // Frame-4 staging fix (1 Dec): the old camera aimed at x=12, so the
    // ship (x≈28.6) sat half-cropped at the right edge and the camp read
    // tiny across an empty pink sea field. The axis now runs from above
    // the camp toward the ship, so the camp reads large at the left below
    // the mission panel while the ship — hull, sail and mast tip — sits
    // fully inside the frame at the right, with the dawn sky filling the
    // top of the visible band instead of empty sea.
    return { state, cam: { eye: [12, 10, 50], target: [16, 5, 24] }, overlay: 'final' };
  }
  throw new Error(`unknown shot: ${name}`);
}

export const SHOT_NAMES = ['cover', 'day', 'night', 'final'];
export const SHOT_FILES = {
  cover: '1-cover.jpg',
  day: '2-day.jpg',
  night: '3-night.jpg',
  final: '4-final.jpg',
};
