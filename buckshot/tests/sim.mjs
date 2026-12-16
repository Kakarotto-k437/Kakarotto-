import { createMatch, callCoin, shoot, useItem, viewFor, currentPlayer, alivePlayers } from '../src/engine.js';
import { ITEMS, poolFor } from '../src/items.js';
import { runAiTurn } from '../src/ai.js';

function check(st, tag) {
  if (st.liveLeft + st.blankLeft !== st.shells.length) {
    throw new Error(`弹仓计数不一致 ${tag}: ${st.liveLeft}+${st.blankLeft} != ${st.shells.length}`);
  }
  for (const p of st.players) {
    if (p.hp < 0) throw new Error(`HP 为负 ${tag}: ${p.name}`);
    if (p.hp > p.maxHp) throw new Error(`HP 超上限 ${tag}: ${p.name}`);
    for (const it of p.hand) if (!ITEMS[it]) throw new Error(`未知道具 ${it}`);
  }
}

function randomAction(st, me) {
  const foes = alivePlayers(st).filter((p) => p.id !== me.id);
  const roll = Math.random();
  if (me.hand.length && roll < 0.45) {
    const id = me.hand[Math.floor(Math.random() * me.hand.length)];
    const def = ITEMS[id];
    const opts = {};
    if (def.target === 'other' && foes.length) {
      opts.targetId = foes[Math.floor(Math.random() * foes.length)].id;
    }
    return { kind: 'use', id, opts };
  }
  const all = [me.id, ...foes.map((f) => f.id)];
  return { kind: 'shoot', targetId: all[Math.floor(Math.random() * all.length)] };
}

function playPve(seed, level) {
  const st = createMatch({ mode: 'pve', players: [{ id: 'me', name: '你' }, { id: 'ai', name: '庄家', isAI: true }], seed });
  const apply = (kind, x, opts) => (kind === 'shoot' ? shoot(st, currentPlayer(st).id, x) : useItem(st, currentPlayer(st).id, x, opts));
  callCoin(st, 'me', Math.random() < 0.5 ? 'heads' : 'tails');

  let guard = 0;
  while (st.phase === 'playing') {
    if (++guard > 800) throw new Error('PVE 死循环');
    const cur = currentPlayer(st);
    if (!cur) throw new Error('没有当前玩家');
    if (cur.isAI) {
      runAiTurn(st, level, apply);
    } else {
      const act = randomAction(st, cur);
      const res = act.kind === 'shoot' ? shoot(st, cur.id, act.targetId) : useItem(st, cur.id, act.id, act.opts);
      if (res && res.ok === false) shoot(st, cur.id, cur.id);
    }
    check(st, `pve seed=${seed}`);
  }
  return st.winnerId === 'me';
}

function playMp(seed, n) {
  const players = Array.from({ length: n }, (_, i) => ({ id: 'p' + i, name: 'P' + i }));
  const st = createMatch({ mode: 'mp', players, seed });
  let guard = 0;
  while (st.phase === 'playing') {
    if (++guard > 1200) throw new Error('MP 死循环');
    const cur = currentPlayer(st);
    if (!cur) throw new Error('MP 没有当前玩家');
    const act = randomAction(st, cur);
    const res = act.kind === 'shoot' ? shoot(st, cur.id, act.targetId) : useItem(st, cur.id, act.id, act.opts);
    if (res && res.ok === false) shoot(st, cur.id, cur.id);
    check(st, `mp seed=${seed}`);
  }
  const alive = alivePlayers(st);
  if (alive.length > 1) throw new Error('MP 结束时仍有多个存活: ' + alive.length);
  return st.log.length;
}

// —— 跑批 ——
let pveWins = 0;
const N = 300;
for (let i = 0; i < N; i++) {
  if (playPve(1000 + i, 1 + (i % 3))) pveWins++;
}
console.log(`PVE: ${N} 局完成，玩家胜率 ${(pveWins / N * 100).toFixed(1)}%`);

for (const n of [2, 3, 4]) {
  let totalLog = 0;
  for (let i = 0; i < 120; i++) totalLog += playMp(5000 + i, n);
  console.log(`MP ${n} 人: 120 局完成，平均日志 ${Math.round(totalLog / 120)} 条`);
}

// —— 视图过滤检查：别人不该看到我的放大镜结果 ——
const st = createMatch({ mode: 'mp', players: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], seed: 42 });
st.players[0].hand = ['magnifier'];
st.turnIdx = 0;
useItem(st, 'a', 'magnifier');
const va = viewFor(st, 'a');
const vb = viewFor(st, 'b');
console.log('A 看到:', va.known, '| B 看到:', vb.known);
if (!va.known || vb.known) throw new Error('视图过滤失败：私密信息泄漏');

// —— 道具池差异检查 ——
console.log('PVE 池:', poolFor('pve').join(','));
console.log('MP  池:', poolFor('mp').join(','));
console.log('全部通过 ✅');
