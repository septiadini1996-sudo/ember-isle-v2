// Simulation for EMBER ISLE v2: the whole game as pure state + a fixed step.
// No Math.random, no wall clock, no DOM in here — the same seed and the same
// inputs always replay the same five nights. The scripted screenshots and the
// autopilot both drive the game through these exact functions.
import { WORLD, CLOCK, PLAYER, STATS, GATHER, RECIPES, CRAFT, WEATHER, NIGHT_WEATHER, CREATURES, SCORE, SEED } from './config.js';
import { makeWorld } from './world.js';
import { mulberry32 } from './random.js';

export const CREATURE_HP = { wolf: 40, boar: 60, crab: 20, hawk: 25 };
export const CREATURE_SCORE = { wolf: 50, boar: 40, crab: 30, hawk: 60 };

export function createGame(seed = SEED) {
  const world = makeWorld(seed);
  const rng = mulberry32(seed * 31 + 5);
  return {
    seed,
    world,
    rng,
    // Clock: day 1 starts at 06:00. phaseT counts seconds inside the phase.
    day: 1,
    phase: 'day',
    phaseT: 0,
    weather: 'clear',
    time: 0, // total seconds since the game began
    player: {
      x: 0, z: 30, angle: Math.PI, // on the landing beach, facing the island
      hp: 100, hunger: 100, stamina: 100, warmth: 100,
      wood: 0, stone: 0, berries: 3,
      torch: false, spear: false, axe: false, bandages: 0, waterskins: 0,
      moving: false, sprinting: false,
    },
    fire: { lit: false, fuel: 0, x: 0, z: 27.5 },
    beacon: { stage: 0, lit: false, x: 0, z: 24 },
    shelter: { built: false, x: 2.5, z: 27.5 },
    palisade: { built: false, hp: 0, x: 0, z: 27.5 },
    snares: [],
    creatures: [],
    log: [],
    score: 0,
    gathered: 0,
    built: 0,
    chargesSurvived: 0,
    berriesEaten: 0,
    nightsSurvived: 0,
    creaturesDrivenOff: 0,
    creaturesSlain: 0,
    firesFed: 0,
    rescued: false,
    dead: false,
    deathCause: '',
    banner: '',
    bannerT: 0,
    coldClock: 0, // seconds of this night spent away from warmth
    stats: { bites: 0, charges: 0, steals: 0, dives: 0 },
  };
}

export function log(state, text, kind = 'info') {
  state.log.push({ text, kind, t: state.time });
  if (state.log.length > 40) state.log.shift();
}

export function clockString(state) {
  const mins = state.phase === 'day'
    ? CLOCK.dawnHour * 60 + (state.phaseT / CLOCK.daySeconds) * 12 * 60
    : CLOCK.duskHour * 60 + (state.phaseT / CLOCK.nightSeconds) * 12 * 60;
  const h = Math.floor(mins / 60) % 24;
  const m = Math.floor(mins % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function phaseSecondsLeft(state) {
  return (state.phase === 'day' ? CLOCK.daySeconds : CLOCK.nightSeconds) - state.phaseT;
}

export function weatherNow(state) {
  return WEATHER[state.weather];
}

export function distToFire(state) {
  const p = state.player;
  return Math.hypot(p.x - state.fire.x, p.z - state.fire.z);
}

export function nearWarmth(state) {
  const p = state.player;
  if (state.fire.lit && distToFire(state) < CRAFT.fireWarmRadius) return true;
  if (state.beacon.lit && Math.hypot(p.x - state.beacon.x, p.z - state.beacon.z) < CRAFT.beaconLightRadius) return true;
  return false;
}

// How fast warmth falls at night, away from fire and beacon. A lit torch
// halves the fall — the bearer still gets cold, just half as fast, so the
// cold sim always bites a player who stays out in the dark.
export function warmthFallRate(state) {
  return STATS.warmthNightFall * weatherNow(state).warmthMult * (state.player.torch ? CRAFT.torchWarmFactor : 1);
}

export function warmthSecondsToZero(state) {
  if (nearWarmth(state)) return Infinity;
  return state.player.warmth / warmthFallRate(state);
}

// ---- gathering -----------------------------------------------------------
export function nearestNode(state, maxDist = PLAYER.interactRange) {
  const p = state.player;
  let best = null, bestD = maxDist;
  for (const n of state.world.nodes) {
    if (n.hits <= 0) continue;
    const d = Math.hypot(n.x - p.x, n.z - p.z);
    if (d < bestD) { best = n; bestD = d; }
  }
  return best;
}

export function gather(state) {
  const p = state.player;
  if (p.stamina < PLAYER.chopStamina) return 'TIRED — rest to gather';
  const node = nearestNode(state);
  if (!node) return null;
  p.stamina -= PLAYER.chopStamina;
  node.hits -= 1;
  if (node.kind === 'tree') {
    const wood = p.axe ? GATHER.treeWoodAxe : GATHER.treeWood;
    // One swing yields a share; the tree pays out when it falls.
    if (node.hits <= 0) {
      p.wood += wood;
      state.gathered += 1;
      state.score += SCORE.perGather;
      log(state, `+${wood} WOOD — tree felled`, 'good');
      return `+${wood} WOOD`;
    }
    return 'CHOP…';
  }
  if (node.kind === 'rock') {
    if (node.hits <= 0) {
      p.stone += GATHER.rockStone;
      state.gathered += 1;
      state.score += SCORE.perGather;
      log(state, `+${GATHER.rockStone} STONE — rock cracked`, 'good');
      return `+${GATHER.rockStone} STONE`;
    }
    return 'MINE…';
  }
  // bush: one pick takes the berries, then it regrows.
  p.berries += GATHER.bushBerries;
  node.regrow = GATHER.bushRegrow;
  state.gathered += 1;
  state.score += SCORE.perGather;
  log(state, `+${GATHER.bushBerries} BERRIES — bush picked`, 'good');
  return `+${GATHER.bushBerries} BERRIES`;
}

// ---- crafting ------------------------------------------------------------
export function recipeById(id) {
  return RECIPES.find((r) => r.id === id);
}

export function canCraft(state, id) {
  const r = recipeById(id);
  const p = state.player;
  if (!r) return { ok: false, why: 'no such recipe' };
  if (id === 'beacon2' && state.beacon.stage < 1) return { ok: false, why: 'needs BEACON I first' };
  if (id === 'beacon3' && state.beacon.stage < 2) return { ok: false, why: 'needs BEACON II first' };
  if (id === 'beacon1' && state.beacon.stage >= 1) return { ok: false, why: 'already built' };
  if (id === 'beacon2' && state.beacon.stage >= 2) return { ok: false, why: 'already built' };
  if (id === 'beacon3' && state.beacon.stage >= 3) return { ok: false, why: 'already built' };
  if (id === 'campfire' && state.fire.lit) return { ok: false, why: 'fire already burning' };
  if (id === 'shelter' && state.shelter.built) return { ok: false, why: 'already built' };
  if (id === 'palisade' && state.palisade.built) return { ok: false, why: 'already built' };
  if (id === 'torch' && p.torch) return { ok: false, why: 'already carrying one' };
  if (id === 'spear' && p.spear) return { ok: false, why: 'already carrying one' };
  if (id === 'axe' && p.axe) return { ok: false, why: 'already carrying one' };
  if (id === 'snare' && state.snares.filter((s) => s.armed).length >= 3) return { ok: false, why: '3 snares already set' };
  if (p.wood < r.wood || p.stone < r.stone || p.berries < r.berries) {
    return { ok: false, why: `need ${r.wood} wood · ${r.stone} stone · ${r.berries} berries` };
  }
  return { ok: true };
}

export function craft(state, id) {
  const check = canCraft(state, id);
  if (!check.ok) return check;
  const r = recipeById(id);
  const p = state.player;
  p.wood -= r.wood; p.stone -= r.stone; p.berries -= r.berries;
  state.built += 1;
  state.score += SCORE.perCraft;
  const px = p.x + Math.sin(p.angle) * 2.5;
  const pz = p.z + Math.cos(p.angle) * 2.5;
  if (id === 'campfire') {
    state.fire = { lit: true, fuel: CRAFT.fireStartFuel, x: px, z: pz };
    log(state, 'CAMPFIRE built — warmth and light, wolves keep away', 'good');
  } else if (id === 'shelter') {
    state.shelter = { built: true, x: px, z: pz };
    log(state, 'SHELTER built — rest here, hunger drains half as fast', 'good');
  } else if (id === 'beacon1' || id === 'beacon2' || id === 'beacon3') {
    const stage = id === 'beacon1' ? 1 : id === 'beacon2' ? 2 : 3;
    state.beacon.stage = stage;
    state.beacon.lit = true;
    state.beacon.x = 0; state.beacon.z = 24; // the beacon ground, heart of camp
    state.score += SCORE.perBeaconStage;
    log(state, `${r.name} raised — stage ${stage} of 3, the smoke climbs`, 'good');
  } else if (id === 'torch') { p.torch = true; log(state, 'TORCH lit — carry the light with you', 'good'); }
  else if (id === 'spear') { p.spear = true; log(state, 'SPEAR crafted — F to thrust, drive a wolf off', 'good'); }
  else if (id === 'axe') { p.axe = true; log(state, 'STONE AXE crafted — trees fall in 2 swings, +1 wood', 'good'); }
  else if (id === 'bandage') { p.bandages += 1; log(state, 'BANDAGE made — B to use, +25 health', 'good'); }
  else if (id === 'waterskin') { p.waterskins += 1; log(state, 'WATER SKIN filled — V to drink, +35 stamina', 'good'); }
  else if (id === 'snare') {
    state.snares.push({ x: px, z: pz, armed: true });
    log(state, 'SNARE TRAP set — the first creature to step in is hurt and flees', 'good');
  } else if (id === 'palisade') {
    state.palisade = { built: true, hp: 3, x: state.fire.x, z: state.fire.z };
    log(state, 'PALISADE raised — a stake ring that blocks 3 charges', 'good');
  }
  return { ok: true, made: r.name };
}

// ---- consumables ---------------------------------------------------------
export function eatBerry(state) {
  const p = state.player;
  if (p.berries <= 0) return 'NO BERRIES';
  if (p.hunger >= STATS.maxHunger && p.hp >= STATS.maxHealth) return 'ALREADY FULL';
  p.berries -= 1;
  p.hunger = Math.min(STATS.maxHunger, p.hunger + STATS.berryHunger);
  p.hp = Math.min(STATS.maxHealth, p.hp + STATS.berryHealth);
  state.berriesEaten += 1;
  state.score += SCORE.perBerryEaten;
  return `+${STATS.berryHunger} HUNGER · +${STATS.berryHealth} HEALTH`;
}

export function useBandage(state) {
  const p = state.player;
  if (p.bandages <= 0) return 'NO BANDAGES — craft one (2 berries)';
  if (p.hp >= STATS.maxHealth) return 'ALREADY AT FULL HEALTH';
  p.bandages -= 1;
  p.hp = Math.min(STATS.maxHealth, p.hp + 25);
  return '+25 HEALTH';
}

export function useWaterSkin(state) {
  const p = state.player;
  if (p.waterskins <= 0) return 'NO WATER SKINS';
  if (p.stamina >= STATS.maxStamina) return 'ALREADY RESTED';
  p.waterskins -= 1;
  p.stamina = Math.min(STATS.maxStamina, p.stamina + 35);
  return '+35 STAMINA';
}

export function feedFire(state) {
  const p = state.player;
  if (Math.hypot(p.x - state.fire.x, p.z - state.fire.z) > 4.5) return 'MOVE CLOSER TO THE FIRE';
  if (p.wood <= 0) return 'NO WOOD — chop a tree first';
  if (!state.fire.lit) {
    // Relight a dead fire.
    p.wood -= 1;
    state.fire.lit = true;
    state.fire.fuel = CRAFT.fireFuelPerWood;
    state.firesFed += 1;
    log(state, 'FIRE RELIT — 1 wood, the dark pulls back', 'good');
    return 'FIRE RELIT · +30 S';
  }
  p.wood -= 1;
  state.fire.fuel += CRAFT.fireFuelPerWood;
  state.firesFed += 1;
  return `+${CRAFT.fireFuelPerWood} S OF FIRE`;
}

export function thrustSpear(state) {
  const p = state.player;
  if (!p.spear) return 'NO SPEAR — craft one (4 wood · 2 stone)';
  let hit = 0;
  for (const c of state.creatures) {
    if (c.hp <= 0 || c.fleeing) continue;
    const d = Math.hypot(c.x - p.x, c.z - p.z);
    if (d > 3.2) continue;
    const ang = Math.atan2(c.x - p.x, c.z - p.z);
    let diff = Math.abs(ang - p.angle) % (Math.PI * 2);
    if (diff > Math.PI) diff = Math.PI * 2 - diff;
    if (diff > 1.1) continue;
    c.hp -= 40;
    c.fleeing = true;
    c.state = 'flee';
    hit++;
    if (c.hp <= 0) {
      state.creaturesSlain += 1;
      state.score += CREATURE_SCORE[c.type];
      log(state, `${CREATURES[c.type].name} slain with the spear (+${CREATURE_SCORE[c.type]})`, 'good');
    } else {
      state.creaturesDrivenOff += 1;
      log(state, `${CREATURES[c.type].name} driven off by the spear`, 'good');
    }
  }
  return hit > 0 ? `SPEAR HITS ${hit}` : 'SPEAR SWINGS AT AIR';
}

// ---- creatures -----------------------------------------------------------
function spawnNightCreatures(state) {
  const night = state.day;
  const p = state.player;
  for (const [type, cfg] of Object.entries(CREATURES)) {
    const count = cfg.countPerNight[night] || 0;
    for (let i = 0; i < count; i++) {
      const a = state.rng() * Math.PI * 2;
      const d = cfg.spawnDistance + state.rng() * 8;
      state.creatures.push({
        type,
        x: p.x + Math.cos(a) * d,
        z: p.z + Math.sin(a) * d,
        hp: CREATURE_HP[type],
        state: type === 'wolf' ? 'prowl' : type === 'boar' ? 'graze' : type === 'crab' ? 'scuttle' : 'circle',
        stateT: 0,
        cooldown: 0,
        fleeing: false,
        y: type === 'hawk' ? 9 : 0,
      });
    }
  }
  const wolves = state.creatures.filter((c) => c.type === 'wolf').length;
  const boars = state.creatures.filter((c) => c.type === 'boar').length;
  const crabs = state.creatures.filter((c) => c.type === 'crab').length;
  const hawks = state.creatures.filter((c) => c.type === 'hawk').length;
  const n = (count, singular, plural) => count === 1 ? `1 ${singular}` : `${count} ${plural}`;
  log(state, `Night ${night} falls — ${n(wolves, 'wolf', 'wolves')} · ${n(boars, 'boar', 'boars')} · ${n(crabs, 'crab', 'crabs')} · ${n(hawks, 'hawk', 'hawks')} in the dark`, 'warn');
}

function moveToward(c, tx, tz, speed, dt) {
  const dx = tx - c.x, dz = tz - c.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.01) return;
  c.x += (dx / d) * speed * dt;
  c.z += (dz / d) * speed * dt;
}

function stepCreature(state, c, dt) {
  const p = state.player;
  const cfg = CREATURES[c.type];
  c.stateT += dt;
  if (c.cooldown > 0) c.cooldown -= dt;
  const dPlayer = Math.hypot(c.x - p.x, c.z - p.z);
  const dFire = Math.hypot(c.x - state.fire.x, c.z - state.fire.z);

  // Dawn: everything flees, and each one that leaves scores.
  if (state.phase === 'day') {
    if (!c.fleeing) {
      c.fleeing = true;
      c.state = 'flee';
      if (c.hp > 0) {
        state.score += cfg.evadeScore;
        state.creaturesDrivenOff += 1;
      }
    }
    moveToward(c, c.x + (c.x - p.x), c.z + (c.z - p.z), cfg.speed * 1.2, dt);
    if (Math.hypot(c.x - p.x, c.z - p.z) > 60) c.hp = 0; // gone
    return;
  }

  // Snares: first creature to step in is hurt and flees.
  for (const s of state.snares) {
    if (!s.armed) continue;
    if (Math.hypot(c.x - s.x, c.z - s.z) < 1.3) {
      s.armed = false;
      c.hp -= 25;
      c.fleeing = true;
      c.state = 'flee';
      state.creaturesDrivenOff += 1;
      log(state, `SNARE snaps — ${cfg.name} hurt (−25) and flees`, 'good');
      if (c.hp <= 0) { state.creaturesSlain += 1; state.score += CREATURE_SCORE[c.type]; }
      return;
    }
  }

  // Palisade: a charging creature is stopped at the ring and the ring loses a stake.
  if (state.palisade.built && state.palisade.hp > 0 && (c.state === 'charge')) {
    const dCamp = Math.hypot(c.x - state.fire.x, c.z - state.fire.z);
    if (dCamp < 7.5) {
      state.palisade.hp -= 1;
      state.chargesSurvived += 1;
      c.fleeing = true;
      c.state = 'flee';
      state.creaturesDrivenOff += 1;
      log(state, `PALISADE holds — a ${cfg.name} charge breaks on the stakes (${state.palisade.hp} left)`, 'good');
      if (state.palisade.hp <= 0) log(state, 'The palisade is broken', 'warn');
      return;
    }
  }

  if (c.type === 'wolf') {
    const fireLow = !state.fire.lit || state.fire.fuel < 20;
    if (c.fleeing) { moveToward(c, c.x + (c.x - p.x), c.z + (c.z - p.z), cfg.speed, dt); return; }
    if (dPlayer < cfg.attackRange && c.cooldown <= 0) {
      p.hp -= cfg.attackDamage;
      c.cooldown = cfg.attackCooldown;
      state.stats.bites += 1;
      log(state, `WOLF BITE −${cfg.attackDamage} health`, 'bad');
      return;
    }
    if (fireLow || dPlayer > CRAFT.fireWarmRadius + 4) {
      c.state = 'charge';
      moveToward(c, p.x, p.z, cfg.speed, dt);
    } else if (dFire < CRAFT.fireWolfRadius + 1.5) {
      c.state = 'prowl';
      // Hold the ring: shuffle along it, watching.
      const a = Math.atan2(c.z - state.fire.z, c.x - state.fire.x) + dt * 0.25;
      const r = CRAFT.fireWolfRadius + 1.2;
      c.x = state.fire.x + Math.cos(a) * r;
      c.z = state.fire.z + Math.sin(a) * r;
    } else {
      c.state = 'circle';
      moveToward(c, state.fire.x, state.fire.z, cfg.speed * 0.6, dt);
    }
    return;
  }

  if (c.type === 'boar') {
    if (c.fleeing) { moveToward(c, c.x + (c.x - p.x), c.z + (c.z - p.z), cfg.speed, dt); return; }
    if (dPlayer < cfg.attackRange && c.cooldown <= 0) {
      p.hp -= cfg.attackDamage;
      c.cooldown = cfg.attackCooldown;
      state.stats.charges += 1;
      state.chargesSurvived += 1;
      log(state, `BOAR RAM −${cfg.attackDamage} health`, 'bad');
      // Knock the player back a step.
      p.x += (p.x - c.x) / Math.max(dPlayer, 0.1) * 1.2;
      p.z += (p.z - c.z) / Math.max(dPlayer, 0.1) * 1.2;
      c.state = 'graze';
      return;
    }
    if (dPlayer < 8) {
      c.state = 'charge';
      moveToward(c, p.x, p.z, cfg.speed, dt);
    } else {
      c.state = 'graze';
      if (c.stateT > 2) {
        c.stateT = 0;
        c.gx = c.x + (state.rng() - 0.5) * 6;
        c.gz = c.z + (state.rng() - 0.5) * 6;
      }
      if (c.gx !== undefined) moveToward(c, c.gx, c.gz, 1.2, dt);
    }
    return;
  }

  if (c.type === 'crab') {
    if (c.fleeing) { moveToward(c, c.x + (c.x - 0), c.z + (c.z - 46), cfg.speed, dt); return; }
    if (dPlayer < cfg.attackRange && c.cooldown <= 0) {
      c.cooldown = cfg.attackCooldown;
      if (p.berries >= 2) {
        p.berries -= 2;
        state.stats.steals += 1;
        c.state = 'steal';
        c.fleeing = true;
        log(state, 'EMBER CRAB steals 2 berries and scuttles off', 'bad');
      } else {
        p.hp -= cfg.attackDamage;
        state.stats.bites += 1;
        c.fleeing = true;
        c.state = 'flee';
        log(state, `EMBER CRAB PINCH −${cfg.attackDamage} health — it got its bite and scuttles off`, 'bad');
      }
      return;
    }
    c.state = 'scuttle';
    moveToward(c, p.x, p.z, cfg.speed, dt);
    return;
  }

  // hawk
  if (c.type === 'hawk') {
    if (c.fleeing) { c.y += 6 * dt; moveToward(c, c.x + (c.x - p.x), c.z + (c.z - p.z), cfg.speed, dt); return; }
    const awayFromFire = distToFire(state) > CRAFT.fireWarmRadius;
    if (c.state === 'dive') {
      moveToward(c, p.x, p.z, cfg.speed * 1.4, dt);
      c.y = Math.max(1.2, c.y - 7 * dt);
      if (dPlayer < cfg.attackRange && c.cooldown <= 0) {
        p.hp -= cfg.attackDamage;
        c.cooldown = cfg.attackCooldown;
        state.stats.dives += 1;
        log(state, `NIGHT HAWK DIVE −${cfg.attackDamage} health`, 'bad');
        c.state = 'circle';
        c.y = 9;
      }
      return;
    }
    // Circle above, waiting for the player to leave the fire.
    c.y = 9;
    const a = Math.atan2(c.z - p.z, c.x - p.x) + dt * 0.5;
    c.x = p.x + Math.cos(a) * 6;
    c.z = p.z + Math.sin(a) * 6;
    if (awayFromFire && dPlayer < 14) c.state = 'dive';
    else c.state = 'circle';
  }
}

// ---- phase changes -------------------------------------------------------
function startNight(state) {
  state.phase = 'night';
  state.phaseT = 0;
  state.weather = NIGHT_WEATHER[state.day - 1] || 'clear';
  state.coldClock = 0;
  spawnNightCreatures(state);
  const w = WEATHER[state.weather];
  state.banner = state.weather === 'clear'
    ? `NIGHT ${state.day} — CLEAR SKIES, THE PACK IS OUT`
    : state.weather === 'rain'
      ? `NIGHT ${state.day} — RAIN: FIRE BURNS ×1.6, WARMTH FALLS ×1.5`
      : `NIGHT ${state.day} — STORM: FIRE BURNS ×2.5, WARMTH FALLS ×2.0`;
  state.bannerT = 5;
  log(state, `Dusk — night ${state.day} of ${CLOCK.nightsToWin}, weather ${w.name}`, 'warn');
}

function startDay(state) {
  state.phase = 'day';
  state.phaseT = 0;
  state.nightsSurvived += 1;
  state.score += SCORE.perNight;
  state.creatures = state.creatures.filter((c) => c.hp > 0 && Math.hypot(c.x - state.player.x, c.z - state.player.z) < 60);
  if (state.nightsSurvived >= CLOCK.nightsToWin) {
    // Dawn of day 6: rescue, if the beacon burns.
    if (state.beacon.lit && state.beacon.stage >= 1) {
      state.day = CLOCK.nightsToWin + 1; // dawn of day 6
      state.rescued = true;
      state.score += SCORE.rescue + SCORE.perBeaconStage * state.beacon.stage;
      state.banner = 'DAWN OF DAY 6 — THE SHIP TURNS TOWARD YOUR SMOKE';
      state.bannerT = 8;
      log(state, 'Rescue! A ship turns toward the beacon smoke', 'good');
    } else if (state.nightsSurvived > CLOCK.nightsToWin) {
      // The extra night is spent too: the sea gives up.
      state.dead = true;
      state.deathCause = 'THE SEA GAVE UP — NO BEACON EVER LIT';
      log(state, 'Dawn breaks on an empty sea. No beacon, no rescue.', 'bad');
    } else {
      state.banner = 'DAWN OF DAY 6 — NO BEACON LIT. THE SEA STAYS EMPTY.';
      state.bannerT = 8;
      log(state, 'Dawn of day 6 — no beacon burns, no ship comes. Survive one more night?', 'bad');
      // One more night is granted, then the sea gives up: the game ends lost
      // if the next dawn still finds no beacon.
      state.day += 1;
      state.weather = 'clear';
      return;
    }
  } else {
    state.day += 1;
    state.weather = NIGHT_WEATHER[state.day - 2] || 'clear'; // day weather = last night's
    state.banner = `DAY ${state.day} — DAWN. NIGHT ${state.nightsSurvived} SURVIVED (+${SCORE.perNight})`;
    state.bannerT = 5;
    log(state, `Dawn of day ${state.day} — ${state.nightsSurvived} of ${CLOCK.nightsToWin} nights survived`, 'good');
  }
}

// ---- the fixed step ------------------------------------------------------
export function stepGame(state, input, dt) {
  if (state.dead || state.rescued) return;
  const p = state.player;
  state.time += dt;
  state.phaseT += dt;
  if (state.bannerT > 0) state.bannerT -= dt;

  // Phase changes.
  if (state.phase === 'day' && state.phaseT >= CLOCK.daySeconds) startNight(state);
  else if (state.phase === 'night' && state.phaseT >= CLOCK.nightSeconds) startDay(state);

  // Movement. Two control schemes feed the same body:
  // - Human play is 2.5D screen-relative: input.moveX/moveZ carry a
  //   world-space direction (W = up-screen = north), and the castaway turns
  //   to face the way they walk. The camera never rotates (see render.js),
  //   so the world reads as a layered diorama on a 2D plane.
  // - The autopilot (dossier shots) drives by facing: input.turn rotates,
  //   input.forward/back move along the facing. Its path is unchanged, so
  //   the scripted playthroughs stay deterministic.
  let mx = 0, mz = 0;
  if (input.moveX !== undefined || input.moveZ !== undefined) {
    mx = input.moveX || 0;
    mz = input.moveZ || 0;
    if (mx !== 0 || mz !== 0) p.angle = Math.atan2(mx, mz);
  } else {
    const turn = (input.turn || 0) + (input.left ? 1 : 0) * PLAYER.turnSpeed * dt - (input.right ? 1 : 0) * PLAYER.turnSpeed * dt;
    p.angle += turn;
    if (input.forward) { mx += Math.sin(p.angle); mz += Math.cos(p.angle); }
    if (input.back) { mx -= Math.sin(p.angle); mz -= Math.cos(p.angle); }
  }
  const moving = mx !== 0 || mz !== 0;
  p.moving = moving;
  const sprinting = moving && input.sprint && p.stamina > 1;
  p.sprinting = sprinting;
  const speed = sprinting ? PLAYER.sprintSpeed : PLAYER.walkSpeed;
  if (moving) {
    const len = Math.hypot(mx, mz);
    p.x += (mx / len) * speed * dt;
    p.z += (mz / len) * speed * dt;
    // Stay on the island.
    const r = Math.hypot(p.x, p.z);
    if (r > WORLD.shore - 1) {
      p.x *= (WORLD.shore - 1) / r;
      p.z *= (WORLD.shore - 1) / r;
    }
    if (sprinting) p.stamina = Math.max(0, p.stamina - PLAYER.sprintDrain * dt);
  }
  // Stamina regen.
  const nearShelter = state.shelter.built && Math.hypot(p.x - state.shelter.x, p.z - state.shelter.z) < CRAFT.shelterRadius;
  p.stamina = Math.min(STATS.maxStamina, p.stamina + (nearShelter ? PLAYER.shelterRegen : PLAYER.staminaRegen) * dt * (moving ? 0.4 : 1));

  // Edge-triggered actions.
  if (input.gather) { const r = gather(state); if (r) state.toast = r; }
  if (input.eat) { const r = eatBerry(state); if (r) state.toast = r; }
  if (input.thrust) { const r = thrustSpear(state); if (r) state.toast = r; }
  if (input.feed) { const r = feedFire(state); if (r) state.toast = r; }
  if (input.bandage) { const r = useBandage(state); if (r) state.toast = r; }
  if (input.waterskin) { const r = useWaterSkin(state); if (r) state.toast = r; }
  if (input.craft) { const r = craft(state, input.craft); state.toast = r.ok ? `${r.made} BUILT` : r.why; }

  // Fire burns.
  if (state.fire.lit) {
    state.fire.fuel -= weatherNow(state).fireBurn * dt;
    if (state.fire.fuel <= 0) {
      state.fire.fuel = 0;
      state.fire.lit = false;
      log(state, state.phase === 'night' ? 'THE FIRE DIED — the dark closes in' : 'The fire burned out', 'bad');
    }
  }

  // Bushes regrow.
  for (const n of state.world.nodes) {
    if (n.kind === 'bush' && n.hits <= 0 && n.regrow > 0) {
      n.regrow -= dt;
      if (n.regrow <= 0) n.hits = 1;
    }
  }

  // Warmth + cold.
  const warm = nearWarmth(state);
  if (warm) {
    state.coldClock = 0;
    p.warmth = Math.min(STATS.maxWarmth, p.warmth + STATS.warmthNearFire * dt);
    if (p.hunger > 20 && p.hp < STATS.maxHealth && state.phase === 'night') {
      p.hp = Math.min(STATS.maxHealth, p.hp + STATS.fireHeal * dt);
    }
  } else if (state.phase === 'night') {
    state.coldClock += dt;
    p.warmth = Math.max(0, p.warmth - warmthFallRate(state) * dt);
    if (p.warmth <= 0 && state.coldClock > STATS.coldGrace) {
      p.hp -= STATS.coldDamage * dt;
    }
  } else {
    p.warmth = Math.min(STATS.maxWarmth, p.warmth + STATS.warmthDay * dt);
  }

  // Hunger.
  const drain = nearShelter ? STATS.shelterHungerDrain : STATS.hungerDrain;
  p.hunger = Math.max(0, p.hunger - drain * dt);
  if (p.hunger <= 0) p.hp -= STATS.starveDamage * dt;

  // Creatures.
  for (const c of state.creatures) stepCreature(state, c, dt);
  state.creatures = state.creatures.filter((c) => c.hp > 0);

  // Death.
  if (p.hp <= 0) {
    p.hp = 0;
    state.dead = true;
    state.deathCause = p.hunger <= 0 ? 'STARVED' : state.coldClock > STATS.coldGrace && p.warmth <= 0 ? 'FROZE IN THE DARK' : 'TORN DOWN BY THE PACK';
    log(state, `You died — ${state.deathCause}`, 'bad');
  }
}

// ---- forecast: what tonight will bring -----------------------------------
export function forecast(state) {
  const night = state.day;
  const w = WEATHER[NIGHT_WEATHER[night - 1] || 'clear'];
  const counts = {};
  for (const [type, cfg] of Object.entries(CREATURES)) counts[type] = cfg.countPerNight[night] || 0;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  // Wood the fire needs to last the whole night: 70 s at tonight's burn rate,
  // plus a margin of one extra feeding.
  const needSeconds = CLOCK.nightSeconds * w.fireBurn;
  const needWood = Math.ceil(needSeconds / CRAFT.fireFuelPerWood);
  return { night, weather: w.name, counts, total, needWood, needSeconds: Math.round(needSeconds) };
}

export function proofStrip() {
  return `${CLOCK.nightsToWin} NIGHTS · ${RECIPES.length} RECIPES · ${Object.keys(CREATURES).length} CREATURES · ${Object.keys(WEATHER).length} WEATHERS · 4 METERS · BEACON IN 3 STAGES · ${WORLD.trees + WORLD.rocks + WORLD.bushes} HARVEST NODES · 3 ZONES, 1 ISLAND`;
}
