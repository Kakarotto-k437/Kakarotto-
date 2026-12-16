// 人机对手决策
// 只使用"公开信息 + 自己的私密信息"（st.known[自己]），不作弊看弹仓。

import { currentPlayer, alivePlayers, liveOdds } from './engine.js';
import { ITEMS } from './items.js';

/**
 * 走一步。返回 { type: 'use', itemId, opts } | { type: 'shoot', targetId } | null
 * level: 1~3，越高越少失误
 */
export function aiStep(st, level = 1) {
  if (st.phase !== 'playing') return null;
  const me = currentPlayer(st);
  if (!me || me.isAI === false) return null;

  const foes = alivePlayers(st).filter((p) => p.id !== me.id);
  if (!foes.length) return null;
  // 优先打残血的
  const foe = foes.slice().sort((a, b) => a.hp - b.hp || a.seat - b.seat)[0];

  const hand = me.hand;
  const has = (id) => hand.includes(id);
  const known = st.known[me.id] || null;
  const odds = liveOdds(st);
  const rand = () => st.rng();
  const chance = (p) => rand() < p;

  const use = (itemId, opts = {}) => ({ type: 'use', itemId, opts });
  const shootAt = (targetId) => ({ type: 'shoot', targetId });

  const hpLow = me.hp <= 1;
  const missingHp = me.maxHp - me.hp;

  /* 1. 濒死先自救 */
  if (missingHp > 0 && has('cigarette') && (hpLow || chance(0.5))) {
    return use('cigarette');
  }

  /* 2. 状态太差时赌过期药品 */
  if (has('expired') && missingHp >= 2 && me.hp >= 2 && chance(0.35)) {
    return use('expired');
  }

  /* 3. 情报优先：未知弹先看 */
  if (!known && has('magnifier') && chance(0.92)) {
    return use('magnifier');
  }
  if (!known && has('scope') && chance(0.5)) {
    return use('scope');
  }

  /* 4. 已知空包 → 打自己保留回合（正确的做法） */
  if (known === 'blank') {
    if (has('inverter') && chance(0.35) && foe.hp <= 1) {
      // 把空包翻成实弹，直接终结
      return use('inverter');
    }
    return shootAt(me.id);
  }

  /* 5. 已知实弹 → 全力以赴 */
  if (known === 'live') {
    if (has('saw') && !me.boost) return use('saw');
    if (has('handcuffs') || has('chain')) {
      const cuffId = has('handcuffs') ? 'handcuffs' : 'chain';
      if (!foe.cuffed && chance(0.65) && foe.hp > 1) {
        return use(cuffId, { targetId: foe.id });
      }
    }
    if (has('adrenaline') || has('plunder')) {
      const s = stealBest(st, me, foe, chance, 0.8);
      if (s) return s;
    }
    return shootAt(foe.id);
  }

  /* 6. 未知弹：按概率 */
  if (odds >= 0.5) {
    if (has('saw') && !me.boost && chance(0.4 + level * 0.1)) return use('saw');
    if ((has('handcuffs') || has('chain')) && !foe.cuffed && chance(0.3)) {
      return use(has('handcuffs') ? 'handcuffs' : 'chain', { targetId: foe.id });
    }
    const s = stealBest(st, me, foe, chance, 0.4);
    if (s) return s;
    return shootAt(foe.id);
  }

  // 实弹概率低：打自己博一个额外回合
  if (has('beer') && chance(0.25 + level * 0.05)) return use('beer');
  const steal = stealBest(st, me, foe, chance, 0.3);
  if (steal) return steal;
  if (has('saw') && me.boost === false && chance(0.15)) return use('saw');
  return shootAt(chance(0.8 + level * 0.05) ? me.id : foe.id);
}

function stealBest(st, me, foe, chance, prob = 0.5) {
  const hasAdr = me.hand.includes('adrenaline');
  const hasPlunder = me.hand.includes('plunder');
  if (!hasAdr && !hasPlunder) return null;
  if (foe.hand.length === 0) return null;
  if (!chance(prob)) return null;

  // 优先抢能立刻改变局面的
  const priority = ['saw', 'handcuffs', 'chain', 'inverter', 'cigarette', 'vest', 'magnifier', 'expired', 'adrenaline', 'plunder', 'beer', 'scope'];
  let best = null;
  for (const id of priority) {
    if (foe.hand.includes(id)) { best = id; break; }
  }
  if (!best) best = foe.hand[0];
  const itemId = hasPlunder && !hasAdr ? 'plunder' : 'adrenaline';
  return { type: 'use', itemId, opts: { targetId: foe.id, itemId: best } };
}

/** 把 AI 的一整个回合跑完（用于单机与联机托管） */
export function runAiTurn(st, level, apply, maxSteps = 14) {
  for (let i = 0; i < maxSteps; i++) {
    if (st.phase !== 'playing') return;
    const cur = currentPlayer(st);
    if (!cur || !cur.isAI) return;

    const foes = alivePlayers(st).filter((p) => p.id !== cur.id);
    if (!foes.length) return;

    const act = aiStep(st, level);
    if (!act) {
      // 决策为空：直接朝对手开枪，保证回合一定会推进
      apply('shoot', foes[0].id);
      return;
    }
    const before = st.turnIdx;
    const res = act.type === 'use'
      ? apply('use', act.itemId, act.opts)
      : apply('shoot', act.targetId);
    if (res && res.ok === false) {
      // 决策被规则拒绝：兜底开一枪，避免卡死
      apply('shoot', act.type === 'shoot' ? act.targetId : foes[0].id);
      return;
    }
    const after = currentPlayer(st);
    if (!after || after.id !== cur.id) return; // 回合已经交出去了
    if (st.turnIdx !== before && after.id === cur.id) return;
  }
}

export function itemName(id) {
  return ITEMS[id] ? ITEMS[id].name : id;
}
