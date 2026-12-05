const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const server = http.createServer((req, res) => {
  // optional custom textures uploaded next to this file
  const tex = /^\/(wall|floor|crate)\.png$/.exec(req.url.split('?')[0]);
  if (tex) {
    return fs.readFile(path.join(__dirname, tex[1] + '.png'), (err, data) => {
      res.writeHead(err ? 404 : 200, { 'Content-Type': 'image/png' });
      res.end(err ? '' : data);
    });
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });

// ---------- Map: boxes are [x, z, width, depth, height] ----------
const WALLS = [
  // outer walls
  [0,-45,66,1,6],[0,45,66,1,6],[-33,0,1,91,6],[33,0,1,91,6],
  // vault room wall (z = -28): three doors
  [-29,-28,8,1,6],[-13,-28,18,1,6],[13,-28,18,1,6],[29,-28,8,1,6],
  // upper wall (z = -10)
  [-28,-10,10,1,6],[-10,-10,18,1,6],[13,-10,16,1,6],[30,-10,6,1,6],
  // lower wall (z = 10)
  [-30,10,6,1,6],[-13,10,20,1,6],[10,10,18,1,6],[28,10,10,1,6],
  // start room wall (z = 29)
  [-24,29,18,1,6],[-7,29,8,1,6],[7,29,8,1,6],[24,29,18,1,6],
  // side room dividers
  [-11,-19,1,10,6],[11,-19,1,10,6],[0,3,1,6,6],[-16,20,1,10,6],[16,20,1,10,6],
  // crates
  [-24,20,3,3,2],[24,20,3,3,2],[-6,19,4,2,2],[7,23,2,2,3],[-20,0,2,5,3],[20,0,2,5,3],[-9,1,3,3,2],[9,-3,3,3,2],
  [0,-19,5,2,2],[-23,-19,3,3,3],[23,-19,3,3,3],[-7,-37,2,2,2],[7,-37,2,2,2],[-22,-37,4,4,3],[22,-37,4,4,3],[-24,37,3,3,2],[24,37,3,3,2]
];
const GEM = { x: 0, z: -40 };
const EXIT = { x: 0, z: 40, r: 3 };
const THIEF_SPAWN = { x: 0, z: 41 };
const DEF_SPAWN = { x: 6, z: -41 };
const COST = { laser: 2, camera: 2, turret: 4 };
const BUDGET = 24;
const SETUP_TIME = 60, HEIST_TIME = 180;
const COOLDOWN = { smoke: 15, invis: 25, shrink: 20 };
const rooms = new Map();

const num = v => (Number.isFinite(v) ? v : 0);
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const send = (p, m) => { if (p && p.ws.readyState === 1) p.ws.send(JSON.stringify(m)); };
const all = (r, m) => r.players.forEach(p => send(p, m));

// ---------- Line of sight ----------
function rayBox(o, d, box) {
  const [x, z, w, dp, h] = box;
  const min = [x - w / 2, 0, z - dp / 2], max = [x + w / 2, h, z + dp / 2];
  let t0 = 0, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) { if (o[i] < min[i] || o[i] > max[i]) return Infinity; continue; }
    let a = (min[i] - o[i]) / d[i], b = (max[i] - o[i]) / d[i];
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return Infinity;
  }
  return t0;
}
function smokeBlocks(r, a, b) {
  return r.smokes.some(s => {
    const v = [b[0]-a[0], b[1]-a[1], b[2]-a[2]], w = [s.x-a[0], 1.2-a[1], s.z-a[2]];
    const t = Math.max(0, Math.min(1, (v[0]*w[0]+v[1]*w[1]+v[2]*w[2]) / (v[0]*v[0]+v[1]*v[1]+v[2]*v[2] || 1)));
    return Math.hypot(w[0]-v[0]*t, w[1]-v[1]*t, w[2]-v[2]*t) < 3.2;
  });
}
function canSee(r, from, to) {
  const d = [to[0]-from[0], to[1]-from[1], to[2]-from[2]];
  if (WALLS.some(w => rayBox(from, d, w) < 1)) return false;
  return !smokeBlocks(r, from, to);
}

// ---------- Rounds ----------
function startRound(r) {
  r.phase = 'setup'; r.time = SETUP_TIME; r.devices = []; r.smokes = []; r.money = BUDGET;
  r.players.forEach(p => {
    const s = p.role === 'thief' ? THIEF_SPAWN : DEF_SPAWN;
    Object.assign(p, { x: s.x, y: 0, z: s.z, yaw: p.role === 'thief' ? 0 : Math.PI, hp: 100,
      invis: 0, shrink: 0, revealed: 0, gem: false, cd: {}, ammo: 8, reload: 0, nextShot: 0, last: Date.now() });
    send(p, { t: 'start', role: p.role, walls: WALLS, gem: GEM, exit: EXIT, x: p.x, z: p.z, yaw: p.yaw, score: p.score, cost: COST });
  });
}
function endRound(r, winner, why) {
  r.phase = 'over'; r.time = 8;
  r.players.forEach(p => { if (p.role === winner) p.score++; });
  r.players.forEach(p => send(p, { t: 'over', won: p.role === winner, why, score: p.score }));
}
function hurt(r, thief, amount, why) {
  if (r.phase !== 'heist') return;
  thief.hp = Math.max(0, thief.hp - amount);
  send(thief, { t: 'hurt' });
  if (thief.hp === 0) endRound(r, 'defender', why);
}

// ---------- Messages ----------
function handle(p, m) {
  if (m.t === 'join' && !p.room) {
    const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'HEIST';
    let r = rooms.get(code);
    if (!r) rooms.set(code, r = { code, players: [], phase: 'wait', devices: [], smokes: [], time: 0 });
    if (r.players.length >= 2) return send(p, { t: 'full' });
    p.room = r; p.score = 0;
    p.role = r.players[0] && r.players[0].role === 'defender' ? 'thief' : 'defender';
    r.players.push(p);
    if (r.players.length === 2) startRound(r); else send(p, { t: 'wait', code });
    return;
  }
  const r = p.room;
  if (!r || r.phase === 'wait' || r.phase === 'over') return;
  const thief = r.players.find(q => q.role === 'thief');

  if (m.t === 'move') {
    if (p.role === 'thief' && r.phase === 'setup') return;
    const now = Date.now(), max = 14 * Math.min(0.5, (now - p.last) / 1000) + 0.6;
    p.last = now;
    const x = num(m.x), z = num(m.z), d = Math.hypot(x - p.x, z - p.z);
    const k = d > max ? max / d : 1;
    const nx = p.x + (x - p.x) * k, nz = p.z + (z - p.z) * k;
    const inside = WALLS.some(([wx, wz, w, dp, h]) => num(m.y) < h - 0.1 && Math.abs(nx - wx) < w / 2 && Math.abs(nz - wz) < dp / 2);
    if (!inside) { p.x = nx; p.z = nz; }
    p.y = Math.max(0, Math.min(3, num(m.y))); p.yaw = num(m.yaw); p.pitch = num(m.pitch);
  }
  if (m.t === 'place' && p.role === 'defender' && r.phase === 'setup' && Object.hasOwn(COST, m.kind)) {
    const d = { kind: m.kind, x: num(m.x), z: num(m.z), yaw: num(m.yaw), cool: 0 };
    if (r.money < COST[m.kind] || Math.abs(d.x) > 32 || Math.abs(d.z) > 44) return;
    if (dist(d, THIEF_SPAWN) < 11) return send(p, { t: 'msg', text: 'Too close to the thief start room' });
    r.money -= COST[m.kind]; r.devices.push(d);
  }
  if (m.t === 'ready' && p.role === 'defender' && r.phase === 'setup') r.time = 0;
  if (m.t === 'ability' && p.role === 'thief' && r.phase === 'heist' && Object.hasOwn(COOLDOWN, m.kind)) {
    if (p.cd[m.kind] > 0) return;
    p.cd[m.kind] = COOLDOWN[m.kind];
    if (m.kind === 'smoke') r.smokes.push({ x: p.x - Math.sin(p.yaw) * 4, z: p.z - Math.cos(p.yaw) * 4, life: 8 });
    if (m.kind === 'invis') p.invis = 6;
    if (m.kind === 'shrink') p.shrink = 8;
  }
  if (m.t === 'shoot' && p.role === 'defender' && r.phase === 'heist') {
    const now = Date.now();
    if (p.reload > 0 || p.ammo <= 0 || now < p.nextShot) return;
    p.nextShot = now + 350; p.ammo--;
    if (p.ammo === 0) p.reload = 2;
    const cp = Math.cos(num(p.pitch));
    const dir = [-Math.sin(p.yaw) * cp, Math.sin(num(p.pitch)), -Math.cos(p.yaw) * cp];
    const o = [p.x, p.y + 1.6, p.z];
    const size = thief.shrink > 0 ? 0.35 : 1;
    const tt = rayBox(o, dir, [thief.x, thief.z, 0.9 * size, 0.9 * size, thief.y + 1.9 * size]);
    const wall = Math.min(60, ...WALLS.map(w => rayBox(o, dir, w)));
    const hit = tt < wall;
    const len = Math.min(tt, wall);
    all(r, { t: 'tracer', a: o, b: o.map((v, i) => v + dir[i] * len) });
    if (hit) { send(p, { t: 'hitmark' }); hurt(r, thief, 25, 'The thief was shot'); }
  }
}

// ---------- Game loop ----------
function tick(r, dt) {
  const thief = r.players.find(p => p.role === 'thief');
  const def = r.players.find(p => p.role === 'defender');
  r.time -= dt;
  if (r.phase === 'setup' && r.time <= 0) { r.phase = 'heist'; r.time = HEIST_TIME; thief.last = Date.now(); }
  else if (r.phase === 'over' && r.time <= 0) {
    r.players.forEach(p => { p.role = p.role === 'thief' ? 'defender' : 'thief'; });
    return startRound(r);
  } else if (r.phase === 'heist') {
    for (const k in thief.cd) thief.cd[k] = Math.max(0, thief.cd[k] - dt);
    for (const k of ['invis', 'shrink', 'revealed']) thief[k] = Math.max(0, thief[k] - dt);
    if (def.reload > 0) { def.reload -= dt; if (def.reload <= 0) def.ammo = 8; }
    r.smokes = r.smokes.filter(s => (s.life -= dt) > 0);
    const small = thief.shrink > 0;
    const body = [thief.x, thief.y + (small ? 0.3 : 1.1), thief.z];
    for (const d of r.devices) {
      d.cool = Math.max(0, d.cool - dt); d.active = false;
      const dx = thief.x - d.x, dz = thief.z - d.z;
      const fx = -Math.sin(d.yaw), fz = -Math.cos(d.yaw);
      if (d.kind === 'laser') {
        // beam is 6 wide, 0.9 high: jump over it or shrink under it
        const across = Math.abs(dx * -fz + dz * fx), through = Math.abs(dx * fx + dz * fz);
        if (across < 3 && through < 0.45 && thief.y < 1 && !small && d.cool === 0) {
          d.cool = 3; thief.revealed = 5;
          send(def, { t: 'msg', text: 'ALARM! Laser tripped' });
          hurt(r, thief, 15, 'The lasers got the thief');
        }
      } else {
        const range = d.kind === 'camera' ? 16 : 12;
        const flat = Math.hypot(dx, dz);
        const inCone = flat < range && (dx * fx + dz * fz) / (flat || 1) > 0.76;
        if (inCone && thief.invis === 0 && canSee(r, [d.x, 3, d.z], body)) {
          d.active = true;
          if (d.kind === 'camera') thief.revealed = Math.max(thief.revealed, 1.5);
          else if (d.cool === 0) {
            d.cool = 0.9;
            all(r, { t: 'tracer', a: [d.x, 1.4, d.z], b: body });
            hurt(r, thief, small ? 4 : 8, 'A turret got the thief');
          }
        }
      }
      if (r.phase !== 'heist') return;
    }
    if (!thief.gem && dist(thief, GEM) < 1.5) { thief.gem = true; all(r, { t: 'msg', text: 'The gem has been taken!' }); }
    if (thief.gem && dist(thief, EXIT) < EXIT.r) return endRound(r, 'thief', 'The thief escaped with the gem');
    if (r.time <= 0) return endRound(r, 'defender', 'Time ran out');
  }
  // Each player only receives what their role is allowed to know
  for (const p of r.players) {
    const other = p === thief ? def : thief;
    let enemy = null;
    if (r.phase !== 'setup') {
      const visible = other === def || (thief.invis === 0 &&
        (thief.revealed > 0 || canSee(r, [def.x, def.y + 1.6, def.z], [thief.x, thief.y + (thief.shrink > 0 ? 0.3 : 1.1), thief.z])));
      if (visible) enemy = { x: other.x, y: other.y, z: other.z, yaw: other.yaw,
        small: other.shrink > 0, marked: other === thief && thief.revealed > 0 };
    }
    send(p, { t: 'state', phase: r.phase, time: Math.ceil(r.time), enemy, hp: thief.hp, gem: thief.gem,
      devices: p === def || r.phase !== 'setup' ? r.devices.map(d => ({ kind: d.kind, x: d.x, z: d.z, yaw: d.yaw, active: !!d.active })) : [],
      smokes: r.smokes.map(s => ({ x: s.x, z: s.z })), money: p === def ? r.money : 0,
      ammo: p === def ? p.ammo : 0, cd: p === thief ? p.cd : {},
      invis: p === thief ? thief.invis : 0, shrink: thief === p ? thief.shrink : 0, marked: p === thief && thief.revealed > 0 });
  }
}
setInterval(() => rooms.forEach(r => { if (r.phase !== 'wait') tick(r, 0.05); }), 50);

wss.on('connection', ws => {
  const p = { ws, room: null };
  ws.on('message', data => { try { const m = JSON.parse(data); if (m) handle(p, m); } catch (e) { console.error(e.message); } });
  ws.on('close', () => {
    const r = p.room;
    if (!r) return;
    r.players = r.players.filter(q => q !== p);
    if (!r.players.length) return rooms.delete(r.code);
    r.phase = 'wait'; r.players[0].score = 0;
    send(r.players[0], { t: 'wait', code: r.code, left: true });
  });
});
server.listen(PORT, () => console.log('Heist running on port ' + PORT));
