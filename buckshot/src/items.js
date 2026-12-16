// 道具定义 —— 单机与联机使用两套不同的牌池
// 单机（原作 8 件）：放大镜 / 香烟 / 啤酒 / 锯子 / 手铐 / 过期药品 / 逆变器 / 肾上腺素
// 联机（多人向 10 件）：手铐→锁链（可选目标）、肾上腺素→掠夺（可选目标），
//                       新增 护心镜、望远镜

export const ITEMS = {
  magnifier: {
    id: 'magnifier', name: '放大镜', icon: '🔍', effect: 'peek', target: 'none', weight: 10,
    desc: '窥视当前这一发子弹：实弹还是空包弹。只有你能看到。'
  },
  cigarette: {
    id: 'cigarette', name: '香烟', icon: '🚬', effect: 'heal1', target: 'none', weight: 10,
    desc: '抽一根，恢复 1 点生命（不超过上限）。'
  },
  beer: {
    id: 'beer', name: '啤酒', icon: '🍺', effect: 'eject', target: 'none', weight: 9,
    desc: '灌下去，把当前这发子弹退膛弹出，并向所有人公开它是什么。'
  },
  saw: {
    id: 'saw', name: '锯子', icon: '🪚', effect: 'saw', target: 'none', weight: 8,
    desc: '锯短枪管：你下一发的伤害翻倍（2 点）。只对一次开枪有效。'
  },
  handcuffs: {
    id: 'handcuffs', name: '手铐', icon: '⛓️', effect: 'cuff', target: 'other', weight: 7,
    desc: '把对手铐在桌上：他跳过下一个回合。'
  },
  expired: {
    id: 'expired', name: '过期药品', icon: '💊', effect: 'gamble', target: 'none', weight: 7,
    desc: '50% 概率恢复 2 点生命，50% 概率失去 1 点生命。赌一把。'
  },
  inverter: {
    id: 'inverter', name: '逆变器', icon: '🔄', effect: 'invert', target: 'none', weight: 7,
    desc: '反转当前这发子弹的属性：实弹变空包，空包变实弹。'
  },
  adrenaline: {
    id: 'adrenaline', name: '肾上腺素', icon: '💉', effect: 'steal', target: 'other', weight: 5,
    desc: '夺取对手手中一件道具，立刻归你所有。'
  },

  // —— 仅联机 ——
  chain: {
    id: 'chain', name: '锁链', icon: '🔗', effect: 'cuff', target: 'other', weight: 7, modes: ['mp'],
    desc: '指定一名玩家，把他锁在桌上跳过下一个回合。'
  },
  plunder: {
    id: 'plunder', name: '掠夺', icon: '🩸', effect: 'steal', target: 'other', weight: 5, modes: ['mp'],
    desc: '从指定玩家手中抢走一件道具。'
  },
  vest: {
    id: 'vest', name: '护心镜', icon: '🛡️', effect: 'vest', target: 'none', weight: 6, modes: ['mp'],
    desc: '挡下下一次射向你的实弹伤害，然后碎裂。'
  },
  scope: {
    id: 'scope', name: '望远镜', icon: '🔭', effect: 'scope', target: 'none', weight: 6, modes: ['mp'],
    desc: '远远望去：看清弹仓里接下来的两发子弹。'
  }
};

// 牌池
export const POOLS = {
  pve: ['magnifier', 'cigarette', 'beer', 'saw', 'handcuffs', 'expired', 'inverter', 'adrenaline'],
  mp: ['magnifier', 'cigarette', 'beer', 'saw', 'chain', 'plunder', 'expired', 'inverter', 'vest', 'scope']
};

export function itemById(id) {
  return ITEMS[id] || null;
}

export function poolFor(mode) {
  return POOLS[mode === 'mp' ? 'mp' : 'pve'];
}

// 带权随机抽一件（rng: () => [0,1) ）
export function drawItem(rng, mode) {
  const pool = poolFor(mode);
  let total = 0;
  for (const id of pool) total += ITEMS[id].weight;
  let r = rng() * total;
  for (const id of pool) {
    r -= ITEMS[id].weight;
    if (r <= 0) return id;
  }
  return pool[pool.length - 1];
}

export function drawHand(rng, mode, count) {
  const hand = [];
  for (let i = 0; i < count; i++) hand.push(drawItem(rng, mode));
  return hand;
}
