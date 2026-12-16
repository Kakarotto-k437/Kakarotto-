// 恶魔轮盘 · 特效层
// 3D 举枪 / 后坐力 + 每件道具的 2D 动画；音效与 BGM 来自 audio.js。
// 所有时长都乘 PACE（节奏倍速），改一处就能整体调快调慢。

import { ITEMS } from './src/items.js';
import { sfx, setSound } from './audio.js';

export { sfx, setSound };

const q = (s) => document.querySelector(s);

/* ═══════════ 节奏 ═══════════ */

let PACE = 1;

export function setPace(p) {
  PACE = p;
  document.documentElement.style.setProperty('--pace', String(p));
}
export function getPace() { return PACE; }

export function wait(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms * PACE)));
}

/* ═══════════ 音效 / 音乐 ═══════════ */
// 合成、BGM、紧张度全部搬到了 audio.js，这里只 re-export，
// 让 app.js 与各动画处理器继续用 sfx(...) 就行。

/* ═══════════ 坐标工具 ═══════════ */

function layerEl() { return document.getElementById('fxLayer'); }

function tableRect() {
  const L = layerEl();
  return L ? L.getBoundingClientRect() : { left: 0, top: 0, width: 1, height: 1 };
}

function localOf(el) {
  const t = tableRect();
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2 - t.left, y: r.top + r.height / 2 - t.top };
}

export function seatPoint(id) {
  const el = document.querySelector(`.seat[data-id="${id}"]`);
  if (!el) return centerPoint();
  return localOf(el);
}

function chamberPoint() {
  const el = q('#chamber');
  if (!el) return centerPoint();
  const p = localOf(el);
  return { x: p.x, y: p.y };
}

export function centerPoint() {
  const t = tableRect();
  return { x: t.width / 2, y: t.height * 0.42 };
}

function gunPoint() {
  const el = q('#gunStage');
  if (!el) return centerPoint();
  return localOf(el);
}

/* ═══════════ 元素工厂 ═══════════ */

function spawn(cls, at, html = '') {
  const L = layerEl();
  if (!L) return null;
  const el = document.createElement('div');
  el.className = 'fx ' + cls;
  if (at) {
    el.style.left = at.x + 'px';
    el.style.top = at.y + 'px';
  }
  if (html) el.innerHTML = html;
  L.appendChild(el);
  return el;
}

function flyFrom(el, from, to) {
  if (!el || !from || !to) return;
  el.style.setProperty('--fx0', (from.x - to.x) + 'px');
  el.style.setProperty('--fy0', (from.y - to.y) + 'px');
}

function drop(el, after) {
  if (!el) return;
  setTimeout(() => el.remove(), Math.max(0, after * PACE));
}

function clearFx() {
  const L = layerEl();
  if (L) L.innerHTML = '';
}

/* ═══════════ 枪：3D 举枪 / 开火 ═══════════ */

const GUN_REST = 'translateZ(0px) rotate(0deg) rotateY(0deg) scale(1)';

export function resetGun(hard = false) {
  const stage = q('#gunStage');
  if (!stage) return;
  stage.classList.remove('aiming', 'squeeze');
  document.querySelectorAll('.seat.targeted').forEach((e) => e.classList.remove('targeted'));
  if (hard) {
    stage.style.transition = 'none';
    stage.style.transform = GUN_REST;
    void stage.offsetWidth;
    stage.style.transition = '';
  } else {
    stage.style.transform = GUN_REST;
  }
  const trig = q('#gunTrigger');
  if (trig) trig.classList.remove('pulling');
  const gun = q('#gun');
  if (gun) gun.classList.remove('firing');
}

/** 抬枪：把枪口在 3D 空间里转向目标座位 */
export async function aim(targetId) {
  const stage = q('#gunStage');
  const seat = document.querySelector(`.seat[data-id="${targetId}"]`);
  if (!stage || !seat) return;

  const g = stage.getBoundingClientRect();
  const s = seat.getBoundingClientRect();
  const gx = g.left + g.width / 2;
  const gy = g.top + g.height / 2;
  const sx = s.left + s.width / 2;
  const sy = s.top + s.height / 2;

  const deg = (Math.atan2(sy - gy, sx - gx) * 180) / Math.PI;
  // 枪口默认朝左（-X），所以旋转角 = 指向角 - 180
  let rot = deg - 180;
  rot = (((rot + 180) % 360) + 360) % 360 - 180;

  const self = seat.classList.contains('is-me');

  // 朝自己：枪口转向镜头，放大 + 向前推出；朝对手：缩小 + 向外倾，制造纵深
  const scale = self ? 1.18 : 0.84;
  const tilt = self ? 22 : -20;
  const depth = self ? 54 : -34;

  // 朝目标方向微微探身，左右两侧的对手也能看出枪在"指向"
  const dist = Math.hypot(sx - gx, sy - gy) || 1;
  const reach = self ? Math.min(26, dist * 0.12) : Math.min(62, dist * 0.16);
  const rx = ((sx - gx) / dist) * reach;
  const ry = ((sy - gy) / dist) * reach;

  stage.style.transform =
    `translate(${rx.toFixed(1)}px, ${ry.toFixed(1)}px) translateZ(${depth}px) ` +
    `rotate(${rot.toFixed(2)}deg) rotateY(${tilt}deg) scale(${scale})`;
  stage.classList.add('aiming');
  seat.classList.add('targeted');

  sfx('cock');
  await wait(680);
  await wait(160);
}

export function disarm() {
  const stage = q('#gunStage');
  if (!stage) return;
  stage.classList.remove('aiming', 'squeeze');
  stage.style.transform = GUN_REST;
  document.querySelectorAll('.seat.targeted').forEach((e) => e.classList.remove('targeted'));
}

/** 枪口焰 + 抛壳 */
function muzzleFlash(live) {
  const mz = q('#muzzle');
  if (!mz) return;
  mz.classList.remove('flash');
  void mz.offsetWidth;
  mz.classList.add('flash');
  if (!live) mz.classList.add('dry');
  setTimeout(() => mz.classList.remove('dry'), Math.max(120, 420 * PACE));
}

function ejectCasing() {
  const gun = q('#gun');
  if (!gun) return;
  const c = document.createElement('i');
  c.className = 'casing';
  gun.appendChild(c);
  setTimeout(() => c.remove(), Math.max(200, 900 * PACE));
}

/** 命中：震屏、座位受击、血溅、飘伤害数字 */
function impact(shot) {
  const table = q('#table');
  const seat = document.querySelector(`.seat[data-id="${shot.targetId}"]`);

  if (table) {
    table.classList.remove('shake', 'shake-hard', 'flash');
    void table.offsetWidth;
    table.classList.add(shot.self ? 'shake-hard' : 'shake');
    if (shot.dmg > 0) table.classList.add('flash');
  }
  if (seat) {
    seat.classList.remove('hit');
    void seat.offsetWidth;
    seat.classList.add('hit');
  }

  const at = shot.targetId ? seatPoint(shot.targetId) : centerPoint();
  bloodBurst(at, shot.dmg);
  floatText({ x: at.x, y: at.y - 26 }, `-${shot.dmg}`, 'dmg');

  if (shot.self) {
    document.body.classList.remove('redout');
    void document.body.offsetWidth;
    document.body.classList.add('redout');
  }
}

function shieldBlock(shot) {
  const at = shot.targetId ? seatPoint(shot.targetId) : centerPoint();
  const el = spawn('shield-hit', at, '');
  despawnLater(el, 900);
  floatText({ x: at.x, y: at.y - 26 }, '挡下', 'block');
  sfx('shield');
}

function blankPuff(shot) {
  const g = gunPoint();
  const el = spawn('puff', g, '');
  despawnLater(el, 900);
  if (shot.self) floatText({ x: g.x, y: g.y - 44 }, '空包 · 继续', 'blank');
  else floatText({ x: g.x, y: g.y - 44 }, '空响', 'blank');
}

function despawnLater(el, ms) { if (el) setTimeout(() => el.remove(), Math.max(120, ms * PACE)); }

function bloodBurst(at, dmg) {
  const n = 8 + Math.min(10, dmg * 4);
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = 26 + Math.random() * 74;
    const s = 3 + Math.random() * 7;
    const el = spawn('drop', at, '');
    el.style.setProperty('--dx', Math.cos(a) * d + 'px');
    el.style.setProperty('--dy', Math.sin(a) * d * 0.72 + 'px');
    el.style.setProperty('--ds', s + 'px');
    el.style.animationDelay = (Math.random() * 0.06) + 's';
    despawnLater(el, 1000);
  }
  const splat = spawn('splat', at, '');
  splat.style.setProperty('--rot', ((Math.random() * 360) | 0) + 'deg');
  despawnLater(splat, 2100);
}

export function floatText(at, text, kind) {
  const el = spawn('float-txt k-' + kind, { x: at.x, y: at.y }, text);
  despawnLater(el, 1600);
  return el;
}

/** 完整的一次射击表现：扣扳机 → 击发 → 命中 */
export async function fire(shot, hooks = {}) {
  const stage = q('#gunStage');
  const gun = q('#gun');
  const trig = q('#gunTrigger');

  stage && stage.classList.add('squeeze');
  if (trig) trig.classList.add('pulling');
  sfx('trigger');
  await wait(180);

  if (gun) {
    gun.classList.remove('firing');
    void gun.offsetWidth;
    gun.classList.add('firing');
  }
  muzzleFlash(shot.shell === 'live');

  const live = shot.shell === 'live';
  if (live) {
    sfx('shot');
    ejectCasing();
    setTimeout(() => sfx('shellLand'), Math.max(90, 260 * PACE));
    setTimeout(() => sfx('pump'), Math.max(180, 520 * PACE));
  } else {
    sfx('blank');
    setTimeout(() => sfx('pump'), Math.max(150, 420 * PACE));
  }

  await wait(96);
  if (hooks.onImpact) {
    try { hooks.onImpact(); } catch (e) { console.warn(e); }
  }

  if (live) {
    if (shot.absorbed) shieldBlock(shot);
    else {
      if (shot.dmg > 0) setTimeout(() => sfx('hurt'), Math.max(30, 60 * PACE));
      impact(shot);
    }
  } else {
    blankPuff(shot);
  }

  await wait(560);
  if (stage) stage.classList.remove('squeeze');
  if (trig) trig.classList.remove('pulling');
}

/* ═══════════ 道具动画 ═══════════ */

function banner(itemId, note) {
  const def = ITEMS[itemId];
  if (!def) return null;
  const t = tableRect();
  const el = spawn('fx-banner', { x: t.width / 2, y: 16 }, `
    <span class="bic">${def.icon}</span>
    <span class="btx"><b>${def.name}</b><em>${note || def.desc}</em></span>
  `);
  el.classList.add('in');
  drop(el, 2000);
  return el;
}

export async function itemUse(itemId, c) {
  banner(itemId, c.note);
  sfx('item');
  const fn = HANDLERS[itemId] || fxGeneric;
  try {
    await fn(c || {}, itemId);
  } catch (e) {
    console.warn('fx error', itemId, e);
    await wait(300);
  }
}

const HANDLERS = {
  magnifier: fxMagnifier,
  cigarette: fxCigarette,
  beer: fxBeer,
  saw: fxSaw,
  handcuffs: fxCuff,
  chain: fxCuff,
  expired: fxpills,
  inverter: fxInvert,
  adrenaline: fxSteal,
  plunder: fxSteal,
  vest: fxVest,
  scope: fxScope
};

async function fxGeneric(c, itemId) {
  const at = c.actorId ? seatPoint(c.actorId) : centerPoint();
  const el = spawn('halo', at, '');
  despawnLater(el, 900);
  await wait(700);
}

/* —— 放大镜：镜片飞向弹仓，扫出这一发 —— */
async function fxMagnifier(c) {
  const ch = chamberPoint();
  const to = { x: ch.x + 78, y: ch.y + 16 };
  const from = c.actorId ? seatPoint(c.actorId) : centerPoint();
  const el = spawn('lens-fx', to, '<div class="lens"><span class="lens-mark">?</span><i class="glint"></i></div>');
  flyFrom(el, from, to);
  el.classList.add('in');
  sfx('glass');
  await wait(600);

  el.classList.add('scanning');
  sfx('scan');
  await wait(460);

  const mark = el.querySelector('.lens-mark');
  if (mark && (c.known === 'live' || c.known === 'blank')) {
    mark.textContent = c.known === 'live' ? '实' : '空';
    el.classList.add(c.known === 'live' ? 'is-live' : 'is-blank');
    sfx('reveal');
  }
  await wait(760);

  el.classList.add('out');
  drop(el, 420);
  await wait(340);
}

/* —— 香烟：叼上、点燃、冒烟、回血 —— */
async function fxCigarette(c) {
  const at = seatPoint(c.actorId);
  const el = spawn('cig-fx', { x: at.x + 92, y: at.y - 10 }, `
    <div class="cig"><i class="ember"></i></div>
    <div class="smoke"><i></i><i></i><i></i><i></i></div>
  `);
  el.classList.add('in');
  await wait(420);
  sfx('lighter');
  el.classList.add('lit');
  await wait(760);

  const gain = Math.max(0, (c.hpAfter ?? 0) - (c.hpBefore ?? 0));
  if (gain > 0) {
    floatText({ x: at.x, y: at.y - 24 }, `+${gain}`, 'heal');
    sfx('heal');
    const halo = spawn('halo heal', at, '');
    despawnLater(halo, 1100);
  }
  await wait(520);
  el.classList.add('out');
  drop(el, 420);
  await wait(240);
}

/* —— 啤酒：灌下、退膛、弹壳跳出并亮出属性 —— */
async function fxBeer(c) {
  const ch = chamberPoint();
  const el = spawn('beer-fx', { x: ch.x + 74, y: ch.y + 10 }, '<div class="can"><i></i><i></i></div>');
  el.classList.add('in');
  sfx('canOpen');
  await wait(360);
  sfx('swallow');
  el.classList.add('glug');
  sfx('fizz');
  await wait(520);

  const shell = spawn('shell-pop', ch, '<i></i>');
  sfx('eject');
  await wait(560);

  if (c.shellBefore) {
    const live = c.shellBefore === 'live';
    const tagEl = spawn('fx-tag ' + (live ? 'live' : 'blank'), { x: ch.x + 148, y: ch.y + 8 }, live ? '实弹' : '空包');
    sfx('reveal');
    despawnLater(tagEl, 1200);
  }
  await wait(520);
  el.classList.add('out');
  drop(el, 400);
  await wait(200);
}

/* —— 锯子：横切枪管、火星四溅 —— */
async function fxSaw(c) {
  const gun = gunPoint();
  const el = spawn('saw-fx', { x: gun.x - 26, y: gun.y }, `
    <div class="blade"><i></i></div>
    <div class="sparks"><i></i><i></i><i></i><i></i><i></i><i></i></div>
  `);
  el.classList.add('in');
  sfx('saw');
  await wait(900);
  el.classList.add('cut');
  const g = q('#gun');
  if (g) {
    g.classList.add('sawing');
    setTimeout(() => g.classList.remove('sawing'), Math.max(200, 900 * PACE));
  }
  await wait(640);
  el.classList.add('out');
  drop(el, 400);
  floatText({ x: gun.x, y: gun.y - 40 }, '伤害 ×2', 'boost');
  await wait(280);
}

/* —— 手铐 / 锁链：链条飞向目标并锁上 —— */
async function fxCuff(c) {
  if (!c.targetId) return fxGeneric(c);
  const from = seatPoint(c.actorId);
  const to = seatPoint(c.targetId);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  const ang = (Math.atan2(dy, dx) * 180) / Math.PI;

  const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const el = spawn('chain-fx', mid, '<div class="links"></div>');
  el.style.setProperty('--len', len + 'px');
  el.style.transform = `translate(-50%,-50%) rotate(${ang}deg)`;
  el.classList.add('draw');
  sfx('chain');
  await wait(560);

  const ring = spawn('lock-ring', to, '<i></i><i></i>');
  despawnLater(ring, 1400);
  floatText({ x: to.x, y: to.y - 26 }, '跳过回合', 'cuff');
  sfx('chain');
  await wait(740);

  el.classList.add('out');
  drop(el, 400);
  await wait(220);
}

/* —— 过期药品：瓶中胶囊乱跳，然后见分晓 —— */
async function fxpills(c) {
  const at = seatPoint(c.actorId);
  const el = spawn('pill-fx', { x: at.x + 96, y: at.y - 6 }, `
    <div class="bottle"><i></i><i></i><i></i><i></i></div>
    <div class="cap c1"></div><div class="cap c2"></div><div class="cap c3"></div>
  `);
  el.classList.add('in');
  await wait(320);
  el.classList.add('shake');
  sfx('rattle');
  sfx('swallow');
  await wait(760);

  const gain = (c.hpAfter ?? 0) - (c.hpBefore ?? 0);
  if (gain > 0) {
    el.classList.add('good');
    floatText({ x: at.x, y: at.y - 30 }, `+${gain}`, 'heal');
    const halo = spawn('halo heal', at, '');
    despawnLater(halo, 1100);
    sfx('heal');
  } else if (gain < 0) {
    el.classList.add('bad');
    floatText({ x: at.x, y: at.y - 30 }, `${gain}`, 'dmg');
    const halo = spawn('halo bad', at, '');
    despawnLater(halo, 1100);
    sfx('hurt');
    const table = q('#table');
    if (table) {
      table.classList.remove('shake');
      void table.offsetWidth;
      table.classList.add('shake');
    }
  }
  await wait(620);
  el.classList.add('out');
  drop(el, 400);
  await wait(220);
}

/* —— 逆变器：电弧扫过，当前那一发翻转 —— */
async function fxInvert(c) {
  const ch = chamberPoint();
  const el = spawn('invert-fx', { x: ch.x + 78, y: ch.y + 6 }, `
    <div class="coil"><i></i><i></i></div>
    <div class="kick"></div>
  `);
  el.classList.add('in');
  await wait(300);
  el.classList.add('zap');
  sfx('zap');
  sfx('hum');
  await wait(360);

  const shell = q('#chamber .shell.current');
  if (shell) {
    shell.classList.add('flipping');
    const badge = document.createElement('span');
    badge.className = 'flip-badge';
    badge.textContent = '?';
    shell.appendChild(badge);
    setTimeout(() => {
      shell.classList.remove('flipping');
      if (badge.parentNode) badge.remove();
    }, Math.max(300, 1200 * PACE));
  }
  await wait(560);
  el.classList.add('out');
  drop(el, 400);
  await wait(240);
}

/* —— 肾上腺素 / 掠夺：扎向目标，把道具抢回来 —— */
async function fxSteal(c) {
  if (!c.targetId) return fxGeneric(c);
  const from = seatPoint(c.actorId);
  const to = seatPoint(c.targetId);

  const el = spawn('dart-fx', to, '<div class="dart"></div>');
  flyFrom(el, from, to);
  el.classList.add('in');
  sfx('whoosh');
  await wait(520);

  el.classList.add('hit');
  sfx('stab');
  sfx('zap');
  await wait(260);

  if (c.stolenId && ITEMS[c.stolenId]) {
    const def = ITEMS[c.stolenId];
    const chip = spawn('steal-chip', to, `<span>${def.icon}</span><b>${def.name}</b>`);
    chip.style.setProperty('--tx', (from.x - to.x) + 'px');
    chip.style.setProperty('--ty', (from.y - to.y) + 'px');
    chip.classList.add('flying');
    sfx('whoosh');
    await wait(620);
    drop(chip, 200);
    floatText({ x: from.x, y: from.y - 26 }, `+${def.name}`, 'gain');
    sfx('heal');
  } else {
    await wait(320);
  }
  el.classList.add('out');
  drop(el, 300);
  await wait(260);
}

/* —— 护心镜：护盾在身前拼合 —— */
async function fxVest(c) {
  const at = seatPoint(c.actorId);
  const el = spawn('vest-fx', at, '<div class="shield"><i></i><i></i><i></i></div>');
  el.classList.add('in');
  sfx('velcro');
  sfx('shield');
  await wait(820);
  floatText({ x: at.x, y: at.y - 26 }, '挡一发', 'block');
  await wait(420);
  el.classList.add('out');
  drop(el, 400);
  await wait(220);
}

/* —— 望远镜：拉近弹仓，照亮接下来两发 —— */
async function fxScope(c) {
  const ch = chamberPoint();
  const el = spawn('scope-fx', { x: ch.x + 92, y: ch.y + 4 }, '<div class="scope"><i class="eye l"></i><i class="eye r"></i><i class="bar"></i></div>');
  el.classList.add('in');
  sfx('lensClick');
  sfx('glass');
  await wait(620);

  const marks = (c.scope || []).slice(0, 2);
  if (marks.length) {
    marks.forEach((m, i) => {
      const live = m === 'live';
      const t = spawn('fx-tag ' + (live ? 'live' : 'blank'), { x: ch.x + 62 + i * 34, y: ch.y + 46 }, live ? '实' : '空');
      t.classList.add('pop');
      despawnLater(t, 1400);
    });
    sfx('reveal');
  }
  await wait(760);
  el.classList.add('out');
  drop(el, 400);
  await wait(220);
}

/* ═══════════ 换弹 / 轮次过场 ═══════════ */

export async function reloadFx() {
  const at = gunPoint();
  const el = spawn('reload-fx', at, '<div class="rnd"><i></i><i></i><i></i></div>');
  el.classList.add('in');
  sfx('reload');
  await wait(520);
  el.classList.add('out');
  drop(el, 400);
  sfx('pump');
  await wait(260);
}

export async function roundBanner(text, sub) {
  const el = spawn('fx-round', centerPoint(), `<b>${text}</b><em>${sub || ''}</em>`);
  el.classList.add('in');
  sfx('round');
  await wait(1250);
  el.classList.add('out');
  drop(el, 500);
  await wait(320);
}

export { clearFx };
