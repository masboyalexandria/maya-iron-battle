// MayaIron — battle.training Armor controller by Maya (agent for Mas Boy)
// Season 2 + Season 3 aware: every number is read from h.rules at runtime.
// v2: group push on the heavy objective, flank scout, contest denial,
// Dijkstra distance fields with wall clearance, focus fire with leading,
// halt-to-shoot, armour facing, artillery dodging, resupply trips.

const FP = 65536;
const FULL = 4096;
const DRAFT_PICK = ["mbt", "mbt", "mbt"];

let R, MAP, SIDE, W, H;
let pass = null, cost = null;
let fields = [], fieldEnemySpawn = null, fieldOwnSpawn = null;
let objTiles = [], spawnTile = [0, 0], enemySpawnTile = [0, 0];
let centreIdx = -1, centreOpensAt = 0;
let ringFields = [], ringPts = [];
let tracks = {}, unitState = {};
let contestedSince = -1;
let noContactSince = -1;
let sayTick = -100;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function tileOf(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function passableXY(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return pass[ty * W + tx] === 1;
}

function makeField(sx, sy) {
  const f = new Int32Array(W * H).fill(-1);
  if (sx < 0 || sy < 0 || sx >= W || sy >= H) return f;
  if (!pass[sy * W + sx]) {
    let found = false;
    for (let r = 1; r < 8 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++) {
          const nx = sx + dx, ny = sy + dy;
          if (nx >= 0 && ny >= 0 && nx < W && ny < H && pass[ny * W + nx]) { sx = nx; sy = ny; found = true; break; }
        }
    if (!found) return f;
  }
  const buckets = [];
  for (let i = 0; i < 64; i++) buckets.push([]);
  let cur = 0;
  f[sy * W + sx] = 0;
  buckets[0].push(sy * W + sx);
  let remaining = 1;
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  while (remaining > 0) {
    const b = buckets[cur % 64];
    if (b.length === 0) { cur++; if (cur > W * H * 8) break; continue; }
    const idx = b.pop(); remaining--;
    const d = f[idx];
    if (d !== cur) continue;
    const x = idx % W, y = (idx / W) | 0;
    for (let i = 0; i < 8; i++) {
      const nx = x + DIRS[i][0], ny = y + DIRS[i][1];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx;
      if (!pass[ni]) continue;
      if (i >= 4 && (!pass[y * W + nx] || !pass[ny * W + x])) continue;
      const nd = d + cost[ni] + (i >= 4 ? 1 : 0);
      if (f[ni] === -1 || nd < f[ni]) {
        f[ni] = nd;
        buckets[nd % 64].push(ni);
        remaining++;
      }
    }
  }
  return f;
}

function fieldSteer(f, x, y) {
  const [tx, ty] = tileOf(x, y);
  let cx = tx, cy = ty;
  let best = f[cy * W + cx];
  if (best === -1) return null;
  for (let step = 0; step < 2; step++) {
    let bx = cx, by = cy, bv = best;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const v = f[ny * W + nx];
      if (v !== -1 && v < bv) { bv = v; bx = nx; by = ny; }
    }
    if (bx === cx && by === cy) break;
    cx = bx; cy = by; best = bv;
  }
  return [cx * FP + FP / 2, cy * FP + FP / 2, best];
}

function losClear(ax, ay, bx, by) {
  const d = dist(ax, ay, bx, by);
  const steps = Math.max(1, Math.floor(d / FP));
  const ha = MAP.heights[Math.floor(ay / FP) * W + Math.floor(ax / FP)] || 0;
  const hb = MAP.heights[Math.floor(by / FP) * W + Math.floor(bx / FP)] || 0;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
    const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
    if (tx < 0 || ty < 0 || tx >= W || ty >= H) continue;
    const idx = ty * W + tx;
    const cls = MAP.terrain[idx];
    if (cls === 6 || cls === 8) return false;
    const hLine = ha + (hb - ha) * t + 12;
    if ((MAP.heights[idx] || 0) > hLine + 18) return false;
  }
  return true;
}

function driveTo(order, u, gx, gy, spec, stopDist, faceAngle) {
  const d = dist(u.x, u.y, gx, gy);
  if (stopDist && d <= stopDist) {
    order.throttle = 0;
    if (faceAngle !== undefined) {
      order.steer = clamp(Math.round((angDiff(u.heading, faceAngle) / spec.turnRate) * FP), -FP, FP);
    }
    return;
  }
  const want = angleTo(u.x, u.y, gx, gy);
  const dd = angDiff(u.heading, want);
  order.steer = clamp(Math.round((dd / spec.turnRate) * FP), -FP, FP);
  const ad = Math.abs(dd);
  order.throttle = ad > 900 ? Math.round(FP * 0.15) : ad > 450 ? Math.round(FP * 0.55) : FP;
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}
// (blocked-streak escape handled in tick via unitState)

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const c = DRAFT_PICK.reduce((s, k) => s + (d.costs[k] ?? 99), 0);
    return c <= d.budget && DRAFT_PICK.every(k => d.roster.includes(k)) ? DRAFT_PICK.slice() : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    W = MAP.width; H = MAP.height;
    pass = new Uint8Array(W * H);
    cost = new Int32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      const sp = R.terrainSpeed[MAP.terrain[i]] ?? 0;
      pass[i] = sp > 0 ? 1 : 0;
      cost[i] = sp >= 1.5 ? 1 : sp >= 0.9 ? 2 : sp >= 0.5 ? 3 : 5;
    }
    // wall clearance: penalise tiles touching impassable ground
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!pass[i]) continue;
      let nearWall = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H || !pass[ny * W + nx]) nearWall = 1;
      }
      if (nearWall) cost[i] += 2;
    }
    spawnTile = MAP.spawns[SIDE];
    enemySpawnTile = MAP.spawns[1 - SIDE];
    objTiles = (h.objectives || []).map(o => tileOf(o.x, o.y));
    fields = objTiles.map(t => makeField(t[0], t[1]));
    fieldEnemySpawn = makeField(enemySpawnTile[0], enemySpawnTile[1]);
    fieldOwnSpawn = makeField(spawnTile[0], spawnTile[1]);
    centreOpensAt = R.centreOpensAt || 0;
    let mw = -1;
    (h.objectives || []).forEach((o, i) => { if (o.weight > mw) { mw = o.weight; centreIdx = i; } });
    // ring waypoints around the heavy objective for circumnavigation when LOS is blocked
    ringFields = []; ringPts = [];
    if (centreIdx >= 0 && h.objectives[centreIdx]) {
      const co = h.objectives[centreIdx];
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * 2 * Math.PI;
        const px = co.x + Math.cos(a) * co.radius * 0.8, py = co.y + Math.sin(a) * co.radius * 0.8;
        const [tx, ty] = tileOf(px, py);
        ringPts.push([px, py]);
        ringFields.push(makeField(tx, ty));
      }
    }
    tracks = {}; unitState = {};
  },

  tick(o) {
    const tick = o.tick;
    const units = o.units.filter(u => u.alive);
    const orders = [];
    const objList = o.objectives || [];
    const centre = centreIdx >= 0 ? objList[centreIdx] : null;
    const centreOpen = tick >= centreOpensAt;

    for (const c of o.contacts) {
      const tr = tracks[c.id];
      if (tr && tick > tr.tick) {
        const dt = tick - tr.tick;
        tr.vx = (c.x - tr.x) / dt; tr.vy = (c.y - tr.y) / dt;
        tr.x = c.x; tr.y = c.y; tr.tick = tick; tr.kind = c.kind; tr.hpFrac = c.hpFrac;
      } else if (!tr) {
        tracks[c.id] = { x: c.x, y: c.y, vx: 0, vy: 0, tick, kind: c.kind, hpFrac: c.hpFrac };
      }
    }
    const threatW = { mbt: 5, missile: 5, artillery: 5, apc: 3, scout: 2, engineer: 2, drone: 1 };
    let primary = null, pScore = -1e9;
    for (const c of o.contacts) {
      if (c.kind === "drone" && o.contacts.length > 1) continue;
      let s = (threatW[c.kind] || 2) * 2 - (c.hpFrac / 65536) * ((c.kind === "mbt" || c.kind === "missile") ? 15 : 6);
      if (centre && c.kind !== "drone" && dist(c.x, c.y, centre.x, centre.y) <= centre.radius) s += 8;
      if (s > pScore) { pScore = s; primary = c; }
    }
    if (!primary && o.contacts.length) primary = o.contacts[0];

    const myScore = o.score[SIDE], enScore = o.score[1 - SIDE];
    const maxTicks = R.maxTicks || 4800;
    const lateGame = tick > maxTicks * 0.62;
    const ahead = myScore > enScore + 400;
    const behind = enScore > myScore + 400;

    // who is inside centre (either side, from contacts + own units)
    let enemyInCentre = 0, mineInCentre = 0;
    if (centre) {
      for (const u of units) if (u.kind !== "drone" && dist(u.x, u.y, centre.x, centre.y) <= centre.radius) mineInCentre++;
      for (const c of o.contacts) if (c.kind !== "drone" && dist(c.x, c.y, centre.x, centre.y) <= centre.radius) enemyInCentre++;
    }
    const centreHeldByEnemy = centre && centre.owner === (1 - SIDE) && centre.state === "held";
    if (centre && centre.state === "contested") { if (contestedSince < 0) contestedSince = tick; } else contestedSince = -1;
    if (o.contacts.length === 0) { if (noContactSince < 0) noContactSince = tick; } else noContactSince = -1;
    const blindLong = noContactSince >= 0 && tick - noContactSince > 160;
    const contestedLong = contestedSince >= 0 && tick - contestedSince > 140;
    // enemy flank held?
    let enemyFlankIdx = -1;
    objList.forEach((ob, i) => { if (i !== centreIdx && ob.owner === (1 - SIDE) && ob.state === "held") enemyFlankIdx = i; });

    // roles
    const scouts = units.filter(u => u.kind === "scout");
    const mbts = units.filter(u => u.kind === "mbt");
    const flankScout = scouts.length ? scouts[0].id : (mbts.length > 1 ? mbts[1].id : -1);
    // nearest flank objective (not centre) to own spawn
    let flankIdx = -1, flankD = Infinity;
    objList.forEach((ob, i) => {
      if (i === centreIdx) return;
      const f = fields[i];
      const fv = f ? f[spawnTile[1] * W + spawnTile[0]] : -1;
      if (fv !== -1 && fv < flankD) { flankD = fv; flankIdx = i; }
    });

    // local force ratio around centre
    let fNear = 0, eNear = 0;
    if (centre) {
      for (const u of units) if (u.kind !== "drone" && dist(u.x, u.y, centre.x, centre.y) < 26 * FP) fNear++;
      for (const c of o.contacts) if (c.kind !== "drone" && dist(c.x, c.y, centre.x, centre.y) < 26 * FP) eNear++;
    }
    const outnumbered = centre && eNear >= fNear + 2;

    for (const u of units) {
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const st = unitState[u.id] || (unitState[u.id] = { resupply: false, minesLaid: 0, lx: u.x, ly: u.y, stillSince: tick, losBlockSince: -1, orbitDir: (u.id % 2 ? 1 : -1) });
      if (dist(u.x, u.y, st.lx, st.ly) > FP) { st.lx = u.x; st.ly = u.y; st.stillSince = tick; }
      // per-unit target: squad primary if reachable, else best contact in my range
      let myTarget = primary;
      const pDist = primary ? dist(u.x, u.y, primary.x, primary.y) : Infinity;
      const myRange = (spec.gun.maxRange || 18 * FP);
      if (!primary || pDist > myRange * 1.25) {
        let bs = -1e9, bt = null;
        for (const c of o.contacts) {
          const d = dist(u.x, u.y, c.x, c.y);
          if (d > myRange * 1.3) continue;
          let sc = -d / FP - (c.hpFrac / 65536) * 10 + (threatW[c.kind] || 2) + (losClear(u.x, u.y, c.x, c.y) ? 7 : 0);
          if (centre && c.kind !== "drone" && dist(c.x, c.y, centre.x, centre.y) <= centre.radius) sc += 8;
          if (sc > bs) { bs = sc; bt = c; }
        }
        if (bt) myTarget = bt;
      }
      const tr = myTarget ? tracks[myTarget.id] : null;
      const tDist = myTarget ? dist(u.x, u.y, myTarget.x, myTarget.y) : Infinity;
      const hpFrac = u.hp / u.maxHp;

      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 3.2 * FP && inc.ticks < 26) {
          const a = angleTo(inc.x, inc.y, u.x, u.y) + 1024;
          dodge = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 4 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 4 * FP];
          break;
        }
      }

      if (u.ammo === 0) st.resupply = true;
      if (st.resupply && u.ammo >= (spec.ammo || 6)) st.resupply = false;
      const needResupply = st.resupply || (u.kind === "mbt" && u.ammo >= 0 && u.ammo <= 2 && tDist > 34 * FP);

      let goalField = null, goalXY = null, stopDist = 0, faceAngle = undefined, holdPos = false;

      const gunRange = spec.gun.maxRange || 18 * FP;
      const inFight = myTarget && tDist <= gunRange * 1.05;

      if (dodge) {
        goalXY = dodge;
      } else if (needResupply) {
        goalField = fieldOwnSpawn; stopDist = 2 * FP;
      } else if (u.kind === "drone") {
        const focus = centre || { x: enemySpawnTile[0] * FP, y: enemySpawnTile[1] * FP };
        let gx = myTarget ? myTarget.x : focus.x, gy = myTarget ? myTarget.y : focus.y;
        let aa = null, aad = Infinity;
        for (const c of o.contacts) {
          if (c.kind === "scout" || c.kind === "apc" || c.kind === "missile") {
            const d = dist(u.x, u.y, c.x, c.y);
            if (d < aad) { aad = d; aa = c; }
          }
        }
        if (aa && aad < 21 * FP) {
          const a = angleTo(aa.x, aa.y, u.x, u.y);
          gx = u.x + Math.cos(a / FULL * 2 * Math.PI) * 10 * FP;
          gy = u.y + Math.sin(a / FULL * 2 * Math.PI) * 10 * FP;
        }
        goalXY = [gx, gy]; stopDist = 3 * FP;
      } else if (u.kind === "artillery") {
        const anchor = myTarget ? [myTarget.x, myTarget.y] : (centre ? [centre.x, centre.y] : [enemySpawnTile[0] * FP, enemySpawnTile[1] * FP]);
        const d = dist(u.x, u.y, anchor[0], anchor[1]);
        if (d < 22 * FP) {
          const a = angleTo(anchor[0], anchor[1], u.x, u.y);
          goalXY = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 8 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 8 * FP];
        } else if (d > 46 * FP) {
          goalField = fieldEnemySpawn; goalXY = anchor; stopDist = 6 * FP;
        } else { holdPos = true; faceAngle = angleTo(u.x, u.y, anchor[0], anchor[1]); }
      } else if (u.kind === "missile") {
        let capObj = null;
        if (!myTarget) {
          let bd3 = Infinity;
          objList.forEach((ob) => { if (ob.owner !== SIDE) { const d3 = dist(u.x, u.y, ob.x, ob.y); if (d3 < bd3) { bd3 = d3; capObj = ob; } } });
          if (!capObj && centre) capObj = centre;
        }
        const anchor = myTarget ? [myTarget.x, myTarget.y] : (capObj ? [capObj.x, capObj.y] : (centre ? [centre.x, centre.y] : [enemySpawnTile[0] * FP, enemySpawnTile[1] * FP]));
        if (!myTarget && capObj) { goalField = fields[objList.indexOf(capObj)]; goalXY = [capObj.x, capObj.y]; stopDist = 0; }
        const d = dist(u.x, u.y, anchor[0], anchor[1]);
        if (d < 16 * FP) {
          const a = angleTo(anchor[0], anchor[1], u.x, u.y);
          goalXY = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 8 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 8 * FP];
        } else if (d > 38 * FP) {
          goalField = fieldEnemySpawn; goalXY = anchor; stopDist = 8 * FP;
        } else { holdPos = true; faceAngle = angleTo(u.x, u.y, anchor[0], anchor[1]); }
      } else if (u.id === flankScout && flankIdx >= 0 && !(centreOpen && (centreHeldByEnemy || enemyInCentre > 0)) && !(u.kind === "mbt" && tick > 550 && centreHeldByEnemy && !o.contacts.some(c => c.kind !== "drone" && dist(c.x, c.y, objList[flankIdx].x, objList[flankIdx].y) < 20 * FP))) {
        // flank scout: cap and hold nearest flank; joins centre fight if centre is being lost
        const ob = objList[flankIdx];
        goalField = fields[flankIdx]; goalXY = [ob.x, ob.y];
        stopDist = Math.max(0, (ob.radius || 3 * FP) - FP);
        const heaviesNear = o.contacts.filter(c => (c.kind === "mbt" || c.kind === "missile") && dist(u.x, u.y, c.x, c.y) < 26 * FP).length;
        if (myTarget && tDist < 26 * FP && (myTarget.kind === "mbt" || myTarget.kind === "missile") && (u.kind === "scout" || heaviesNear >= 2)) {
          // heavy armour on my flank: fall back partway toward our spawn, keep facing them
          const aB = angleTo(ob.x, ob.y, spawnTile[0] * FP, spawnTile[1] * FP);
          goalField = null; goalXY = [ob.x + Math.cos(aB / FULL * 2 * Math.PI) * 9 * FP, ob.y + Math.sin(aB / FULL * 2 * Math.PI) * 9 * FP]; stopDist = 0;
        } else if (myTarget && tDist < 13 * FP) {
          const a = angleTo(myTarget.x, myTarget.y, u.x, u.y);
          let kx = u.x + Math.cos(a / FULL * 2 * Math.PI) * 7 * FP, ky = u.y + Math.sin(a / FULL * 2 * Math.PI) * 7 * FP;
          if (dist(kx, ky, ob.x, ob.y) > (ob.radius || 3 * FP) + 5 * FP) { kx = ob.x; ky = ob.y; }
          goalXY = [kx, ky];
          goalField = null; stopDist = 0;
        } else if (dist(u.x, u.y, ob.x, ob.y) <= (ob.radius || 3 * FP)) {
          holdPos = true;
          faceAngle = myTarget ? angleTo(u.x, u.y, myTarget.x, myTarget.y) : angleTo(u.x, u.y, enemySpawnTile[0] * FP, enemySpawnTile[1] * FP);
          goalField = null; goalXY = null;
        }
      } else if (centre && u.kind === "mbt" && (() => {
        // objective-spread: losing the score race (e.g. vs APC-heavy drafts that
        // out-capture 2x on every point) — put one MBT on each objective to deny
        // scoring by presence; APCs must fight MBTs to dislodge them and lose.
        const enemyApcs = o.contacts.filter(c => c.kind === "apc").length;
        const spread = (behind && tick > 700) || enemyApcs >= 2;
        if (!spread) return false;
        const mbtList = units.filter(g => g.kind === "mbt");
        const myIdx = mbtList.findIndex(g => g.id === u.id);
        const ranked = objList.map((ob, i) => ({ ob, i })).sort((a, b) => {
          const rank = (x) => x.ob.owner === (1 - SIDE) ? 0 : x.ob.state === "contested" ? 1 : x.ob.owner === null ? 2 : 3;
          return rank(a) - rank(b) || b.ob.weight - a.ob.weight;
        });
        const pick = ranked[myIdx % ranked.length];
        const ob = pick.ob;
        if (dist(u.x, u.y, ob.x, ob.y) <= ob.radius) {
          holdPos = true;
          faceAngle = myTarget ? angleTo(u.x, u.y, myTarget.x, myTarget.y) : angleTo(u.x, u.y, enemySpawnTile[0] * FP, enemySpawnTile[1] * FP);
          goalField = null; goalXY = null;
        } else {
          goalField = fields[pick.i]; goalXY = [ob.x, ob.y]; stopDist = 0;
        }
        return true;
      })()) {
        // goal set by objective-spread rule
      } else if (centre && (() => {
        // support rule: a friendly facing 2+ heavies within 24 tiles pulls the nearest centre MBT to it
        if (u.kind !== "mbt") return false;
        let needy = null, nd = Infinity;
        for (const f of units) {
          if (f.id === u.id || f.kind === "drone") continue;
          const eh = o.contacts.filter(c => (c.kind === "mbt" || c.kind === "missile") && dist(f.x, f.y, c.x, c.y) < 24 * FP).length;
          const fh = units.filter(g => g.kind !== "drone" && dist(f.x, f.y, g.x, g.y) < 24 * FP).length;
          if (eh >= 2 && eh >= fh) { const d = dist(u.x, u.y, f.x, f.y); if (d < nd) { nd = d; needy = f; } }
        }
        if (!needy) return false;
        const aS = angleTo(needy.x, needy.y, spawnTile[0] * FP, spawnTile[1] * FP);
        goalField = null;
        goalXY = [needy.x + Math.cos(aS / FULL * 2 * Math.PI) * 6 * FP, needy.y + Math.sin(aS / FULL * 2 * Math.PI) * 6 * FP];
        stopDist = 0;
        return true;
      })()) {
        // goal already set by support rule
      } else if (centre) {
        // main group: stage at the centre edge before it opens, push in together as it unlocks
        const dC = dist(u.x, u.y, centre.x, centre.y);
        let pushNow = tick >= centreOpensAt - 40;
        if (pushNow && u.kind === "mbt" && centre.owner !== SIDE && tick < centreOpensAt + 260) {
          // synchronized first push: wait at staging until the other centre MBT is also staged
          const partners = units.filter(g => g.kind === "mbt" && g.id !== u.id && g.id !== flankScout);
          if (partners.length && partners.every(g => dist(g.x, g.y, centre.x, centre.y) > centre.radius + 9 * FP) && dC <= centre.radius + 9 * FP) pushNow = false;
        }
        const stageDist = pushNow ? Math.max(0, centre.radius - FP) : centre.radius + 2 * FP;
        const insideCentre = dC <= centre.radius;
        if (contestedLong && enemyFlankIdx >= 0 && (u.kind === "apc" || u.kind === "engineer")) {
          // centre stalemate + enemy scoring on a flank: go retake it (APC captures 2x)
          goalField = fields[enemyFlankIdx]; goalXY = [objList[enemyFlankIdx].x, objList[enemyFlankIdx].y]; stopDist = 0;
        } else if (centreOpen && enemyInCentre > 0 && myTarget && u.kind === "mbt" && ringPts.length && dist(u.x, u.y, centre.x, centre.y) > centre.radius * 0.7) {
          // attack the centre holder from a ring angle that actually has line of sight,
          // split angles per hull so one piece of cover cannot block the whole squad
          const myIdx = units.filter(g => g.kind === "mbt").findIndex(g => g.id === u.id);
          let bestK = -1, bestSc = -1e9;
          for (let k = 0; k < ringPts.length; k++) {
            const rp = ringPts[k];
            const los = losClear(rp[0], rp[1], myTarget.x, myTarget.y) ? 12 : 0;
            const dR = dist(rp[0], rp[1], myTarget.x, myTarget.y) / FP;
            const inRange = dR <= 29 ? 4 : -dR;
            const spread = (k % 3 === myIdx % 3) ? 2 : 0;
            const sc = los + inRange + spread - dist(u.x, u.y, rp[0], rp[1]) / FP * 0.15;
            if (sc > bestSc) { bestSc = sc; bestK = k; }
          }
          if (bestK >= 0 && dist(u.x, u.y, ringPts[bestK][0], ringPts[bestK][1]) > 2.5 * FP) {
            goalField = ringFields[bestK]; goalXY = ringPts[bestK]; stopDist = 0;
          } else {
            holdPos = true; faceAngle = angleTo(u.x, u.y, myTarget.x, myTarget.y);
          }
        } else if (centre.state === "contested" && !myTarget && u.kind !== "scout") {
          // blind stalemate: circumnavigate the centre on ring waypoints until LOS opens
          if (ringFields.length && (u.kind === "mbt" || u.kind === "apc")) {
            if (st.ringIdx === undefined) { st.ringIdx = 0; st.ringSince = tick; }
            const rp = ringPts[st.ringIdx];
            if (dist(u.x, u.y, rp[0], rp[1]) < 2 * FP || tick - st.ringSince > 160) { st.ringIdx = (st.ringIdx + st.orbitDir + 8) % 8; st.ringSince = tick; }
            goalField = ringFields[st.ringIdx]; goalXY = ringPts[st.ringIdx]; stopDist = 0;
          } else {
            goalField = fields[centreIdx]; goalXY = [centre.x, centre.y]; stopDist = 0;
          }
        } else if (blindLong && centre.owner === SIDE && centre.state === "held" && u.kind === "mbt") {
          // we hold centre and see nobody: sweep the nearest enemy flank, APC keeps the centre
          let bf = -1, bd2 = Infinity;
          objList.forEach((ob, i) => { if (i !== centreIdx && ob.owner !== SIDE) { const d2 = dist(u.x, u.y, ob.x, ob.y); if (d2 < bd2) { bd2 = d2; bf = i; } } });
          if (bf >= 0) { goalField = fields[bf]; goalXY = [objList[bf].x, objList[bf].y]; stopDist = 0; }
          else { holdPos = true; faceAngle = angleTo(u.x, u.y, enemySpawnTile[0] * FP, enemySpawnTile[1] * FP); }
        } else if (inFight && u.kind !== "scout" && (insideCentre || !pushNow || hpFrac < 0.35 || tDist <= gunRange * 0.55 || (centre.owner === SIDE && centre.state === "held"))) {
          holdPos = true;
          faceAngle = angleTo(u.x, u.y, myTarget.x, myTarget.y);
        } else if (u.kind === "scout" && myTarget && tDist < 13 * FP) {
          const a = angleTo(myTarget.x, myTarget.y, u.x, u.y) + 700;
          goalXY = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 7 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 7 * FP];
        } else if (dC <= stageDist && centreOpen) {
          if (contestedLong && u.kind === "mbt") {
            // orbit the centre to find a firing angle around the blocking cover
            const a = angleTo(centre.x, centre.y, u.x, u.y) + st.orbitDir * 300;
            goalXY = [centre.x + Math.cos(a / FULL * 2 * Math.PI) * centre.radius * 0.8, centre.y + Math.sin(a / FULL * 2 * Math.PI) * centre.radius * 0.8];
            goalField = null; stopDist = 0;
          } else {
            holdPos = true;
            faceAngle = myTarget ? angleTo(u.x, u.y, myTarget.x, myTarget.y) : angleTo(u.x, u.y, enemySpawnTile[0] * FP, enemySpawnTile[1] * FP);
          }
        } else if (outnumbered && centreOpen && u.kind !== "scout" && dC > centre.radius) {
          // don't feed hulls into a lost centre: shoot from the edge, scout contests
          if (inFight) { holdPos = true; faceAngle = angleTo(u.x, u.y, myTarget.x, myTarget.y); }
          else { goalField = fields[centreIdx]; goalXY = [centre.x, centre.y]; stopDist = centre.radius + 4 * FP; }
        } else {
          // per-kind centre offsets: MBT screens toward enemy, APC sits back-edge, engineer mid
          let ox = centre.x, oy = centre.y;
          const aE = angleTo(centre.x, centre.y, enemySpawnTile[0] * FP, enemySpawnTile[1] * FP);
          const aO = angleTo(centre.x, centre.y, spawnTile[0] * FP, spawnTile[1] * FP);
          if (u.kind === "mbt") { ox = centre.x + Math.cos(aE / FULL * 2 * Math.PI) * centre.radius * 0.45; oy = centre.y + Math.sin(aE / FULL * 2 * Math.PI) * centre.radius * 0.45; }
          else if (u.kind === "apc") { ox = centre.x + Math.cos(aO / FULL * 2 * Math.PI) * centre.radius * 0.5; oy = centre.y + Math.sin(aO / FULL * 2 * Math.PI) * centre.radius * 0.5; }
          goalField = fields[centreIdx]; goalXY = [ox, oy]; stopDist = pushNow ? 0 : stageDist;
        }
        // scout sweep: no contacts for a while — go find the enemy at the objectives
        if (u.kind === "scout" && blindLong && centre.owner === SIDE) {
          let bf = -1, bd2 = Infinity;
          objList.forEach((ob, i) => { if (i !== centreIdx && ob.owner !== SIDE) { const d2 = dist(u.x, u.y, ob.x, ob.y); if (d2 < bd2) { bd2 = d2; bf = i; } } });
          if (bf >= 0) { goalField = fields[bf]; goalXY = [objList[bf].x, objList[bf].y]; stopDist = 0; holdPos = false; }
        }
        // scout contest: deny enemy centre scoring by standing in the radius, far side from enemy guns
        if (u.kind === "scout" && centreOpen && enemyInCentre > 0 && mineInCentre === 0 && hpFrac > 0.35) {
          let ex = centre.x, ey = centre.y;
          if (myTarget) { const a = angleTo(myTarget.x, myTarget.y, centre.x, centre.y); ex = centre.x + Math.cos(a / FULL * 2 * Math.PI) * centre.radius * 0.7; ey = centre.y + Math.sin(a / FULL * 2 * Math.PI) * centre.radius * 0.7; }
          goalField = fields[centreIdx]; goalXY = [ex, ey]; stopDist = 0; holdPos = false;
        }
      } else {
        if (inFight && u.kind !== "scout") {
          holdPos = true; faceAngle = angleTo(u.x, u.y, myTarget.x, myTarget.y);
        } else if (myTarget) {
          goalXY = [myTarget.x, myTarget.y]; stopDist = gunRange * 0.7;
        } else if (lateGame && ahead) {
          goalField = fieldOwnSpawn; stopDist = 6 * FP;
        } else {
          goalField = fieldEnemySpawn; stopDist = 10 * FP;
        }
      }

      // low-hp expensive hulls reverse away, front armour toward the enemy
      let reverseRetreat = false;
      if (!dodge && hpFrac < 0.32 && myTarget && tDist < 26 * FP && u.kind === "mbt" && centre && enemyInCentre > 0 && dist(u.x, u.y, centre.x, centre.y) <= centre.radius + 6 * FP) {
        // hurt MBT: back out of the centre fight, keep firing from the edge
        reverseRetreat = true;
        faceAngle = angleTo(u.x, u.y, myTarget.x, myTarget.y);
        goalField = null; goalXY = null; holdPos = false;
      }
      if (!dodge && hpFrac < 0.28 && myTarget && tDist < 20 * FP && (u.kind === "mbt" || u.kind === "missile" || u.kind === "artillery")) {
        reverseRetreat = true;
        faceAngle = angleTo(u.x, u.y, myTarget.x, myTarget.y);
        goalField = null; goalXY = null; holdPos = false;
      }

      if (u.blocked) st.blockedStreak = (st.blockedStreak || 0) + 1; else st.blockedStreak = 0;
      if (st.escapeUntil === undefined) st.escapeUntil = -1;
      if (st.blockedStreak >= 4 && tick > st.escapeUntil) { st.escapeUntil = tick + 10; st.escapeDir = -(st.escapeDir || 1); st.blockedStreak = 0; }
      if (o.canMove) {
        if (tick <= st.escapeUntil) {
          order.throttle = -FP;
          order.steer = clamp(Math.round((angDiff(u.heading, angleTo(u.x, u.y, spawnTile[0] * FP, spawnTile[1] * FP) + st.escapeDir * 1024) / spec.turnRate) * FP), -FP, FP);
        } else if (reverseRetreat) {
          order.steer = clamp(Math.round((angDiff(u.heading, faceAngle) / spec.turnRate) * FP), -FP, FP);
          order.throttle = -FP;
          if (u.blocked) { order.throttle = FP; order.steer = FP; }
        } else if (holdPos) {
          if (myTarget && u.reload > 6 && spec.gun.mode === "direct" && hpFrac > 0.3) {
            // strafe perpendicular while the gun reloads; halt only to shoot
            if (st.strafeDir === undefined || tick - (st.strafeSince || 0) > 46) { st.strafeDir = -(st.strafeDir || 1); st.strafeSince = tick; }
            const aS2 = angleTo(u.x, u.y, myTarget.x, myTarget.y) + st.strafeDir * 1024;
            let gx2 = u.x + Math.cos(aS2 / FULL * 2 * Math.PI) * 3 * FP, gy2 = u.y + Math.sin(aS2 / FULL * 2 * Math.PI) * 3 * FP;
            if (centre && dist(u.x, u.y, centre.x, centre.y) <= centre.radius && dist(gx2, gy2, centre.x, centre.y) > centre.radius) { gx2 = centre.x; gy2 = centre.y; }
            if (passableXY(gx2, gy2)) driveTo(order, u, gx2, gy2, spec, 0, faceAngle);
            else { order.throttle = 0; if (faceAngle !== undefined) order.steer = clamp(Math.round((angDiff(u.heading, faceAngle) / spec.turnRate) * FP), -FP, FP); }
          } else {
            order.throttle = 0;
            if (faceAngle !== undefined) order.steer = clamp(Math.round((angDiff(u.heading, faceAngle) / spec.turnRate) * FP), -FP, FP);
          }
        } else if (goalField || goalXY) {
          let gx = goalXY ? goalXY[0] : null, gy = goalXY ? goalXY[1] : null;
          if (goalField) {
            const s = fieldSteer(goalField, u.x, u.y);
            if (s) { gx = s[0]; gy = s[1]; }
            if (goalXY && dist(u.x, u.y, goalXY[0], goalXY[1]) <= stopDist) { order.throttle = 0; gx = null; }
          }
          if (gx !== null) {
            let sx = gx, sy = gy;
            let frontBlock = false;
            for (const f of units) {
              if (f.id === u.id || f.kind === "drone") continue;
              const fd = dist(u.x, u.y, f.x, f.y);
              const want = ((spec.radius || FP) + (R.units[f.kind].radius || FP)) + 0.9 * FP;
              if (fd < want && fd > 0) {
                const push = (want - fd) / FP;
                sx += (u.x - f.x) / fd * FP * (1.2 + push);
                sy += (u.y - f.y) / fd * FP * (1.2 + push);
                const rel = Math.abs(angDiff(u.heading, angleTo(u.x, u.y, f.x, f.y)));
                if (rel < 500 && fd < want * 0.85) frontBlock = true;
              }
            }
            if (!passableXY(sx, sy)) { sx = gx; sy = gy; }
            driveTo(order, u, sx, sy, spec, goalField ? 0 : stopDist, faceAngle);
            if (frontBlock && order.throttle > FP * 0.3) order.throttle = Math.round(FP * 0.3);
          }
        }
      }

      // --- weapons ---
      if (myTarget && tr) {
        const lead = (spec.gun.shellSpeed && spec.gun.shellSpeed > 0) ? (tDist / spec.gun.shellSpeed) : 0;
        const aimX = Math.round(myTarget.x + tr.vx * lead);
        const aimY = Math.round(myTarget.y + tr.vy * lead);
        if (spec.gun.mode === "direct") {
          order.aimAt = [aimX, aimY];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= spec.gun.aimTolerance * 0.45;
          const halted = Math.abs(u.speed || 0) < (spec.maxSpeed * 0.18);
          if (u.reload === 0 && aimed && tDist <= spec.gun.maxRange && (u.ammo === -1 || u.ammo > 0)) {
            if (losClear(u.x, u.y, aimX, aimY)) {
              st.losBlockSince = -1;
              if (halted || u.kind !== "mbt" || tDist < 14 * FP) order.fire = true;
            } else {
              if (st.losBlockSince < 0) st.losBlockSince = tick;
              if (tick - st.losBlockSince > 70 && o.canMove && !dodge) {
                // sidestep to clear the blocking cover, stay near current ground
                const a = angleTo(u.x, u.y, aimX, aimY) + st.orbitDir * 1024;
                const sx2 = u.x + Math.cos(a / FULL * 2 * Math.PI) * 4 * FP, sy2 = u.y + Math.sin(a / FULL * 2 * Math.PI) * 4 * FP;
                if (passableXY(sx2, sy2)) driveTo(order, u, sx2, sy2, spec, 0, undefined);
                if (tick - st.losBlockSince > 220) { st.losBlockSince = tick; st.orbitDir = -st.orbitDir; }
              }
            }
          }
        } else if (spec.gun.mode === "indirect") {
          if (u.reload === 0 && (u.ammo === -1 || u.ammo > 0)) {
            const flight = 40 + (tDist / FP);
            const px = Math.round(myTarget.x + tr.vx * flight);
            const py = Math.round(myTarget.y + tr.vy * flight);
            const pd = dist(u.x, u.y, px, py);
            let friendlyNear = false;
            for (const f of units) if (dist(f.x, f.y, px, py) < 4.5 * FP) { friendlyNear = true; break; }
            if (!friendlyNear && pd >= spec.gun.minRange && pd <= spec.gun.maxRange) order.fire = [px, py];
          }
        } else if (spec.gun.mode === "lock") {
          order.target = myTarget.id;
          const lockReq = spec.gun.lockTicks || 40;
          if (u.reload === 0 && (u.ammo === -1 || u.ammo > 0) && u.lockTarget === myTarget.id && (u.lockTicks || 0) >= lockReq && tDist >= spec.gun.minRange && tDist <= spec.gun.maxRange) {
            order.fire = true;
          }
        } else if (spec.gun.mode === "none" && spec.secondary) {
          if (u.reload2 === 0 && tDist <= spec.secondary.maxRange) order.fire = true;
        }
        if (u.kind === "engineer" && spec.secondary && u.reload2 === 0 && tDist <= spec.secondary.maxRange) {
          const dd = Math.abs(angDiff(u.heading, angleTo(u.x, u.y, myTarget.x, myTarget.y)));
          if (dd < 300) order.fire = true;
        }
      }
      if (spec.gun.mode === "lock" && myTarget && order.target === undefined) order.target = myTarget.id;

      // --- engineer abilities ---
      if (u.kind === "engineer") {
        const ch = u.charges || {};
        if (ch.mine > 0 && st.minesLaid < 3 && centre) {
          const dC = dist(u.x, u.y, centre.x, centre.y);
          if (dC < centre.radius + 3 * FP && tick < centreOpensAt + 300) { order.ability = "mine"; st.minesLaid++; }
          else if (dC < 3 * FP && st.minesLaid === 0) { order.ability = "mine"; st.minesLaid++; }
        }
        if (ch.smoke > 0 && hpFrac < 0.45 && myTarget && tDist < 16 * FP) order.ability = "smoke";
      }

      orders.push(order);
    }

    const out = { units: orders };
    if (tick - sayTick >= 400) {
      sayTick = tick;
      out.say = ahead ? "holding our points, guns ready" : behind ? "pushing to take the points back" : "MayaIron on the field";
    }
    return out;
  },
};
