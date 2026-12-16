// 用"会玩"的策略跑 PVE，评估难度曲线
import { createMatch, callCoin, shoot, useItem, currentPlayer, alivePlayers, liveOdds } from '../src/engine.js';
import { runAiTurn } from '../src/ai.js';

function humanStep(st) {
  const me = currentPlayer(st);
  if (!me || me.id !== 'me' || st.phase !== 'playing') return null;
  const foe = st.players.find((p) => p.id !== me.id);
  const known = st.known['me'];
  const has = (id) => me.hand.includes(id);

  // 残血先抽烟
  if (me.hp <= 1 && has('cigarette')) return { kind: 'use', id: 'cigarette' };

  // 情报优先
  if (!known && has('magnifier')) return { kind: 'use', id: 'magnifier' };

  if (known === 'blank') {
    if (has('inverter') && foe.hp <= 1) return { kind: 'use', id: 'inverter' };
    return { kind: 'shoot', targetId: 'me' };
  }
  if (known === 'live') {
    if (has('saw') && !me.boost) return { kind: 'use', id: 'saw' };
    if (has('handcuffs') && !foe.cuffed && foe.hp > 1) return { kind: 'use', id: 'handcuffs', opts: { targetId: 'ai' } };
    return { kind: 'shoot', targetId: 'ai' };
  }

  // 未知：按概率
  const odds = liveOdds(st);
  if (odds >= 0.5) {
    if (has('saw') && !me.boost) return { kind: 'use', id: 'saw' };
    return { kind: 'shoot', targetId: 'ai' };
  }
  if (has('beer')) return { kind: 'use', id: 'beer' };
  return { kind: 'shoot', targetId: 'me' };
}

const N = 400;
let wins = 0;
const reached = [0, 0, 0, 0]; // 抵达第 n 轮的次数

for (let i = 0; i < N; i++) {
  const st = createMatch({
    mode: 'pve',
    players: [{ id: 'me', name: '你' }, { id: 'ai', name: '庄家', isAI: true }],
    seed: 20000 + i
  });
  callCoin(st, 'me', i % 2 ? 'heads' : 'tails');
  let guard = 0;
  while (st.phase === 'playing' && guard++ < 600) {
    const cur = currentPlayer(st);
    if (!cur) break;
    if (cur.isAI) {
      runAiTurn(st, Math.min(3, st.round), (k, x, o) =>
        k === 'shoot' ? shoot(st, cur.id, x) : useItem(st, cur.id, x, o)
      );
    } else {
      const a = humanStep(st);
      if (!a) break;
      const res = a.kind === 'use' ? useItem(st, 'me', a.id, a.opts || {}) : shoot(st, 'me', a.targetId);
      if (res && res.ok === false) shoot(st, 'me', 'ai');
    }
    reached[Math.min(st.round, 3)]++;
  }
  if (st.winnerId === 'me') wins++;
}

console.log(`会玩策略：${N} 局，通关 ${wins} 次，胜率 ${(wins / N * 100).toFixed(1)}%`);
