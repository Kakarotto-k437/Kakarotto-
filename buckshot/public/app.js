// 恶魔轮盘 · 客户端
import { createMatch, callCoin, shoot, useItem, viewFor, currentPlayer, alivePlayers, PVE_ROUNDS } from './src/engine.js';
import { ITEMS, POOLS } from './src/items.js';
import { aiStep } from './src/ai.js';
import {
  sfx, setSound, setPace, wait,
  aim, fire, disarm, resetGun, itemUse, clearFx, roundBanner
} from './fx.js';
import { initAudio, startMusic, stopMusic, setTension, moodFor, audioState, setMusicEnabled } from './audio.js';

/* ═══════════ 全局状态 ═══════════ */

const S = {
  mode: null,           // 'pve' | 'mp'
  pve: null,            // 引擎状态（单机）
  view: null,           // 当前渲染用的视图
  myId: null,           // 联机时的玩家 id
  screen: 'menu',
  busy: false,          // AI 行动中
  lock: false,          // 动画播放中（锁输入）
  sounds: true,
  music: true,
  pace: 1,
  room: null,
  roomCode: null,
  ws: null,
  logSeen: 0,
  aiToken: 0,
  remoteBusy: false,
  lastHp: null,         // 上一帧自己的血量（用来抓"掉到 1 血"那一下）
  endPlayed: false,     // 结算音效只放一次
  endOpen: false,       // 结算面板是否已弹出（防止重复开/被旧帧关掉）
  lastAgain: 0,         // 连点「再来一局」去抖
  gen: 0,               // 每开一局 / 每退出一次 +1，旧的异步收尾据此作废
  actSeq: 0,
  act: null,            // 正在进行的动作 { kind, token, gen }
  pick: false,          // 选目标 / 选道具弹层开着
  mpSent: null,         // 联机：动作已发出、等服务器回视图的时间戳
  lastStart: 0,         // 上次开局时间（防止连点「开始」开出两局）
  makingRoom: false     // 建/进房请求在途
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// 设备标识：手机切后台 / 杀掉页面再进来时，服务端靠它认回原来的座位，
// 而不是再排一个人（这是"关掉链接后玩家还占位"的另一半解药）。
const CID = (() => {
  try {
    let v = localStorage.getItem('dl.cid');
    if (!v) {
      v = 'c' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
      localStorage.setItem('dl.cid', v);
    }
    return v;
  } catch (_) {
    return 'c' + Math.random().toString(36).slice(2, 12);
  }
})();

/* ═══════════ 动作闸门 ═══════════ */
// 所有会改状态的操作都要先拿到令牌：同一时间只允许一个动作在演。
// 连点、动画途中退出、重开局都不会再出现「一次点击两次动作」。
// token 让老的异步流程在收尾时失效，不会把新动作的锁抢掉。

function actBusy() {
  return S.lock || S.busy || S.pick;
}

function beginAct(kind) {
  if (actBusy()) return 0;
  const token = ++S.actSeq;
  S.act = { kind, token, gen: S.gen };
  S.lock = true;
  refreshControls();
  return token;
}

/** 这个动作是否还是"当前那一个"（没被新动作顶掉、也没换局） */
function actAlive(token) {
  return !!(S.act && S.act.token === token && S.act.gen === S.gen);
}

function endAct(token) {
  // 只有"还是我那一个动作"才允许放锁；换局或被新动作接管后一律不动
  if (!S.act || S.act.token !== token) return;
  S.act = null;
  S.lock = false;
  refreshControls();
  settleEnd();
}

/** 换局 / 退出：作废所有在途动作 */
function resetActions() {
  S.gen++;
  S.act = null;
  S.actSeq++;
  S.pick = false;
  S.mpSent = null;
  S.lock = false;
  S.busy = false;
  pickerResolve = null;
  closeOverlay('#targetOverlay');
  clearCoinTimers();
  S.endOpen = false;
  clearEndRetry();
}

/* ═══════════ 硬币流程用的定时器（可取消） ═══════════ */

let coinTimers = [];
function coinLater(fn, ms) {
  const id = setTimeout(fn, ms);
  coinTimers.push(id);
  return id;
}
function clearCoinTimers() {
  coinTimers.forEach((id) => clearTimeout(id));
  coinTimers = [];
}

/* ═══════════ 音效（实现在 fx.js，这里只管开关） ═══════════ */

/* ═══════════ 界面切换 ═══════════ */

function showScreen(name) {
  S.screen = name;
  $$('.screen').forEach((el) => el.classList.remove('active'));
  const map = { menu: '#scr-menu', lobby: '#scr-lobby', table: '#scr-table' };
  const el = $(map[name]);
  if (el) el.classList.add('active');

  // 菜单/大厅是低沉的环境音，牌桌换成有钟摆与心跳的正片
  if (name === 'table') startMusic('table');
  else startMusic('menu');
}

function openOverlay(sel) { $(sel).classList.add('open'); }
function closeOverlay(sel) { $(sel).classList.remove('open'); }

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ═══════════ 单机开局 ═══════════ */

function startPve() {
  // 连点「开始游戏 / 再来一局」时只认第一次，避免同时开出两局
  const now = Date.now();
  if (now - S.lastStart < 400) return;
  S.lastStart = now;

  resetActions();
  S.mode = 'pve';
  S.myId = 'me';
  S.logSeen = 0;
  S.aiToken++;
  S.lastHp = null;
  S.endPlayed = false;
  clearFx();
  resetGun(true);
  S.pve = createMatch({
    mode: 'pve',
    players: [
      { id: 'me', name: '你' },
      { id: 'ai', name: '庄家', isAI: true }
    ],
    seed: (Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0
  });
  closeOverlay('#endOverlay');
  showScreen('table');
  render();
  openCoin();
}

/* ─── 硬币 ─── */

function openCoin() {
  clearCoinTimers();          // 上一局的硬币定时器不许再动这一局
  const c = $('#coin3d');
  c.style.transition = 'none';
  c.style.transform = 'rotateY(0deg)';
  $('#coinPick').hidden = false;
  $('#coinPick').style.display = 'flex';
  $('#coinResult').textContent = '';
  openOverlay('#coinOverlay');
}

function doCoin(side) {
  const st = S.pve;
  if (!st || st.phase !== 'coin') return;
  const gen = S.gen;
  const res = callCoin(st, 'me', side);
  if (res.ok === false) return;

  $('#coinPick').style.display = 'none';
  const c = $('#coin3d');
  c.style.transition = 'transform 1.1s cubic-bezier(.3,.8,.3,1)';
  const spins = 4 + Math.floor(Math.random() * 2);
  const target = spins * 360 + (res.coin.result === 'tails' ? 180 : 0);
  requestAnimationFrame(() => { c.style.transform = `rotateY(${target}deg)`; });
  sfx('coin');

  coinLater(() => {
    if (gen !== S.gen || S.pve !== st) return;
    $('#coinResult').textContent =
      `${res.coin.result === 'heads' ? '正面' : '反面'} —— ${res.coin.won ? '你猜对了，你先手' : '猜错了，庄家先手'}`;
  }, 1100);

  coinLater(async () => {
    if (gen !== S.gen || S.pve !== st) return;
    closeOverlay('#coinOverlay');
    render();
    await roundBanner(`第 ${S.pve.round} 轮`, `弹仓 ${S.pve.shells.length} 发 · 你 ${S.pve.players[0].hp} 血 / 庄家 ${S.pve.players[1].hp} 血`);
    if (gen !== S.gen || S.pve !== st) return;
    aiTurn();
  }, 2200);
}

/* ─── AI 回合（放慢、逐步演出） ─── */

async function aiTurn() {
  const st = S.pve;
  if (!st || st.phase !== 'playing' || S.busy) return;
  const first = currentPlayer(st);
  if (!first || !first.isAI) return;

  const gen = S.gen;
  const token = ++S.aiToken;
  S.busy = true;
  S.lock = true;
  refreshControls();

  try {
    for (let step = 0; step < 18; step++) {
      if (token !== S.aiToken || gen !== S.gen || !S.pve || S.pve.phase !== 'playing') break;
      const cur = currentPlayer(S.pve);
      if (!cur || !cur.isAI) break;

      setTurnHint(`${cur.name} 正在思考…`);
      await wait(820 + Math.random() * 420);
      if (token !== S.aiToken || gen !== S.gen || !S.pve || S.pve.phase !== 'playing') break;
      if (currentPlayer(S.pve) !== cur) break;

      const foes = alivePlayers(S.pve).filter((p) => p.id !== cur.id);
      if (!foes.length) break;

      const act = aiStep(S.pve, levelForRound(S.pve.round));
      const turnBefore = currentPlayer(S.pve) && currentPlayer(S.pve).id;

      if (act && act.type === 'use') {
        const before = snap(S.pve, cur.id, act.opts && act.opts.targetId);
        const res = useItem(S.pve, cur.id, act.itemId, act.opts || {});
        if (!res || res.ok === false) {
          await aiShoot(cur, foes[0].id, token);
        } else {
          setTurnHint(`${cur.name} 使用了「${ITEMS[act.itemId].name}」`);
          await itemUse(act.itemId, ctxFor(S.pve, cur.id, act.opts && act.opts.targetId, before));
          render();
          await wait(220);
        }
      } else {
        const targetId = (act && act.type === 'shoot') ? act.targetId : foes[0].id;
        await aiShoot(cur, targetId, token);
      }

      if (token !== S.aiToken || gen !== S.gen || !S.pve) break;
      if (S.pve.phase !== 'playing') break;
      const nowTurn = currentPlayer(S.pve) && currentPlayer(S.pve).id;
      if (nowTurn !== turnBefore) {
        // 回合已经交出去了，检查是否交给另一个 AI（多人托管场景不适用单机）
        if (nowTurn === cur.id) continue;
        break;
      }
      await wait(200);
    }
  } catch (e) {
    // AI 演出中途出错不该让整局卡死：记一笔，把控制权还回去
    console.warn('AI 回合异常', e);
  } finally {
    if (token === S.aiToken && gen === S.gen) {
      S.busy = false;
      S.lock = false;
      refreshControls();
      settleEnd();
    }
  }
}

async function aiShoot(cur, targetId, token) {
  const gen = S.gen;
  setTurnHint(`${cur.name} 举起了枪…`);
  await aim(targetId);
  if (token !== S.aiToken || gen !== S.gen || !S.pve || S.pve.phase !== 'playing') { disarm(); return; }
  if (currentPlayer(S.pve) !== cur) { disarm(); return; }

  const res = shoot(S.pve, cur.id, targetId);
  if (res && res.ok === false) { disarm(); return; }

  await fire(S.pve.lastShot, { onImpact: () => render() });
  render();
  await wait(320);
  disarm();
}

function levelForRound(r) {
  return Math.min(3, Math.max(1, r));
}

/* ═══════════ 玩家操作（单机） ═══════════ */

async function pveShoot(targetId) {
  const st = S.pve;
  if (!st || st.phase !== 'playing' || actBusy()) return;
  const cur = currentPlayer(st);
  if (!cur || cur.id !== 'me') return;

  const token = beginAct('shoot');
  if (!token) return;
  const target = st.players.find((p) => p.id === targetId);
  let handOff = false;

  try {
    setTurnHint(targetId === 'me' ? '你把枪口抵住自己…' : `你把枪口对准 ${target ? target.name : '对手'}…`);
    await aim(targetId);
    if (!actAlive(token)) { disarm(); return; }

    const res = shoot(st, 'me', targetId);
    if (res.ok === false) { toast(res.error); return; }

    await fire(st.lastShot, { onImpact: () => { if (actAlive(token)) render(); } });
    if (!actAlive(token)) { disarm(); return; }

    render();
    await wait(360);
    disarm();
    handOff = S.pve === st && st.phase === 'playing';
  } finally {
    endAct(token);
  }
  if (handOff && S.pve === st) aiTurn();
}

function pveUse(itemId) {
  return pveUseAsync(itemId).catch((e) => {
    console.warn('道具流程异常', e);
  });
}

async function pveUseAsync(itemId) {
  const st = S.pve;
  if (!st || st.phase !== 'playing' || actBusy()) return;
  const cur = currentPlayer(st);
  if (!cur || cur.id !== 'me') return;
  const def = ITEMS[itemId];
  if (!def) return;

  // 锁从"点下去"那一刻就拿住：挑目标、挑道具的过程也不许再点别的
  const token = beginAct('item');
  if (!token) return;
  let handOff = false;

  try {
    let opts = {};
    let targetId = null;

    if (def.target === 'other') {
      const foe = alivePlayers(st).find((p) => p.id !== 'me');
      if (!foe) return;
      targetId = foe.id;
      if (def.effect === 'steal') {
        if (!foe.hand.length) { toast('庄家手里没有道具'); return; }
        if (foe.hand.length > 1) {
          const pick = await askItem(foe);
          if (!actAlive(token)) return;
          if (!pick) return;
          opts = { targetId, itemId: pick };
        } else {
          opts = { targetId, itemId: foe.hand[0] };
        }
      } else {
        opts = { targetId };
      }
    }

    if (!actAlive(token)) return;

    const before = snap(st, 'me', targetId);
    const res = useItem(st, 'me', itemId, opts);
    if (res.ok === false) { toast(res.error); return; }

    const ctx = ctxFor(st, 'me', targetId, before);
    await itemUse(itemId, ctx);
    if (!actAlive(token)) return;

    render();
    await wait(180);
    handOff = S.pve === st && st.phase === 'playing';
  } finally {
    endAct(token);
  }
  if (handOff && S.pve === st) aiTurn();
}

/* —— 动作前的状态快照，供动画播放用 —— */

function snap(st, actorId, targetId) {
  const a = st.players.find((p) => p.id === actorId);
  const t = targetId ? st.players.find((p) => p.id === targetId) : null;
  return {
    hp: a ? a.hp : 0,
    targetHp: t ? t.hp : null,
    shell0: st.shells[0] || null
  };
}

function ctxFor(st, actorId, targetId, before) {
  const a = st.players.find((p) => p.id === actorId);
  const viewer = S.mode === 'mp' ? (S.myId || actorId) : 'me';
  const v = viewFor(st, viewer);
  const last = st.lastAction;
  return {
    mode: st.mode,
    actorId,
    targetId: targetId || null,
    you: viewer,
    hpBefore: before ? before.hp : (a ? a.hp : 0),
    hpAfter: a ? a.hp : 0,
    maxHp: a ? a.maxHp : 0,
    known: v.known,
    scope: v.scope,
    shellBefore: before ? before.shell0 : null,
    shellAfter: st.shells[0] || null,
    stolenId: last && last.kind === 'use' ? last.stolenId : null
  };
}

/* ═══════════ 渲染 ═══════════ */

function currentView() {
  if (S.mode === 'pve' && S.pve) return viewFor(S.pve, 'me');
  return S.view;
}

function render() {
  const v = currentView();
  if (!v) return;
  S.view = v;

  const meSeat = v.seats.find((s) => s.id === v.you);
  const foes = v.seats.filter((s) => s.id !== v.you);

  renderHud(v);
  renderSeats(v, foes, meSeat);
  renderChamber(v);
  renderHand(v, meSeat);
  renderActions(v, foes);
  renderLog(v);
  renderEnd(v);
  updateMood(v);
}

/* ─── 氛围：血量越低，心跳越快、画面越红 ─── */

function updateMood(v) {
  const me = v.seats.find((s) => s.id === v.you);
  const alive = v.seats.filter((s) => s.alive);
  const ratio = me && me.maxHp ? me.hp / me.maxHp : 1;
  const threat = alive.length
    ? Math.min.apply(null, alive.map((s) => (s.maxHp ? s.hp / s.maxHp : 1)))
    : 1;

  const crit = !!(me && me.alive && me.hp <= 1 && v.phase === 'playing');
  // 只剩一滴血时不给概率留余地，直接拉到紧张区间
  const t = Math.max(
    moodFor({ ratio, threat, shellsLeft: v.shells.left, phase: v.phase }),
    crit ? 0.66 : 0
  );
  setTension(t);
  document.body.classList.toggle('crit', crit);

  // 掉到 1 血的那一下：额外一记心跳 + 全屏红闪
  const hp = me ? me.hp : 0;
  if (S.lastHp != null && hp < S.lastHp && hp > 0 && hp <= 1 && v.phase === 'playing') {
    sfx('lowhp');
    document.body.classList.remove('redout');
    void document.body.offsetWidth;
    document.body.classList.add('redout');
  }
  S.lastHp = hp;
}

/** 演出结束后再确认一次结算面板 */
function settleEnd() {
  const v = currentView();
  if (v && v.phase === 'over') renderEnd(v);
}

/** 只刷新手牌与按钮（锁状态变化时用，不动牌桌） */
function refreshControls() {
  document.body.classList.toggle('animating', !!(S.lock || S.busy));
  const v = currentView();
  if (!v) return;
  const meSeat = v.seats.find((s) => s.id === v.you);
  renderHand(v, meSeat);
  renderActions(v, v.seats.filter((s) => s.id !== v.you));
}

function setTurnHint(text) {
  const el = $('#hudTurn');
  el.textContent = text;
  el.classList.remove('mine');
}

function renderHud(v) {
  const roundTxt = v.mode === 'pve'
    ? `第 ${v.round} / ${v.totalRounds} 轮`
    : `${v.seats.length} 人混战`;
  $('#hudRound').textContent = roundTxt;
  $('#hudShells').textContent = `弹仓 ${v.shells.left} 发`;

  const turnSeat = v.seats.find((s) => s.id === v.turnId);
  const el = $('#hudTurn');
  if (v.phase === 'coin') {
    el.textContent = '等待抛硬币…';
    el.classList.remove('mine');
    return;
  }
  if (v.phase === 'over') {
    el.textContent = '对局结束';
    el.classList.remove('mine');
    return;
  }
  if (turnSeat && turnSeat.id === v.you) {
    const narrow = window.matchMedia('(max-width: 560px)').matches;
    el.textContent = narrow ? '你的回合' : '你的回合 · 开枪，或者用一件道具';
    el.classList.add('mine');
  } else {
    el.textContent = `等待 ${turnSeat ? turnSeat.name : '——'} 行动`;
    el.classList.remove('mine');
  }
}

function seatPositions(n) {
  if (n <= 1) return [{ left: '50%', top: '14%' }];
  if (n === 2) return [{ left: '26%', top: '20%' }, { left: '74%', top: '20%' }];
  return [{ left: '17%', top: '48%' }, { left: '50%', top: '11%' }, { left: '83%', top: '48%' }];
}

function renderSeats(v, foes, meSeat) {
  const box = $('#seats');
  box.innerHTML = '';
  const pos = seatPositions(foes.length);

  foes.forEach((seat, i) => {
    const el = buildSeat(seat, v, false);
    const p = pos[i] || pos[0];
    el.style.left = p.left;
    el.style.top = p.top;
    box.appendChild(el);
  });

  if (meSeat) {
    const el = buildSeat(meSeat, v, true);
    el.style.left = '50%';
    el.style.bottom = '14px';
    el.style.top = 'auto';
    el.style.transform = 'translate(-50%, 0)';
    box.appendChild(el);
  }
}

function buildSeat(seat, v, isMe) {
  const el = document.createElement('div');
  el.className = 'seat';
  el.dataset.id = seat.id;
  if (isMe) el.classList.add('is-me');
  if (v.phase === 'playing' && v.turnId === seat.id) el.classList.add('active');
  if (!seat.alive) el.classList.add('dead');

  const badges = [];
  if (seat.cuffed) badges.push('<span title="被铐住，将跳过回合">⛓️</span>');
  if (seat.boost) badges.push('<span title="枪管已锯短，下一发双倍">🪚</span>');
  if (seat.vest) badges.push('<span title="护心镜：挡下一发实弹">🛡️</span>');

  const hp = Array.from({ length: seat.maxHp }, (_, i) => `<i class="${i < seat.hp ? 'on' : ''}"></i>`).join('');
  const hand = seat.hand.length
    ? seat.hand.map((id) => {
        const d = ITEMS[id];
        return d ? `<span class="mini-item" title="${d.name}">${d.icon}</span>` : '';
      }).join('')
    : '<span class="seat-empty">无道具</span>';

  el.innerHTML = `
    <div class="seat-head">
      <span class="seat-name">${esc(seat.name)}${isMe ? '<span class="you">YOU</span>' : ''}</span>
      <span class="seat-badges">${badges.join('')}</span>
    </div>
    <div class="hp">${hp}</div>
    <div class="seat-hand">${hand}</div>
  `;
  return el;
}

function renderChamber(v) {
  const box = $('#chamber');
  const left = v.shells.left;
  const total = Math.max(left, 1);
  box.innerHTML = '';

  for (let i = 0; i < Math.min(total, 12); i++) {
    const s = document.createElement('i');
    s.className = 'shell';
    if (i === 0) {
      s.classList.add('current');
      if (v.known === 'live') s.classList.add('known-live');
      if (v.known === 'blank') s.classList.add('known-blank');
      if (v.known) {
        const m = document.createElement('span');
        m.className = 'mark';
        m.textContent = v.known === 'live' ? '实' : '空';
        s.appendChild(m);
      }
    } else if (v.scope && i < v.scope.length && i <= 1) {
      s.classList.add(v.scope[i] === 'live' ? 'known-live' : 'known-blank');
      const m = document.createElement('span');
      m.className = 'mark';
      m.textContent = v.scope[i] === 'live' ? '实' : '空';
      s.appendChild(m);
    }
    box.appendChild(s);
  }

  const odds = v.shells.left > 0
    ? Math.round((v.shells.liveLeft / v.shells.left) * 100)
    : 0;
  $('#odds').innerHTML =
    `实弹 <b>${v.shells.liveLeft}</b> · 空包 <b>${v.shells.blankLeft}</b> · 实弹概率 <b>${odds}%</b>`;
}

function renderHand(v, meSeat) {
  const box = $('#hand');
  box.innerHTML = '';
  if (!meSeat || !meSeat.alive) return;

  if (!meSeat.hand.length) {
    box.innerHTML = '<span class="hand-empty">手上没有道具</span>';
    return;
  }

  const canUse = v.canAct && !S.busy && !S.lock && !S.pick;
  meSeat.hand.forEach((id, idx) => {
    const def = ITEMS[id];
    if (!def) return;              // 未知 id 直接跳过，别让整块手牌渲染崩掉
    const b = document.createElement('button');
    b.className = 'cardo';
    b.disabled = !canUse;
    b.style.animationDelay = `${idx * 40}ms`;
    b.innerHTML = `
      <span class="ic">${def.icon}</span>
      <span class="nm">${def.name}</span>
      <span class="tip">${def.desc}</span>
    `;
    b.addEventListener('click', () => {
      if (S.mode === 'pve') pveUse(id);
      else mpUse(id);
    });
    box.appendChild(b);
  });
}

function renderActions(v, foes) {
  const box = $('#actions');
  box.innerHTML = '';

  if (v.phase === 'over') return;

  if (!v.canAct || S.busy || S.lock || S.pick) {
    const w = document.createElement('div');
    w.className = 'act-wait';
    const turnSeat = v.seats.find((s) => s.id === v.turnId);
    w.textContent = (S.lock || S.pick) ? '……' : (turnSeat ? `等待 ${turnSeat.name}…` : '…');
    box.appendChild(w);
    return;
  }

  const selfBtn = document.createElement('button');
  selfBtn.className = 'act';
  selfBtn.innerHTML = '<b>朝自己开枪</b><small>空包弹可继续行动</small>';
  selfBtn.addEventListener('click', () => actShoot('me'));
  box.appendChild(selfBtn);

  const aliveFoes = foes.filter((f) => f.alive);
  const otherBtn = document.createElement('button');
  otherBtn.className = 'act danger';
  otherBtn.disabled = aliveFoes.length === 0;
  otherBtn.innerHTML = aliveFoes.length === 1
    ? `<b>朝 ${esc(aliveFoes[0].name)} 开枪</b><small>实弹造成伤害</small>`
    : '<b>朝别人开枪</b><small>选择一名目标</small>';
  otherBtn.addEventListener('click', async () => {
    if (actBusy()) return;                 // 连点：只认第一次
    let targetId;
    if (aliveFoes.length === 1) targetId = aliveFoes[0].id;
    else {
      const pick = await askPlayer(aliveFoes);
      if (!pick) return;
      targetId = pick;
    }
    if (S.mode === 'pve') actShoot(targetId);
    else mpShoot(targetId);
  });
  box.appendChild(otherBtn);
}

function actShoot(targetId) {
  if (actBusy()) return;
  if (S.mode === 'pve') {
    pveShoot(targetId).catch((e) => console.warn('开枪流程异常', e));
  } else {
    // 联机里没有 'me' 这个 id，得换成自己的真实 id，否则服务器判"目标无效"
    const myId = S.view && S.view.you;
    const real = targetId === 'me' ? myId : targetId;
    if (!real) return;
    mpShoot(real);
  }
}

/* ─── 联机：把别人（或托管 AI）的动作演出出来 ─── */

function setSeatHp(seatEl, hp) {
  if (!seatEl || typeof hp !== 'number') return;
  seatEl.querySelectorAll('.hp i').forEach((el, i) => el.classList.toggle('on', i < hp));
}

async function playRemoteShot(v, prev) {
  if (S.remoteBusy) return;
  const shot = v.lastShot;
  if (!shot || shot.fromItem) return;

  S.remoteBusy = true;
  const seatEl = document.querySelector(`.seat[data-id="${shot.targetId}"]`);
  const newHp = (v.seats.find((s) => s.id === shot.targetId) || {}).hp;
  const oldHp = prev ? (prev.seats.find((s) => s.id === shot.targetId) || {}).hp : null;

  try {
    // 血量先按开枪前显示，等子弹真的打中了再掉
    if (seatEl && typeof oldHp === 'number') setSeatHp(seatEl, oldHp);
    await aim(shot.targetId);
    if (seatEl && typeof newHp === 'number') setSeatHp(seatEl, newHp);
    await fire(shot, { onImpact: () => { if (S.view) render(); } });
    await wait(260);
    disarm();
    render();
  } catch (e) {
    console.warn('远端开枪演出失败', e);
    disarm();
  } finally {
    S.remoteBusy = false;
    settleEnd();          // 演完了才发现"已经结束了"：这里必须补一次
  }
}

async function playRemoteItem(v, prev, act) {
  if (S.remoteBusy) return;
  S.remoteBusy = true;
  try {
    const a0 = prev ? prev.seats.find((s) => s.id === act.actorId) : null;
    const a1 = v.seats.find((s) => s.id === act.actorId);
    await itemUse(act.itemId, {
      mode: v.mode,
      actorId: act.actorId,
      targetId: act.targetId,
      you: v.you,
      hpBefore: a0 ? a0.hp : (a1 ? a1.hp : 0),
      hpAfter: a1 ? a1.hp : 0,
      maxHp: a1 ? a1.maxHp : 0,
      known: v.known,
      scope: v.scope,
      shellBefore: act.shell || null,
      stolenId: act.stolenId || null
    });
    await wait(180);
  } catch (e) {
    console.warn('远端道具演出失败', e);
  } finally {
    S.remoteBusy = false;
    settleEnd();
  }
}

/* ─── 日志 ─── */

function renderLog(v) {
  const box = $('#log');
  const logs = v.log || [];
  if (!logs.length) return;

  // 首次渲染或换局：整体重画
  if (S.logSeen === 0 || v.log[0].i > S.logSeen + 1 || v.log[v.log.length - 1].i < S.logSeen) {
    box.innerHTML = '';
    logs.forEach((l) => box.appendChild(logLi(l)));
    S.logSeen = logs[logs.length - 1].i;
    box.scrollTop = box.scrollHeight;
    return;
  }

  const fresh = logs.filter((l) => l.i > S.logSeen);
  fresh.forEach((l) => box.appendChild(logLi(l)));
  if (fresh.length) {
    S.logSeen = fresh[fresh.length - 1].i;
    box.scrollTop = box.scrollHeight;
  }
}

function logLi(l) {
  const li = document.createElement('li');
  li.className = l.kind || 'info';
  li.textContent = l.text;
  return li;
}

/* ─── 结算 ─── */

// 结算面板的"欠账"重试：死亡那一帧如果正好在播动画（锁/远端演出），
// 本次渲染只能跳过；等动画收尾时必须补一次，否则面板永远不出现。
let endRetry = null;
function clearEndRetry() { clearTimeout(endRetry); endRetry = null; }

function scheduleEndRetry() {
  if (endRetry) return;
  endRetry = setTimeout(() => {
    endRetry = null;
    const v = currentView();
    if (!v || v.phase !== 'over' || S.endOpen || S.screen !== 'table') return;
    // 都等了 1.2 秒：残留的锁只可能是被打断的动画留下的，直接清掉强推
    S.lock = false;
    S.remoteBusy = false;
    S.busy = false;
    S.mpSent = null;
    refreshControls();
    renderEnd(v);
  }, 1200);
}

function renderEnd(v) {
  if (v.phase !== 'over' || S.screen !== 'table') {
    closeOverlay('#endOverlay');
    S.endOpen = false;
    clearEndRetry();
    return;
  }
  // 动画还没播完，先别急着弹结算 —— 但要记着"欠一次"
  if (S.lock || S.remoteBusy) { scheduleEndRetry(); return; }
  clearEndRetry();

  // 开着选择弹层就结算了（例如别人先把你打死）：先收掉，别让 await 挂着
  if (S.pick) settlePicker(null);

  const win = v.winnerId === v.you;
  const winner = v.seats.find((s) => s.id === v.winnerId);
  $('#endKicker').textContent = win ? 'YOU SURVIVED' : 'GAME OVER';
  const title = $('#endTitle');
  title.textContent = win ? '你活下来了' : (v.mode === 'pve' ? '你死了' : `${winner ? winner.name : '没有人'} 活到了最后`);
  title.classList.toggle('win', win);
  $('#endSub').textContent = v.mode === 'pve'
    ? (win ? '三轮全部通过，庄家倒在你面前。' : `倒在第 ${v.round} 轮。再试一次？`)
    : '这局结束了。';

  // 结算前先把 BGM 收掉，留一个干净的胜负音
  if (!S.endPlayed) {
    S.endPlayed = true;
    stopMusic(1.2);
    setTimeout(() => sfx(win ? 'win' : 'lose'), 140);
  }
  if (!S.endOpen) {
    S.endOpen = true;
    openOverlay('#endOverlay');
  }
}

/* ═══════════ 目标选择 ═══════════ */

// 同一时间只能有一个选择弹层；无论是点选项、点取消、点背景还是按 Esc，
// promise 都必须被 resolve，否则 await 会永远挂住（连点时就容易卡住）。
let pickerResolve = null;

function settlePicker(val) {
  const fn = pickerResolve;
  pickerResolve = null;
  closeOverlay('#targetOverlay');
  if (fn) fn(val);
}

/** 带闸门的选择：开着弹层时其他输入一律不响应 */
async function askPlayer(candidates) {
  if (S.pick) return null;
  S.pick = true;
  refreshControls();
  try {
    return await pickPlayer(candidates);
  } finally {
    S.pick = false;
    refreshControls();
  }
}

async function askItem(seat) {
  if (S.pick) return null;
  S.pick = true;
  refreshControls();
  try {
    return await pickItem(seat);
  } finally {
    S.pick = false;
    refreshControls();
  }
}

function pickPlayer(candidates) {
  return new Promise((resolve) => {
    settlePicker(null);       // 上一个没关干净的先收尾
    pickerResolve = resolve;
    $('#targetTitle').textContent = '选择一名玩家';
    $('#targetSub').textContent = '这个道具需要指定目标';
    const list = $('#targetList');
    list.innerHTML = '';
    candidates.forEach((c) => {
      const b = document.createElement('button');
      b.className = 'target-item';
      b.innerHTML = `<span class="ti-ic">🎯</span><span>${esc(c.name)}</span>
        <span class="ti-meta">${c.hp}/${c.maxHp} 生命 · ${c.handCount} 道具</span>`;
      b.addEventListener('click', () => settlePicker(c.id));
      list.appendChild(b);
    });
    $('#targetCancel').onclick = () => settlePicker(null);
    openOverlay('#targetOverlay');
  });
}

function pickItem(seat) {
  return new Promise((resolve) => {
    settlePicker(null);
    pickerResolve = resolve;
    $('#targetTitle').textContent = `从 ${seat.name} 手里夺取`;
    $('#targetSub').textContent = '选一件道具，抢过来归你';
    const list = $('#targetList');
    list.innerHTML = '';
    seat.hand.forEach((id) => {
      const def = ITEMS[id];
      if (!def) return;
      const b = document.createElement('button');
      b.className = 'target-item';
      b.innerHTML = `<span class="ti-ic">${def.icon}</span>
        <span><b>${def.name}</b><br><span style="font-size:10.5px;opacity:.6">${def.desc}</span></span>`;
      b.addEventListener('click', () => settlePicker(id));
      list.appendChild(b);
    });
    $('#targetCancel').onclick = () => settlePicker(null);
    openOverlay('#targetOverlay');
  });
}

/* ═══════════ 联机 ═══════════ */

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

// 连点「创建 / 加入」时只建一条连接：没连上之前复用同一个 promise，
// 否则会同时开出两条 socket，消息被处理两遍。
let wsPending = null;

function ensureWs() {
  if (S.ws && S.ws.readyState <= 1) return Promise.resolve(S.ws);
  if (wsPending) return wsPending;
  wsPending = new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(wsUrl());
    } catch (e) {
      return reject(e);
    }
    ws.onopen = () => { S.ws = ws; resolve(ws); };
    ws.onerror = () => reject(new Error('无法连接到服务器'));
    ws.onclose = () => {
      const wasCurrent = S.ws === ws;
      if (wasCurrent) S.ws = null;
      mpUnlock();          // 掉线时别让输入永远锁着
      if (wasCurrent) maybeReconnect();
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      onMessage(msg);
    };
  }).finally(() => { wsPending = null; });
  return wsPending;
}

function wsSend(obj) {
  if (!S.ws || S.ws.readyState !== 1) { toast('连接已断开'); return false; }
  S.ws.send(JSON.stringify(obj));
  return true;
}

/** 结算后回大厅（本地状态先清干净，等下一局 view 再进桌） */
function backToLobby() {
  closeOverlay('#endOverlay');
  S.endOpen = false;
  clearEndRetry();
  S.view = null;
  S.logSeen = 0;
  showScreen('lobby');
  if (S.room) renderLobby();
}

/* ─── 断线自动认回座位 ───
   手机切后台、锁屏、网络切换都会让 socket 悄悄死掉。重新连上后发一次 join，
   服务端按 cid 找回原来的座位（而不是再加一个人）。 */let reconnecting = null;

function maybeReconnect() {
  if (!S.room || !S.roomCode) return;
  if (document.visibilityState === 'hidden') return;   // 后台就别空转，回前台再说
  if (reconnecting) return;
  const code = S.roomCode;
  reconnecting = (async () => {
    for (let i = 0; i < 3; i++) {
      try {
        await ensureWs();
        if (wsSend({ t: 'join', code, name: currentName(), cid: CID })) {
          toast('已重新连回房间');
          return;
        }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 700));
    }
    toast('连接断了，刷新页面可以重新进房');
  })().finally(() => { reconnecting = null; });
}

// 应用层心跳：万一中间代理吞掉了 WebSocket 控制帧，服务端也能从消息看出我们还活着
setInterval(() => {
  if (S.ws && S.ws.readyState === 1) {
    try { S.ws.send('{"t":"ping"}'); } catch (_) {}
  }
}, 8000);

function onView(v) {
  const prev = S.view;
  S.view = v;
  if (S.screen !== 'table') showScreen('table');
  render();

  const shot = v.lastShot;
  const shotFresh = shot && (prev ? (shot.sid ? shot.sid !== (prev.lastShot && prev.lastShot.sid) : shot.at !== (prev.lastShot ? prev.lastShot.at : -1)) : false);
  const act = v.lastAction;
  const actFresh = act && (prev ? (act.sid ? act.sid !== (prev.lastAction && prev.lastAction.sid) : act.at !== (prev.lastAction ? prev.lastAction.at : -1)) : false);

  // 自己刚发的动作，等演出播完再解锁输入，避免"点一下、响两枪"
  let played = null;
  if (shotFresh) played = playRemoteShot(v, prev);
  else if (actFresh) played = playRemoteItem(v, prev, act);
  if (played && typeof played.finally === 'function') played.finally(mpUnlock);
  else mpUnlock();
}

function onMessage(msg) {
  switch (msg.t) {
    case 'joined':
      S.myId = msg.you;
      S.roomCode = msg.code;
      if (msg.name) syncNameInput(msg.name);
      break;

    case 'renamed':
      S.myName = msg.name;
      if (S.room) renderLobby();   // 服务器截断后的名字要立刻反映在名单里
      break;

    case 'left':
      S.room = null;
      S.roomCode = null;
      S.myId = null;
      S.myName = null;
      $('#roomPanel').hidden = true;
      if (S.screen === 'lobby') setLobbyInRoom(false);
      break;

    case 'room':
      S.room = msg.room;
      // 别用 players[0] 兜底：那会把自己错认成别人
      renderLobby();
      break;

    case 'view':
      onView(msg.view);
      break;

    case 'again':
      // 房主（或房主掉线时的任何玩家）把大家带回大厅
      backToLobby();
      break;

    case 'err':
      mpUnlock();             // 动作被拒：立刻把输入放开，别把玩家锁死
      if (String(msg.msg || '').includes('房间不存在')) {
        // 服务器重启过 / 房间被回收：把本地房间状态清掉，别让人卡在空大厅
        mpLeave(true);
        toast('房间已失效，重新建一个吧');
        break;
      }
      toast(msg.msg);
      break;

    case 'kicked':
      S.view = null;
      mpLeave(true);
      showScreen('lobby');
      toast('你被房主移出了房间');
      break;

    case 'pong':
      break;
  }
}

/* ═══════════ 分享地址（公网 / 局域网自适应） ═══════════ */

let shareCache = null;

// 房主打开的是 localhost，把这个地址发给手机没用，得问服务器要真实网卡 IP
async function lanShare() {
  const h = location.hostname;
  if (h && h !== 'localhost' && h !== '127.0.0.1' && h !== '::1') {
    // 已经是通过域名/IP 访问了：地址栏本身就是对的。
    // 注意保留 query —— 公网托管时 ?sharecode=xxx 是访问凭证，丢了会 403。
    const u = new URL(location.href);
    u.hash = '';
    // http + 内网段 = 局域网访问；其余（https 或公网域名）视为公网
    const isLan = location.protocol === 'http:' &&
      (/^192\.168\./.test(h) || /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h));
    return { url: u.toString(), others: [], mode: isLan ? 'lan' : 'public' };
  }
  if (shareCache) return shareCache;
  try {
    const r = await fetch('/api/net', { cache: 'no-store' });
    const j = await r.json();
    const lan = Array.isArray(j.lan) ? j.lan : [];
    const port = j.port || location.port || 3000;
    if (!lan.length) return { url: `http://<本机IP>:${port}`, others: [], mode: 'lan' };
    shareCache = {
      url: `http://${lan[0]}:${port}`,
      others: lan.slice(1).map((ip) => `http://${ip}:${port}`),
      mode: 'lan'
    };
    return shareCache;
  } catch {
    return { url: `${location.protocol}//${location.host}`, others: [], mode: 'public' };
  }
}

async function fillShare() {
  const box = document.getElementById('roomShare');
  if (!box) return;
  const { url, others, mode } = await lanShare();
  box.hidden = false;
  document.getElementById('shareUrl').textContent = url;
  document.querySelector('.share-label').textContent = mode === 'public'
    ? '发给朋友，任何网络都能进'
    : '发给朋友（需同一个 Wi-Fi）';
  document.getElementById('shareHint').textContent = mode === 'public'
    ? '对方直接打开链接、输入房间号就能进来，手机也可以'
    : (others.length ? `打不开就换一个：${others.join(' 或 ')}` : '对方打开后输入上面的房间号就能进来');
}

async function copyShareUrl() {
  const el = document.getElementById('shareUrl');
  const url = el ? el.textContent.trim() : '';
  if (!url || url.includes('…') || url.includes('<')) return toast('还没拿到地址，稍等一下');
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
    } else {
      // 局域网走的是 http，不是安全上下文，clipboard API 用不了
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('地址已复制');
  } catch {
    toast('复制失败，手动选中地址吧');
  }
}

function renderLobby() {
  const room = S.room;
  if (!room) return;
  $('#roomPanel').hidden = false;
  $('#roomCode').textContent = room.code;
  fillShare();

  const ul = $('#roomPlayers');
  ul.innerHTML = '';
  const iAmHost = room.hostId === S.myId;
  room.players.forEach((p) => {
    const li = document.createElement('li');
    const isMe = p.id === S.myId;
    const isHost = p.id === room.hostId;
    const offline = p.connected === false;
    if (offline) li.classList.add('offline');
    li.innerHTML = `<span>${esc(p.name)}</span>
      ${isMe ? '<span class="me">你</span>' : ''}
      <span class="row-right"></span>`;
    const right = li.querySelector('.row-right');
    if (isHost) {
      const s = document.createElement('span');
      s.className = 'host-tag';
      s.textContent = '房主';
      right.appendChild(s);
    }
    if (offline) {
      const s = document.createElement('span');
      s.className = 'off-tag';
      s.textContent = '已断开';
      right.appendChild(s);
    }
    // 房主可以移出任何人（对局中服务端会拒绝），用来腾掉掉线或占位不动的座位
    if (iAmHost && !isMe) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'kick-btn';
      b.textContent = '移出';
      b.title = '把这个玩家移出房间，腾出位置';
      b.addEventListener('click', () => wsSend({ t: 'kick', id: p.id }));
      right.appendChild(b);
    }
    ul.appendChild(li);
  });
  for (let i = room.players.length; i < 4; i++) {
    const li = document.createElement('li');
    li.className = 'waiting';
    li.textContent = '等待玩家加入…';
    ul.appendChild(li);
  }

  const isHost = room.hostId === S.myId;
  const btn = $('#btnStart');
  btn.hidden = !isHost;
  btn.disabled = room.players.length < 2;
  $('#lobbyTip').textContent = isHost
    ? (room.players.length < 2 ? '至少需要 2 人才能开始' : `已有 ${room.players.length} 人，可以开始了`)
    : '等待房主开始游戏';

  // 已经在房间里：按钮改成"保存名字"，避免再点一次加入又多占一个座位
  setLobbyInRoom(true);
}

/** 大厅按钮文案跟着"在不在房间里"切换 */
function setLobbyInRoom(inRoom) {
  const bj = $('#btnJoin');
  const bc = $('#btnCreate');
  if (bj) bj.textContent = inRoom ? '保存名字' : '加入房间';
  if (bc) bc.textContent = inRoom ? '新建房间（离开当前）' : '创建新房间';
  const nh = $('#nameHint');
  if (nh) nh.hidden = !inRoom;
}

async function mpCreate(name) {
  if (S.makingRoom) return;
  S.makingRoom = true;
  try {
    await ensureWs();
    wsSend({ t: 'create', name, cid: CID });
    showScreen('lobby');
  } catch (e) {
    toast('连不上服务器，先运行 npm start');
  } finally {
    S.makingRoom = false;
  }
}

async function mpJoin(code, name) {
  if (!code || code.length < 4) return toast('请输入 4 位房间号');
  if (S.makingRoom) return;
  S.makingRoom = true;
  try {
    await ensureWs();
    wsSend({ t: 'join', code, name, cid: CID });
    showScreen('lobby');
  } catch (e) {
    toast('连不上服务器，先运行 npm start');
  } finally {
    S.makingRoom = false;
  }
}

/* ─── 房间内改名：输了就同步，不用退出重进 ─── */

let nameTimer = null;

function currentName() {
  return ($('#playerName').value.trim() || '玩家').slice(0, 8);
}

function syncNameInput(name) {
  const el = $('#playerName');
  if (!el || document.activeElement === el) return;   // 正在打字就别抢输入框
  el.value = name;
}

function pushName(name) {
  if (!S.room || !S.myId || !S.ws) return false;
  S.myName = name;
  return wsSend({ t: 'rename', name });
}

function queueRename() {
  clearTimeout(nameTimer);
  nameTimer = setTimeout(() => pushName(currentName()), 220);
}

/** 主动退出房间：服务端把座位立刻还回去 */
function mpLeave(silent) {
  clearTimeout(nameTimer);
  if (S.room && S.room.started) {
    // 对局中退出会把座位变成 AI，容易让人以为自己还能回来 —— 直接拦掉
    if (!silent) toast('对局进行中，结算后才能退出房间');
    return false;
  }
  if (S.ws) wsSend({ t: 'leave' });
  S.room = null;
  S.roomCode = null;
  S.myId = null;
  S.myName = null;
  const panel = $('#roomPanel');
  if (panel) panel.hidden = true;
  setLobbyInRoom(false);
  if (!silent) toast('已退出房间');
  return true;
}

/* ─── 联机出手：一次点击只发一条 act，等服务器回视图再解锁 ─── */

function mpActGate() {
  if (S.lock || S.pick) return false;
  S.lock = true;
  S.mpSent = Date.now();
  refreshControls();
  // 兜底：万一服务器没回（断线 / 拒绝），4 秒后也要能继续操作
  const at = S.mpSent;
  setTimeout(() => { if (S.mpSent === at) mpUnlock(); }, 4000);
  return true;
}

function mpUnlock() {
  if (S.mpSent != null) {
    S.mpSent = null;
    S.lock = false;
    refreshControls();
  }
  // 即使这轮没有在途动作，也要补一次结算检查：
  // 死亡那一帧可能正被远端动画挡着，没人再喊就永远不弹了
  settleEnd();
}

function mpShoot(targetId) {
  if (!mpActGate()) return;
  if (!wsSend({ t: 'act', action: { kind: 'shoot', targetId } })) mpUnlock();
}

async function mpUse(itemId) {
  if (S.lock || S.pick) return;
  const v = S.view;
  if (!v) return;
  const def = ITEMS[itemId];
  if (!def) return;
  let opts = {};
  if (def.target === 'other') {
    const foes = v.seats.filter((s) => s.id !== v.you && s.alive);
    if (!foes.length) return;
    const targetId = foes.length === 1 ? foes[0].id : await askPlayer(foes);
    if (!targetId) return;
    const seat = v.seats.find((s) => s.id === targetId);
    if (def.effect === 'steal') {
      if (!seat || !seat.hand.length) return toast('对方手里没有道具');
      opts = { targetId };
      if (seat.hand.length > 1) {
        const pick = await askItem(seat);
        if (!pick) return;
        opts.itemId = pick;
      } else {
        opts.itemId = seat.hand[0];
      }
    } else {
      opts = { targetId };
    }
  }
  if (S.lock || S.pick) return;   // 选目标期间局面可能变了，再确认一次
  if (!mpActGate()) return;
  if (!wsSend({ t: 'act', action: { kind: 'use', itemId, opts } })) mpUnlock();
}

/* ═══════════ 事件绑定 ═══════════ */

function bind() {
  // 菜单
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'pve') startPve();
    else if (act === 'mp') { showScreen('lobby'); ensureWs().catch(() => {}); }
    else if (act === 'rules') buildRules(), openOverlay('#rulesOverlay');
    else if (act === 'menu') {
      mpLeave(true);                       // 先把座位还回去，再断开
      if (S.ws) { try { S.ws.close(); } catch (_) {} S.ws = null; }
      S.room = null;
      showScreen('menu');
    }
  });

  // 大厅
  const nameOf = () => currentName();

  $('#btnCreate').addEventListener('click', () => mpCreate(nameOf()));
  $('#btnJoin').addEventListener('click', () => {
    const code = $('#joinCode').value.trim().toUpperCase();
    // 已经在房间里：这次点击只同步名字，绝不会再造一个"玩家"占位
    if (S.room && (!code || code === S.room.code)) {
      pushName(nameOf());
      toast(`名字已改为「${nameOf()}」`);
      return;
    }
    mpJoin(code, nameOf());
  });

  // 打字即改名：停手 220ms 就同步给服务器，房间名单当场刷新
  $('#playerName').addEventListener('input', (e) => {
    try { localStorage.setItem('dl.name', e.target.value); } catch (_) {}
    queueRename();
  });
  $('#playerName').addEventListener('blur', () => {
    if (!S.room) return;
    clearTimeout(nameTimer);
    pushName(nameOf());
  });

  $('#btnLeaveRoom').addEventListener('click', () => mpLeave());

  // 从后台切回来：socket 多半已经死了，重新认回原来的座位
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (S.room && (!S.ws || S.ws.readyState > 1)) maybeReconnect();
  });

  $('#joinCode').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  });
  $('#joinCode').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#btnJoin').click();
  });
  $('#btnStart').addEventListener('click', () => wsSend({ t: 'start' }));
  $('#btnCopyUrl').addEventListener('click', copyShareUrl);
  $('#shareUrl').addEventListener('click', copyShareUrl);

  // 硬币
  $('#coinPick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-side]');
    if (b) doCoin(b.dataset.side);
  });

  // 退出
  $('#btnQuit').addEventListener('click', () => {
    resetActions();          // 作废在途动作 + 清硬币定时器 + 关选择弹层
    S.aiToken++;
    if (S.mode === 'mp' && S.ws) {
      wsSend({ t: 'leave' });   // 先把座位还掉，再关连接
      try { S.ws.close(); } catch (_) {}
      S.ws = null;
      S.room = null;
      S.roomCode = null;
      S.myId = null;
      setLobbyInRoom(false);
      const panel = $('#roomPanel');
      if (panel) panel.hidden = true;
    }
    S.pve = null;
    S.view = null;
    clearFx();
    resetGun(true);
    showScreen('menu');
  });

  $('#btnSound').addEventListener('click', (e) => {
    S.sounds = !S.sounds;
    setSound(S.sounds);
    e.currentTarget.classList.toggle('off', !S.sounds);
    e.currentTarget.textContent = S.sounds ? '♪' : '×';
  });

  // 背景音乐单独开关
  $('#btnMusic').addEventListener('click', (e) => {
    S.music = !S.music;
    setMusicEnabled(S.music);
    e.currentTarget.classList.toggle('off', !S.music);
    toast(S.music ? '背景音乐已开启' : '背景音乐已关闭');
  });

  // 节奏：标准 ↔ 快进
  const PACES = [1, 0.6];
  $('#btnPace').addEventListener('click', (e) => {
    const i = PACES.indexOf(S.pace);
    S.pace = PACES[(i + 1) % PACES.length];
    setPace(S.pace);
    e.currentTarget.classList.toggle('fast', S.pace < 1);
    e.currentTarget.textContent = S.pace < 1 ? '»' : '◷';
    toast(S.pace < 1 ? '快进：动画缩短' : '标准节奏：完整演出');
  });

  // 结算
  $('#btnAgain').addEventListener('click', () => {
    if (S.mode === 'pve') {
      closeOverlay('#endOverlay');
      S.endOpen = false;
      clearEndRetry();
      startPve();
      return;
    }
    // 联机：面板先留着，等服务端广播 again 再一起回大厅。
    // 这样被拒绝（房主还没决定）时不会把玩家晾在空桌子上。
    const now = Date.now();
    if (S.lastAgain && now - S.lastAgain < 600) return;
    S.lastAgain = now;
    if (!wsSend({ t: 'again' })) backToLobby();
  });
  $('#btnToMenu').addEventListener('click', () => {
    closeOverlay('#endOverlay');
    $('#btnQuit').click();
  });

  $('#rulesClose').addEventListener('click', () => closeOverlay('#rulesOverlay'));
  $$('.overlay').forEach((ov) => {
    ov.addEventListener('click', (e) => {
      if (e.target === ov) {
        if (ov.id === 'rulesOverlay') closeOverlay('#rulesOverlay');
        // 点背景关选择弹层时也要把 promise 收掉，否则 await 会一直挂着
        if (ov.id === 'targetOverlay') settlePicker(null);
      }
    });
  });

  // 键盘
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('#targetOverlay').classList.contains('open')) return settlePicker(null);
      if ($('#rulesOverlay').classList.contains('open')) return closeOverlay('#rulesOverlay');
      if (S.screen === 'table') {
        if (S.mode === 'pve') $('#btnQuit').click();
        else showScreen('lobby');
      } else if (S.screen === 'lobby') {
        showScreen('menu');
      }
    }
    if ((e.key === 'n' || e.key === 'N') && S.screen === 'menu') {
      e.preventDefault();
      startPve();
    }
  });
}

/* ═══════════ 规则面板 ═══════════ */

function buildRules() {
  const box = $('#rulesItems');
  if (box.dataset.built) return;
  box.dataset.built = '1';
  const pveOnly = new Set(POOLS.pve.filter((id) => !POOLS.mp.includes(id)));
  const mpOnly = new Set(POOLS.mp.filter((id) => !POOLS.pve.includes(id)));

  const order = [...new Set([...POOLS.pve, ...POOLS.mp])];
  order.forEach((id) => {
    const d = ITEMS[id];
    let tag = '';
    if (pveOnly.has(id)) tag = '<span class="ri-mode">单机</span>';
    else if (mpOnly.has(id)) tag = '<span class="ri-mode">联机</span>';
    const el = document.createElement('div');
    el.className = 'rules-item';
    el.innerHTML = `<span class="ri-ic">${d.icon}</span>
      <span><span class="ri-nm">${d.name}</span>${tag}
      <br><span class="ri-desc">${d.desc}</span></span>`;
    box.appendChild(el);
  });
}

/* ═══════════ 工具 ═══════════ */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ═══════════ 启动 ═══════════ */

setPace(1);
setSound(true);
bind();
showScreen('menu');

// 名字记在本地，刷新/换设备回来还是同一个名字
try {
  const saved = localStorage.getItem('dl.name');
  if (saved) $('#playerName').value = saved.slice(0, 8);
} catch (_) {}
setLobbyInRoom(false);

// 浏览器不允许没有交互就出声：第一次点击/按键时才把音频引擎拉起来
function primeAudio() {
  if (!initAudio()) return;
  window.removeEventListener('pointerdown', primeAudio, true);
  window.removeEventListener('keydown', primeAudio, true);
  startMusic(S.screen === 'table' ? 'table' : 'menu');
}
window.addEventListener('pointerdown', primeAudio, true);
window.addEventListener('keydown', primeAudio, true);

// 暴露给调试
window.__dl = { S, startPve, render, viewFor, createMatch, showScreen, refreshControls, aiTurn, audio: audioState, mpShoot, mpUse, mpUnlock };
window.__fx = { aim, fire, disarm, resetGun, itemUse, wait };
