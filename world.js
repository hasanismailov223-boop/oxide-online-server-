'use strict';
// ISMAILOV OXIDE — серверный мир: животные/рейдеры и бочки. Сервер — единственный источник состояния.
// Все игроки получают одни и те же позиции; клиент только рисует и интерполирует.
const fs = require('fs');
const path = require('path');

const ANI = {
  bear: { beh: 'neutral', hp: 150, spd: 3.8, dmg: 14, aggro: 24 },
  boar: { beh: 'hostile', hp: 70, spd: 3.6, dmg: 9, aggro: 24 },
  wolf: { beh: 'hostile', hp: 60, spd: 5.4, dmg: 8, aggro: 26 },
  stag: { beh: 'flee', hp: 70, spd: 4.8, fr: 20 },
  fox: { beh: 'flee', hp: 30, spd: 5.2, fr: 16 },
  rabbit: { beh: 'flee', hp: 15, spd: 4.6, fr: 9 },
  horse: { beh: 'flee', hp: 110, spd: 6.2, fr: 11 },
  chicken: { beh: 'flee', hp: 10, spd: 3.8, fr: 7 },
  goat: { beh: 'flee', hp: 50, spd: 5.6, fr: 15 },
  moose: { beh: 'neutral', hp: 200, spd: 4.2, dmg: 18, aggro: 24 },
  lynx: { beh: 'hostile', hp: 45, spd: 6.2, dmg: 7, aggro: 22 },
  raider: { beh: 'raider', hp: 90, spd: 3.4 }
};
// ВАЖНО: порядок и состав совпадают со SPAWNS в клиенте — индекс = id животного.
const SPAWNS = [[92,-105,'raider'],[-118,-88,'raider'],[105,112,'raider'],[125,-35,'bear'],[-72,-70,'bear'],[60,88,'bear'],[-150,20,'bear'],[150,55,'bear'],[-20,150,'bear'],[-110,75,'boar'],[80,-150,'boar'],[-60,120,'boar'],[35,-132,'stag'],[-120,-30,'stag'],[110,30,'stag'],[-40,-120,'stag'],[-95,-95,'wolf'],[-90,-90,'wolf'],[100,-80,'wolf'],[105,-85,'wolf'],[55,55,'fox'],[-50,60,'fox'],[130,100,'fox'],[-100,-20,'fox'],[20,-90,'fox'],[30,40,'rabbit'],[-35,35,'rabbit'],[60,-30,'rabbit'],[-60,-40,'rabbit'],[90,40,'rabbit'],[-80,70,'rabbit'],[10,90,'rabbit'],[-20,-70,'rabbit'],[-45,100,'horse'],[70,-60,'horse'],[140,-90,'horse'],[20,60,'chicken'],[22,63,'chicken'],[18,58,'chicken'],[-70,55,'chicken'],[-72,57,'chicken'],[100,70,'chicken'],[-135,-60,'goat'],[-130,-65,'goat'],[145,-20,'goat'],[150,-25,'goat'],[-130,40,'moose'],[135,75,'moose'],[-100,130,'lynx'],[120,-125,'lynx']];
const CFG = {
  respawnAnimalMs: Number(process.env.ANIMAL_RESPAWN_MS || 90000),
  respawnBarrelMs: Number(process.env.BARREL_RESPAWN_MS || 150000),
  barrelCount: 34,
  barrelHp: 40,
  maxHit: 130,              // максимум урона за одно попадание, принимаемый от клиента
  maxHitDist: 260,          // дальше этого расстояния попадания отвергаются
  world: 215
};
const LT = [['scrap',3,[4,9]],['wood',3,[15,30]],['metal',2,[10,25]],['stone',1,[10,25]],['sulfur',1,[8,18]],['ammo',2,[10,24]],['med',1,[1,1]],['water',2,[1,1]],['meat',1,[1,2]],['arrow',1,[5,10]]];
function rollLoot() {
  const out = [], tw = LT.reduce((a, l) => a + l[1], 0);
  for (let k = 0; k < 2; k++) {
    let r = Math.random() * tw, l = LT[0];
    for (const q of LT) { r -= q[1]; if (r <= 0) { l = q; break; } }
    out.push([l[0], l[2][0] + ((Math.random() * (l[2][1] - l[2][0] + 1)) | 0)]);
  }
  return out;
}

const animals = SPAWNS.map((s, id) => {
  const A = ANI[s[2]];
  return { id, k: s[2], x: s[0], z: s[1], hp: A.hp, mx: A.hp, home: [s[0], s[1]], yaw: 0, ang: 0, wd: Math.random() * 3, wx: 0, wz: 0, mv: 0, moving: 0, touch: 0, warned: 0, cd: 1, dead: false, respawnAt: 0, sent: '' };
});
const bars = Array.from({ length: CFG.barrelCount }, () => ({ s: 0, hp: CFG.barrelHp, until: 0 }));   // s: 0 целая, 1 обыскана, 2 разбита

const r2 = v => Math.round(v * 100) / 100;
const pack = a => [a.id, r2(a.x), r2(a.z), r2(a.yaw), a.dead ? 0 : Math.max(1, Math.round(a.hp)), (a.moving ? 1 : 0) | (a.ang > 0 ? 2 : 0)];
const snapshot = () => animals.filter(a => !a.dead).map(pack);
const barSnapshot = () => bars.map(b => b.s);

// ---------- сохранение ----------
let dirty = false;
function load(file) {
  try {
    const w = JSON.parse(fs.readFileSync(file, 'utf8'));
    (w.animals || []).forEach(o => { const a = animals[o.id]; if (!a) return; a.hp = Math.min(a.mx, +o.hp || a.mx); a.x = o.x; a.z = o.z; a.dead = !!o.dead; a.respawnAt = o.respawnAt || 0; });
    (w.bars || []).forEach((o, i) => { if (bars[i]) { bars[i].s = o.s | 0; bars[i].until = o.until || 0; } });
    console.log('world restored from', file);
  } catch (e) { /* первый запуск */ }
}
function save(file) {
  if (!dirty) return; dirty = false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify({ animals: animals.map(a => ({ id: a.id, x: r2(a.x), z: r2(a.z), hp: a.hp, dead: a.dead, respawnAt: a.respawnAt })), bars }));
    fs.renameSync(file + '.tmp', file);
  } catch (e) { /* диск только для чтения */ }
}

// ---------- ИИ ----------
function tick(dt, now, players, ev) {
  // респавн
  for (const a of animals) if (a.dead && now >= a.respawnAt) {
    a.dead = false; a.hp = a.mx; a.x = a.home[0]; a.z = a.home[1]; a.ang = 0; a.sent = ''; dirty = true;
    ev.push({ t: 'aSp', a: pack(a), k: a.k });
  }
  bars.forEach((b, i) => { if (b.s !== 0 && now >= b.until) { b.s = 0; b.hp = CFG.barrelHp; dirty = true; ev.push({ t: 'bs', i, s: 0 }); } });
  if (!players.length) return;
  for (const a of animals) {
    if (a.dead) continue;
    const A = ANI[a.k];
    let np = null, d = Infinity;
    for (const p of players) { const dd = Math.hypot(p.x - a.x, p.z - a.z); if (dd < d) { d = dd; np = p; } }
    a.cd -= dt;
    const ex = np.x - a.x, ez = np.z - a.z;
    let moving = 0;
    const step = (ux, uz, s) => { a.x = Math.max(-CFG.world, Math.min(CFG.world, a.x + ux * s)); a.z = Math.max(-CFG.world, Math.min(CFG.world, a.z + uz * s)); };
    if (A.beh === 'raider') {
      if (d < 38 && d > 7) { step(ex / d, ez / d, A.spd * dt); a.yaw = Math.atan2(ex, ez); moving = 1; }
      if (d < 13 && d > 7 && a.cd <= 0) { a.cd = 2.2; ev.push({ t: 'aHurt', to: np.id, dmg: Math.random() < 0.35 ? 5 : 0, v: Math.max(0.1, 1 - d / 13), k: a.k }); }
    } else {
      const host = A.beh === 'hostile', flee = A.beh === 'flee', neut = A.beh === 'neutral';
      if (a.ang > 0) a.ang -= dt * (d > 40 ? 3 : 1);
      const chase = host ? d < A.aggro : (neut && a.ang > 0), run = flee && (d < A.fr || a.ang > 0);
      if (chase && d > 1.8) { step(ex / d, ez / d, A.spd * dt); a.yaw = Math.atan2(ex, ez); moving = 1; }
      else if (run) { step(-ex / d, -ez / d, A.spd * dt); a.yaw = Math.atan2(-ex, -ez); moving = 1; }
      else if (!chase) {
        a.wd -= dt;
        if (a.wd <= 0) {
          a.wd = 3 + Math.random() * 5;
          if (Math.random() < 0.6) {
            let ang = Math.random() * 6.283; const hx = a.home[0] - a.x, hz = a.home[1] - a.z;
            if (Math.hypot(hx, hz) > 26) ang = Math.atan2(hz, hx);
            a.wx = Math.cos(ang); a.wz = Math.sin(ang); a.mv = 1;
          } else a.mv = 0;
        }
        if (a.mv) { step(a.wx, a.wz, A.spd * 0.22 * dt); a.yaw = Math.atan2(a.wx, a.wz); moving = 1; }
        if (neut) {
          if (d < 1.8) { a.touch += dt; if (a.touch > 0.3) a.ang = 22; } else a.touch = Math.max(0, a.touch - dt);
          if (d < 7 && !a.warned) { a.warned = 1; ev.push({ t: 'aWarn', to: np.id, k: a.k }); } else if (d > 11) a.warned = 0;
        }
      }
      if (chase && A.dmg && d < 2.5 && a.cd <= 0) { a.cd = 1.2; ev.push({ t: 'aHurt', to: np.id, dmg: A.dmg, k: a.k }); }
    }
    a.moving = moving;
  }
}
// изменённые за тик записи (для рассылки)
function deltas() {
  const out = [];
  for (const a of animals) {
    if (a.dead) continue;
    const key = r2(a.x) + '|' + r2(a.z) + '|' + r2(a.yaw) + '|' + Math.round(a.hp) + '|' + a.moving + '|' + (a.ang > 0 ? 1 : 0);
    if (key !== a.sent) { a.sent = key; out.push(pack(a)); }
  }
  return out;
}

// ---------- действия игроков ----------
function hitAnimal(p, id, dmg, now, ev) {
  const a = animals[id | 0];
  if (!a || a.dead || !Number.isFinite(dmg) || dmg <= 0) return;
  if (Math.hypot(p.x - a.x, p.z - a.z) > CFG.maxHitDist) return;
  dmg = Math.min(CFG.maxHit, dmg);
  a.hp -= dmg; a.ang = 22; dirty = true;
  if (a.hp <= 0) { a.hp = 0; a.dead = true; a.respawnAt = now + CFG.respawnAnimalMs; ev.push({ t: 'aDie', id: a.id, by: p.id, k: a.k }); }
}
function barAction(p, i, act, dmg, now, ev) {
  const b = bars[i | 0]; if (!b) return null;
  i = i | 0;
  if (act === 'open') {
    if (b.s !== 0) return null;
    b.s = 1; b.until = now + CFG.respawnBarrelMs; dirty = true; ev.push({ t: 'bs', i, s: 1 });
    return rollLoot();
  }
  if (act === 'dmg') {
    if (b.s === 2 || !Number.isFinite(dmg) || dmg <= 0) return null;
    b.hp -= Math.min(CFG.maxHit, dmg);
    if (b.hp > 0) return null;
    const loot = b.s === 0 ? rollLoot() : null;
    b.s = 2; b.until = now + CFG.respawnBarrelMs; dirty = true; ev.push({ t: 'bs', i, s: 2 });
    return loot;
  }
  return null;
}
module.exports = { CFG, animals, bars, snapshot, barSnapshot, tick, deltas, hitAnimal, barAction, load, save, isDirty: () => dirty, markDirty: () => { dirty = true; } };
