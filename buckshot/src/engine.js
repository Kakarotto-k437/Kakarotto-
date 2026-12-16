// 恶魔轮盘 · 规则引擎
// 纯逻辑，不依赖 DOM / Node API，浏览器与服务端共用同一份实现。

import { ITEMS, drawHand, drawItem } from './items.js';

export const PVE_ROUNDS = [
  { hp: 2, hpAI: 2, items: 2, shells: 4, live: 2 },
  { hp: 4, hpAI: 3, items: 3, shells: 6, live: 3 },
  { hp: 6, hpAI: 4, items: 4, shells: 8, live: 4 }
];

export const MP_CONFIG = { hp: 3, items: 3, shells: 10, live: 5 };

/* ---------------- 随机数（可复现） ---------------- */

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/* ---------------- 基础查询 ---------------- */

export function player(st, id) {
  return st.players.find((p) => p.id === id) || null;
}

export function currentPlayer(st) {
  return st.players[st.turnIdx] || null;
}

export function alivePlayers(st) {
  return st.players.filter((p) => p.alive);
}

export function liveOdds(st) {
  const total = st.liveLeft + st.blankLeft;
  return total > 0 ? st.liveLeft / total : 0;
}

const fail = (msg) => ({ ok: false, error: msg });

/* ---------------- 日志 ---------------- */

let logSeq = 0;
function log(st, text, kind = 'info') {
  st.log.push({ i: ++logSeq, text, kind });
  if (st.log.length > 200) st.log.splice(0, st.log.length - 200);
}

/* ---------------- 装弹 ---------------- */

function loadShells(st, cfg) {
  const live = Math.max(1, Math.min(cfg.live, cfg.shells - 1));
  const blank = cfg.shells - live;
  const arr = [];
  for (let i = 0; i < live; i++) arr.push('live');
  for (let i = 0; i < blank; i++) arr.push('blank');
  st.shells = shuffle(arr, st.rng);
  st.liveLeft = live;
  st.blankLeft = blank;
  st.known = {};
  st.scope = {};
}

function reload(st) {
  const cfg = st.mode === 'pve'
    ? PVE_ROUNDS[Math.min(st.round - 1, PVE_ROUNDS.length - 1)]
    : MP_CONFIG;
  loadShells(st, cfg);
  log(st, `弹仓打空，重新装填：${st.liveLeft} 发实弹 · ${st.blankLeft} 发空包。`, 'load');
  let given = false;
  st.players.forEach((p) => {
    if (!p.alive) return;
    if (p.hand.length < 4) { p.hand.push(drawItem(st.rng, st.mode)); given = true; }
  });
  if (given) log(st, '所有存活者各摸到一件新道具。', 'item');
}

/* ---------------- 轮次 ---------------- */

function startRound(st, n) {
  st.round = n;
  const cfg = st.mode === 'pve'
    ? PVE_ROUNDS[Math.min(n - 1, PVE_ROUNDS.length - 1)]
    : MP_CONFIG;

  st.players.forEach((p) => {
    const hp = (p.isAI && cfg.hpAI) ? cfg.hpAI : cfg.hp;
    p.maxHp = hp;
    p.hp = hp;
    p.alive = true;
    p.cuffed = false;
    p.boost = false;
    p.vest = false;
    p.hand = drawHand(st.rng, st.mode, cfg.items);
  });

  st.lastShot = null;
  loadShells(st, cfg);
  log(st, `第 ${n} 轮：${cfg.shells} 发子弹 —— ${st.liveLeft} 实弹 / ${st.blankLeft} 空包，每人 ${cfg.hp} 点生命、${cfg.items} 件道具。`, 'load');
}

/* ---------------- 创建对局 ---------------- */

export function createMatch({ mode = 'pve', players, seed = Date.now() }) {
  const st = {
    mode,
    seed: seed >>> 0,
    rng: null,
    players: players.map((p, i) => ({
      id: p.id,
      name: p.name,
      isAI: !!p.isAI,
      seat: i,
      hp: 0,
      maxHp: 0,
      alive: true,
      hand: [],
      cuffed: false,
      boost: false,
      vest: false
    })),
    turnIdx: 0,
    round: 1,
    phase: 'coin',
    shells: [],
    liveLeft: 0,
    blankLeft: 0,
    coin: null,
    coinFirstId: null,
    known: {},
    scope: {},
    log: [],
    winnerId: null,
    lastShot: null,
    lastAction: null,
    seq: 0,                 // 单调递增：同一毫秒内的两次动作也能区分
    reviveUsed: false
  };
  st.rng = mulberry32(st.seed);

  startRound(st, 1);

  if (mode === 'pve') {
    // 单机：抛硬币决定先手
    st.phase = 'coin';
    st.turnIdx = 0;
  } else {
    st.phase = 'playing';
    st.turnIdx = Math.floor(st.rng() * st.players.length);
    log(st, `掷骰定序：${st.players[st.turnIdx].name} 先手。`, 'info');
  }
  return st;
}

/* ---------------- 抛硬币 ---------------- */

export function callCoin(st, playerId, side) {
  if (st.phase !== 'coin') return fail('现在不是猜硬币阶段');
  const caller = player(st, playerId);
  if (!caller) return fail('玩家不存在');
  const other = st.players.find((p) => p.id !== playerId);
  if (!other) return fail('对手不存在');

  const result = st.rng() < 0.5 ? 'heads' : 'tails';
  const won = result === side;
  const firstId = won ? playerId : other.id;

  st.coin = { callerId: playerId, call: side, result, won, firstId };
  st.coinFirstId = firstId;
  st.phase = 'playing';
  st.turnIdx = st.players.findIndex((p) => p.id === firstId);

  log(st, `硬币落下：${result === 'heads' ? '正面' : '反面'}。`, 'coin');
  log(st, won ? '你猜对了，由你先手。' : '猜错了，对手先手。', 'info');
  return { ok: true, coin: st.coin };
}

/* ---------------- 回合流转 ---------------- */

function advanceTurn(st) {
  const n = st.players.length;
  const base = st.turnIdx;
  for (let i = 1; i <= n * 3; i++) {
    const idx = (base + i) % n;
    const p = st.players[idx];
    if (!p.alive) continue;
    if (p.cuffed) {
      p.cuffed = false;
      log(st, `${p.name} 被铐在桌上，跳过这个回合。`, 'cuff');
      continue;
    }
    st.turnIdx = idx;
    return;
  }
}

function kill(st, p) {
  p.alive = false;
  p.hp = 0;
  log(st, `${p.name} 倒下了。`, 'death');
}

/* ---------------- 结束判定 ---------------- */

function checkEnd(st) {
  if (st.phase === 'over') return true;

  if (st.mode === 'pve') {
    const me = st.players.find((p) => !p.isAI);
    const foe = st.players.find((p) => p.isAI);

    if (!me.alive) {
      if (!st.reviveUsed) {
        st.reviveUsed = true;
        me.alive = true;
        me.hp = 1;
        log(st, '恶魔在耳边低语：这一条命，还给你。你以 1 点生命站了起来。', 'good');
        return false;
      }
      st.phase = 'over';
      st.winnerId = foe.id;
      log(st, '你没能撑过这一轮。', 'death');
      return true;
    }
    if (!foe.alive) {
      if (st.round < PVE_ROUNDS.length) {
        const next = st.round + 1;
        log(st, `第 ${st.round} 轮通过，进入第 ${next} 轮。`, 'good');
        startRound(st, next);
        // 轮换先手
        const firstIsMe = st.round % 2 === 1;
        st.turnIdx = firstIsMe ? 0 : 1;
        st.phase = 'playing';
        log(st, `${st.players[st.turnIdx].name} 先手。`, 'info');
        return false;
      }
      st.phase = 'over';
      st.winnerId = me.id;
      log(st, '三轮全部通过 —— 你赢了。', 'good');
      return true;
    }
    return false;
  }

  // 联机：最后一人存活
  const alive = alivePlayers(st);
  if (alive.length <= 1) {
    st.phase = 'over';
    st.winnerId = alive[0] ? alive[0].id : null;
    log(st, alive[0] ? `${alive[0].name} 活到了最后。` : '没有人活下来。', 'good');
    return true;
  }
  return false;
}

/* ---------------- 开枪 ---------------- */

export function shoot(st, actorId, targetId) {
  if (st.phase !== 'playing') return fail('现在不能开枪');
  const a = player(st, actorId);
  if (!a) return fail('玩家不存在');
  if (!currentPlayer(st) || currentPlayer(st).id !== actorId) return fail('还没轮到你');
  const t = player(st, targetId);
  if (!t || !t.alive) return fail('目标无效');

  if (st.shells.length === 0) reload(st);

  const shell = st.shells.shift();
  if (shell === 'live') st.liveLeft = Math.max(0, st.liveLeft - 1);
  else st.blankLeft = Math.max(0, st.blankLeft - 1);
  st.known = {};
  st.scope = {};

  const sawed = a.boost;
  let dmg = sawed ? 2 : 1;
  a.boost = false;

  let absorbed = false;
  if (shell === 'live' && t.vest) {
    t.vest = false;
    absorbed = true;
    dmg = 0;
  }

  const self = targetId === actorId;

  if (shell === 'live' && !absorbed) {
    t.hp = Math.max(0, t.hp - dmg);
  }

  st.lastShot = {
    actorId, targetId, shell, dmg, absorbed, self, sawed,
    killed: false, at: Date.now(), sid: ++st.seq
  };

  if (shell === 'blank') {
    if (self) {
      log(st, `${a.name} 把枪口抵住自己 —— 咔哒，空包弹。${a.name} 继续行动。`, 'blank');
    } else {
      log(st, `${a.name} 朝 ${t.name} 扣下扳机 —— 只有空响。${t.name} 毫发无伤。`, 'blank');
    }
  } else if (absorbed) {
    log(st, `${a.name} 朝 ${t.name} 开枪 —— 实弹！但护心镜把它挡了下来，碎成粉末。`, 'vest');
  } else {
    const extra = sawed ? '（锯短的枪管，伤害翻倍）' : '';
    if (self) {
      log(st, `${a.name} 朝自己开枪 —— 实弹！血溅到桌上。-${dmg}${extra}`, 'live');
    } else {
      log(st, `${a.name} 朝 ${t.name} 开枪 —— 实弹命中！-${dmg}${extra}`, 'live');
    }
  }

  if (t.hp <= 0 && t.alive) {
    st.lastShot.killed = true;
    kill(st, t);
  }

  if (checkEnd(st)) return { ok: true };

  const keepTurn = shell === 'blank' && self;
  if (!keepTurn) advanceTurn(st);

  if (st.shells.length === 0 && st.phase === 'playing') reload(st);

  return { ok: true };
}

/* ---------------- 使用道具 ---------------- */

export function useItem(st, actorId, itemId, opts = {}) {
  if (st.phase !== 'playing') return fail('现在不能使用道具');
  const a = player(st, actorId);
  if (!a) return fail('玩家不存在');
  if (!currentPlayer(st) || currentPlayer(st).id !== actorId) return fail('还没轮到你的回合');

  const idx = a.hand.indexOf(itemId);
  if (idx < 0) return fail('你没有这件道具');
  const def = ITEMS[itemId];
  if (!def) return fail('道具不存在');

  const others = alivePlayers(st).filter((p) => p.id !== actorId);

  /* —— 先校验，再扣除道具 —— */

  if (def.effect === 'heal1' && a.hp >= a.maxHp) {
    return fail('生命值已满，抽了也是浪费');
  }

  let target = null;
  if (def.target === 'other') {
    target = opts.targetId ? player(st, opts.targetId) : (st.mode === 'pve' ? others[0] : null);
    if (!target || !target.alive) return fail('请选择一名存活的目标');
    if (target.id === actorId) return fail('目标不能是自己');
  }

  if (def.effect === 'steal' && (!target || target.hand.length === 0)) {
    return fail(`${target ? target.name : '对手'} 手里没有道具可抢`);
  }
  if (def.effect === 'cuff' && target && target.cuffed) {
    return fail(`${target.name} 已经被锁住了`);
  }

  a.hand.splice(idx, 1);

  st.lastAction = {
    kind: 'use',
    itemId,
    actorId: a.id,
    targetId: target ? target.id : null,
    stolenId: null,
    at: Date.now(),
    sid: ++st.seq
  };

  /* —— 结算 —— */

  switch (def.effect) {
    case 'peek': {
      const s = st.shells[0];
      st.known[a.id] = s;
      log(st, `${a.name} 举起放大镜，仔细看了看弹仓深处。`, 'item');
      break;
    }

    case 'heal1': {
      a.hp = Math.min(a.maxHp, a.hp + 1);
      log(st, `${a.name} 点燃一根香烟，深深吸了一口。+1（${a.hp}/${a.maxHp}）`, 'heal');
      break;
    }

    case 'eject': {
      if (st.shells.length === 0) reload(st);
      const s = st.shells.shift();
      if (s === 'live') st.liveLeft = Math.max(0, st.liveLeft - 1);
      else st.blankLeft = Math.max(0, st.blankLeft - 1);
      st.known = {};
      st.scope = {};
      if (st.lastAction) st.lastAction.shell = s;
      log(st, `${a.name} 灌下啤酒，把一发子弹退了出来 —— 是「${s === 'live' ? '实弹' : '空包弹'}」。`, s === 'live' ? 'live' : 'blank');
      if (st.shells.length === 0) reload(st);
      break;
    }

    case 'saw': {
      a.boost = true;
      log(st, `${a.name} 掏出锯子，把枪管锯短了一截。下一发伤害翻倍。`, 'item');
      break;
    }

    case 'cuff': {
      target.cuffed = true;
      log(st, `${a.name} 用${st.mode === 'pve' ? '手铐' : '锁链'}把 ${target.name} 扣在了桌沿上 —— ${target.name} 将跳过下一个回合。`, 'cuff');
      break;
    }

    case 'gamble': {
      const lucky = st.rng() < 0.5;
      if (lucky) {
        a.hp = Math.min(a.maxHp, a.hp + 2);
        log(st, `${a.name} 吞下过期药品 —— 居然有效！+2（${a.hp}/${a.maxHp}）`, 'heal');
      } else {
        a.hp = Math.max(0, a.hp - 1);
        log(st, `${a.name} 吞下过期药品 —— 药效反噬。-1（${a.hp}/${a.maxHp}）`, 'live');
        st.lastShot = { actorId: a.id, targetId: a.id, shell: 'live', dmg: 1, absorbed: false, self: true, sawed: false, killed: false, at: Date.now(), fromItem: true, sid: ++st.seq };
        if (a.hp <= 0 && a.alive) {
          st.lastShot.killed = true;
          kill(st, a);
        }
      }
      break;
    }

    case 'invert': {
      if (st.shells.length === 0) reload(st);
      const before = st.shells[0];
      const after = before === 'live' ? 'blank' : 'live';
      st.shells[0] = after;
      if (after === 'live') { st.liveLeft++; st.blankLeft = Math.max(0, st.blankLeft - 1); }
      else { st.blankLeft++; st.liveLeft = Math.max(0, st.liveLeft - 1); }
      st.known = {};
      st.scope = {};
      log(st, `${a.name} 按下逆变器，弹仓里的那颗子弹悄悄翻转了。`, 'item');
      break;
    }

    case 'steal': {
      const pick = (opts.itemId && target.hand.includes(opts.itemId))
        ? opts.itemId
        : target.hand[Math.floor(st.rng() * target.hand.length)];
      const at = target.hand.indexOf(pick);
      target.hand.splice(at, 1);
      a.hand.push(pick);
      if (st.lastAction) st.lastAction.stolenId = pick;
      log(st, `${a.name} 从 ${target.name} 手里夺走了「${ITEMS[pick].name}」。`, 'item');
      break;
    }

    case 'vest': {
      a.vest = true;
      log(st, `${a.name} 扣上护心镜 —— 下一发实弹会被它挡下。`, 'item');
      break;
    }

    case 'scope': {
      st.scope[a.id] = st.shells.slice(0, 2);
      log(st, `${a.name} 举起望远镜，望向弹仓里的接下来两发。`, 'item');
      break;
    }

    default:
      log(st, `${a.name} 使用了「${def.name}」。`, 'item');
  }

  checkEnd(st);
  return { ok: true };
}

/* ---------------- 视图（按玩家过滤私密信息） ---------------- */

export function viewFor(st, viewerId) {
  const isTurn = st.phase === 'playing' && currentPlayer(st) && currentPlayer(st).id === viewerId;
  return {
    mode: st.mode,
    round: st.round,
    totalRounds: st.mode === 'pve' ? PVE_ROUNDS.length : null,
    phase: st.phase,
    you: viewerId,
    turnId: currentPlayer(st) ? currentPlayer(st).id : null,
    seats: st.players.map((p) => ({
      id: p.id,
      name: p.name,
      seat: p.seat,
      isAI: p.isAI,
      hp: p.hp,
      maxHp: p.maxHp,
      alive: p.alive,
      hand: p.hand.slice(),
      handCount: p.hand.length,
      cuffed: p.cuffed,
      boost: p.boost,
      vest: p.vest
    })),
    shells: {
      liveLeft: st.liveLeft,
      blankLeft: st.blankLeft,
      left: st.shells.length,
      total: st.shells.length
    },
    known: st.known[viewerId] || null,
    scope: st.scope[viewerId] || null,
    coin: st.coin,
    winnerId: st.winnerId,
    lastShot: st.lastShot,
    lastAction: st.lastAction || null,
    canAct: !!isTurn,
    log: st.log.slice(-60)
  };
}

export { log as pushLog };
