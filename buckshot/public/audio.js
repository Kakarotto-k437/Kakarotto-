// 恶魔轮盘 · 音频引擎
// 全部用 WebAudio 现场合成：不加载任何音频文件，所以没有版权问题、也不用等网络。
//
// 三层结构：
//   1. sfx(kind)            一次性音效（枪声 / 空包 / 扳机 / 上膛 / 每件道具）
//   2. startMusic(scene)    背景 BGM —— 低频持续音 + 钟摆 + 心跳 + 偶发低音动机
//   3. setTension(0..1)     紧张度 —— 同时驱动 BGM（心跳变快、持续音变亮）与 CSS（画面红脉冲）
//
// 浏览器要求「用户手势之后」才能出声，所以这里不自动初始化，由 app.js 在首次点击时调 initAudio()。

/* ═══════════ 上下文与总线 ═══════════ */

let ctx = null;
let enabled = true;      // 总开关（音效 + 音乐）
let musicWanted = true;  // BGM 单独开关

const A = { master: null, sfx: null, music: null, revIn: null, revOut: null };

const M = {
  on: false,
  scene: 'menu',
  tension: 0.15,
  bpm: 56,
  beat: 0,
  next: 0,
  timer: null,
  filt: null,
  dGain: null,
  disGain: null,
  osc: []
};

let whiteBuf = null;

const clamp01 = (v) => Math.max(0, Math.min(1, v));

export function initAudio() {
  return !!ensure();
}

export function isAudioReady() {
  return !!ctx;
}

function ensure() {
  if (!enabled) return null;
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC({ latencyHint: 'interactive' });
    } catch (_) {
      ctx = new AC();
    }
    build();
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

/** 一条噪声缓冲（可循环，播放时随机取偏移，避免听起来"同一个样本"） */
function makeNoise(sec) {
  const len = Math.floor(ctx.sampleRate * sec);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

/** 程序化脉冲响应：带早期反射的指数衰减噪声，做出"地下室"的空间感 */
function makeIR(sec, decay) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * sec);
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      const t = i / len;
      let v = (Math.random() * 2 - 1) * Math.pow(1 - t, decay);
      // 前两次早期反射，让空间更具体
      if (i === Math.floor(rate * 0.011)) v += 0.55;
      if (i === Math.floor(rate * 0.023)) v -= 0.35;
      if (i === Math.floor(rate * 0.041)) v += 0.22;
      d[i] = v * 0.7;
    }
  }
  return buf;
}

function build() {
  const t = ctx.currentTime;

  // master → 压缩器 → 扬声器
  A.master = ctx.createGain();
  A.master.gain.value = enabled ? 0.92 : 0.0001;

  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.knee.value = 18;
  comp.ratio.value = 5;
  comp.attack.value = 0.004;
  comp.release.value = 0.22;

  A.master.connect(comp);
  comp.connect(ctx.destination);

  // 混响支路
  const rev = ctx.createConvolver();
  rev.buffer = makeIR(2.6, 2.4);
  A.revOut = ctx.createGain();
  A.revOut.gain.value = 0.5;
  A.revIn = ctx.createGain();
  A.revIn.gain.value = 1;
  A.revIn.connect(rev);
  rev.connect(A.revOut);
  A.revOut.connect(A.master);

  // 音效 / 音乐两条独立母线
  A.sfx = ctx.createGain();
  A.sfx.gain.value = 0.85;
  A.sfx.connect(A.master);

  A.music = ctx.createGain();
  A.music.gain.value = 0.0001;
  A.music.connect(A.master);

  whiteBuf = makeNoise(3);
  buildDrone(t);
}

/* ═══════════ 基础发声件 ═══════════ */

function route(node, wet = 0, pan = 0) {
  let n = node;
  if (pan) {
    const p = ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    n.connect(p);
    n = p;
  }
  n.connect(A.sfx);
  if (wet > 0) {
    const s = ctx.createGain();
    s.gain.value = wet;
    n.connect(s);
    s.connect(A.revIn);
  }
}

/** 单个振荡器音符 */
function tone({
  type = 'sine', from = 440, to = null, dur = 0.25, gain = 0.1,
  at = 0, wet = 0, pan = 0, attack = 0.004, detune = 0
} = {}) {
  if (!ctx) return;
  const t = ctx.currentTime + at;
  const o = ctx.createOscillator();
  o.type = type;
  o.detune.value = detune;
  o.frequency.setValueAtTime(Math.max(1, from), t);
  if (to != null) o.frequency.exponentialRampToValueAtTime(Math.max(1, to), t + dur);

  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + Math.max(0.001, attack));
  g.gain.exponentialRampToValueAtTime(0.0002, t + dur);

  o.connect(g);
  route(g, wet, pan);
  o.start(t);
  o.stop(t + dur + 0.06);
}

/** 噪声块（可扫频、可带通） */
function noise({
  dur = 0.2, gain = 0.2, type = 'lowpass', freq = 1200, freqTo = null,
  q: qq = 1, at = 0, wet = 0, pan = 0, attack = 0.005, bufr = null
} = {}) {
  if (!ctx) return;
  const t = ctx.currentTime + at;
  const src = ctx.createBufferSource();
  src.buffer = bufr || whiteBuf;
  src.loop = true;

  const f = ctx.createBiquadFilter();
  f.type = type;
  f.Q.value = qq;
  f.frequency.setValueAtTime(Math.max(20, freq), t);
  if (freqTo != null) f.frequency.exponentialRampToValueAtTime(Math.max(20, freqTo), t + dur);

  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + Math.max(0.0008, attack));
  g.gain.exponentialRampToValueAtTime(0.0002, t + dur);

  src.connect(f);
  f.connect(g);
  route(g, wet, pan);
  src.start(t, Math.random() * 1.4);
  src.stop(t + dur + 0.06);
}

/** 金属/机械短促"咔哒"声 */
function click(at, gain = 0.15, freq = 3000, qq = 3) {
  noise({ at, dur: 0.026, gain, type: 'bandpass', freq, q: qq });
  tone({ at, type: 'square', from: freq * 0.42, to: freq * 0.3, dur: 0.03, gain: gain * 0.28 });
}

/** 心跳的一下（lub 或 dub） */
/* ═══════════ 音效表 ═══════════ */

export function setSound(on) {
  enabled = !!on;
  if (!ctx) return;
  const t = ctx.currentTime;
  A.master.gain.setTargetAtTime(enabled ? 0.92 : 0.0001, t, 0.06);
  if (!enabled) {
    if (ctx.state === 'running') ctx.suspend().catch(() => {});
  } else {
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    applyTension();
  }
}

export function sfx(kind, extra = {}) {
  if (!ensure()) return;

  switch (kind) {
    /* —— 开火 —— */
    case 'shot': {
      // 实弹：击锤 → 爆音主体 → 高频撕裂 → 次低频冲击 → 长混响尾
      click(0, 0.22, 2600, 2.5);
      noise({ dur: 0.5, gain: 0.8, type: 'lowpass', freq: 5200, freqTo: 380, q: 0.7, wet: 0.28 });
      noise({ dur: 0.12, gain: 0.4, type: 'highpass', freq: 2200, wet: 0.15 });
      tone({ type: 'sine', from: 118, to: 30, dur: 0.52, gain: 0.62, wet: 0.1 });
      tone({ type: 'triangle', from: 78, to: 36, dur: 0.26, gain: 0.24 });
      noise({ dur: 1.2, gain: 0.14, type: 'bandpass', freq: 820, q: 0.6, at: 0.06, wet: 0.85 });
      break;
    }
    case 'blank': {
      // 空包：干瘪的一声"噗"，没有低频、没有尾音
      click(0, 0.24, 3200, 2.5);
      noise({ dur: 0.12, gain: 0.34, type: 'bandpass', freq: 1150, q: 1.1 });
      noise({ dur: 0.2, gain: 0.12, type: 'lowpass', freq: 620 });
      tone({ type: 'triangle', from: 300, to: 140, dur: 0.12, gain: 0.08 });
      break;
    }
    case 'trigger': {
      click(0, 0.18, 4200, 3);
      tone({ type: 'square', from: 1900, to: 1200, dur: 0.03, gain: 0.05 });
      break;
    }
    case 'cock': {
      click(0, 0.16, 1800, 2);
      noise({ at: 0.02, dur: 0.05, gain: 0.1, type: 'bandpass', freq: 620, q: 2 });
      click(0.13, 0.2, 2400, 2.5);
      tone({ at: 0.13, type: 'triangle', from: 1500, to: 900, dur: 0.08, gain: 0.05 });
      break;
    }
    case 'pump': {
      noise({ dur: 0.12, gain: 0.2, type: 'bandpass', freq: 900, freqTo: 1400, q: 1.4 });
      noise({ at: 0.18, dur: 0.14, gain: 0.22, type: 'bandpass', freq: 1500, freqTo: 700, q: 1.6 });
      click(0.34, 0.12, 2200, 2);
      break;
    }
    case 'eject': {
      click(0, 0.14, 2800, 2.5);
      tone({ type: 'triangle', from: 2200, to: 1500, dur: 0.09, gain: 0.06, at: 0.01 });
      tone({ type: 'triangle', from: 1700, to: 1200, dur: 0.1, gain: 0.05, at: 0.09 });
      tone({ type: 'triangle', from: 1300, to: 900, dur: 0.12, gain: 0.04, at: 0.17 });
      break;
    }
    case 'shellLand': {
      for (let i = 0; i < 3; i++) {
        click(0.02 + i * 0.07, 0.05 / (i + 1), 3400 + i * 500, 4);
      }
      break;
    }
    case 'reload': {
      click(0, 0.16, 1600, 2);
      for (let i = 0; i < 4; i++) {
        noise({ at: 0.14 + i * 0.13, dur: 0.07, gain: 0.14, type: 'bandpass', freq: 900 + i * 180, q: 2.4 });
        click(0.2 + i * 0.13, 0.1, 2600, 3);
      }
      noise({ at: 0.7, dur: 0.1, gain: 0.2, type: 'bandpass', freq: 700, freqTo: 1500, q: 1.6 });
      break;
    }

    /* —— 命中与情绪 —— */
    case 'hurt': {
      tone({ type: 'sine', from: 150, to: 42, dur: 0.5, gain: 0.36 });
      noise({ dur: 0.36, gain: 0.16, type: 'lowpass', freq: 420, freqTo: 180, wet: 0.3 });
      tone({ type: 'sawtooth', from: 186, to: 60, dur: 0.3, gain: 0.1, wet: 0.2 });
      break;
    }
    case 'lowhp': {
      // 不用鼓点：一条慢慢涌上来的不谐和低音，像血往耳朵里沉
      tone({ type: 'sawtooth', from: 82, to: 88, dur: 1.8, gain: 0.085, attack: 0.55, wet: 0.7 });
      tone({ type: 'sine', from: 41, to: 45, dur: 2.4, gain: 0.13, attack: 0.7, wet: 0.5 });
      noise({ dur: 1.5, gain: 0.05, type: 'bandpass', freq: 340, freqTo: 210, q: 1.2, attack: 0.6, wet: 0.6 });
      break;
    }
    case 'heal': {
      [523.25, 659.25, 783.99].forEach((f, i) => {
        tone({ type: 'sine', from: f, to: f * 1.004, dur: 0.5, gain: 0.075, at: i * 0.08, wet: 0.5 });
      });
      noise({ dur: 0.5, gain: 0.03, type: 'highpass', freq: 3000, wet: 0.4 });
      break;
    }
    case 'shield': {
      tone({ type: 'sine', from: 240, to: 520, dur: 0.45, gain: 0.14, wet: 0.35 });
      noise({ dur: 0.2, gain: 0.12, type: 'bandpass', freq: 2600, q: 5, wet: 0.3 });
      for (let i = 0; i < 3; i++) click(0.05 + i * 0.06, 0.06, 3600, 5);
      break;
    }
    case 'coin': {
      // 硬币在空中旋转：多重泛音 + 颤音，落地一声
      [1040, 1560, 2080, 3120].forEach((f, i) => {
        tone({ type: 'triangle', from: f, dur: 0.7, gain: 0.045 / (i * 0.5 + 1), at: i * 0.012, wet: 0.5 });
      });
      tone({ type: 'sine', from: 2600, to: 2400, dur: 0.5, gain: 0.02, at: 0.1 });
      click(0.72, 0.16, 2600, 3);
      tone({ at: 0.74, type: 'triangle', from: 1800, to: 900, dur: 0.14, gain: 0.05, wet: 0.3 });
      break;
    }
    case 'round': {
      // 轮次开始：只留一层涌起的低音与远处的铃声，不砸鼓点
      tone({ type: 'sine', from: 52, to: 44, dur: 1.9, gain: 0.16, attack: 0.4, wet: 0.6 });
      [880, 1320].forEach((f, i) => {
        tone({ type: 'sine', from: f, dur: 1.6, gain: 0.045, at: 0.05 + i * 0.02, wet: 0.8 });
      });
      break;
    }
    case 'win': {
      [392, 493.88, 587.33, 783.99].forEach((f, i) => {
        tone({ type: 'triangle', from: f, dur: 1.5, gain: 0.11, at: i * 0.14, wet: 0.7 });
      });
      tone({ type: 'sine', from: 98, to: 98, dur: 2, gain: 0.18, wet: 0.4 });
      break;
    }
    case 'lose': {
      [233.08, 207.65, 174.61, 146.83].forEach((f, i) => {
        tone({ type: 'sawtooth', from: f, dur: 1.6, gain: 0.07, at: i * 0.22, wet: 0.8 });
      });
      tone({ type: 'sine', from: 60, to: 34, dur: 2.4, gain: 0.26, wet: 0.5 });
      break;
    }
    case 'ui': {
      // 按钮的"哒"声也去掉了：界面本身已经有视觉反馈，留白更安静
      break;
    }

    /* —— 道具 —— */
    case 'item': {
      noise({ dur: 0.09, gain: 0.12, type: 'bandpass', freq: 700, q: 1.4 });
      click(0.02, 0.08, 1800, 2);
      break;
    }
    case 'glass': {
      // 放大镜/望远镜：玻璃片互击
      tone({ type: 'sine', from: 1180, to: 1500, dur: 0.24, gain: 0.055, wet: 0.4 });
      tone({ type: 'sine', from: 2360, to: 2600, dur: 0.18, gain: 0.03, at: 0.03, wet: 0.4 });
      click(0, 0.06, 4200, 4);
      break;
    }
    case 'lensClick': {
      click(0, 0.1, 2200, 3);
      click(0.09, 0.13, 3200, 3.5);
      noise({ at: 0.1, dur: 0.14, gain: 0.05, type: 'bandpass', freq: 1800, q: 2 });
      break;
    }
    case 'scan': {
      tone({ type: 'sine', from: 640, to: 980, dur: 0.55, gain: 0.045, wet: 0.5 });
      noise({ dur: 0.55, gain: 0.03, type: 'bandpass', freq: 1400, freqTo: 2600, q: 3 });
      break;
    }
    case 'reveal': {
      tone({ type: 'triangle', from: 880, to: 1320, dur: 0.32, gain: 0.08, wet: 0.4 });
      tone({ type: 'sine', from: 1760, dur: 0.4, gain: 0.03, at: 0.04, wet: 0.5 });
      break;
    }
    case 'match':
    case 'lighter': {
      // 划火柴：摩擦 → 起火
      noise({ dur: 0.11, gain: 0.14, type: 'highpass', freq: 2400, freqTo: 900, q: 0.8 });
      noise({ at: 0.1, dur: 0.5, gain: 0.07, type: 'bandpass', freq: 900, q: 0.7, wet: 0.2 });
      click(0.1, 0.05, 1600, 2);
      break;
    }
    case 'canOpen': {
      // 啤酒拉环 + 冒气
      click(0, 0.16, 3000, 3);
      tone({ type: 'triangle', from: 1800, to: 900, dur: 0.1, gain: 0.07, at: 0.01 });
      noise({ at: 0.06, dur: 1.1, gain: 0.085, type: 'highpass', freq: 3800, freqTo: 7000, wet: 0.15 });
      break;
    }
    case 'fizz': {
      noise({ dur: 0.7, gain: 0.06, type: 'highpass', freq: 4200, wet: 0.1 });
      break;
    }
    case 'swallow': {
      tone({ type: 'sine', from: 300, to: 120, dur: 0.26, gain: 0.09, wet: 0.15 });
      noise({ dur: 0.16, gain: 0.05, type: 'lowpass', freq: 500 });
      break;
    }
    case 'rattle': {
      for (let i = 0; i < 9; i++) {
        click(i * 0.055 + Math.random() * 0.02, 0.05 + Math.random() * 0.04, 2400 + Math.random() * 2600, 4);
      }
      break;
    }
    case 'saw': {
      // 金属摩擦：低频锯齿 + 带通噪声拉锯
      tone({ type: 'sawtooth', from: 120, to: 150, dur: 1.0, gain: 0.05, wet: 0.2 });
      for (let i = 0; i < 6; i++) {
        noise({ at: i * 0.15, dur: 0.13, gain: 0.13, type: 'bandpass', freq: 1500 + i * 260, freqTo: 2400 + i * 200, q: 4, wet: 0.15 });
        click(i * 0.15, 0.05, 3000, 4);
      }
      break;
    }
    case 'chain': {
      for (let i = 0; i < 7; i++) {
        click(i * 0.045 + Math.random() * 0.03, 0.06 + Math.random() * 0.05, 2200 + Math.random() * 2200, 6);
      }
      noise({ dur: 0.28, gain: 0.12, type: 'bandpass', freq: 1500, q: 6, wet: 0.25 });
      tone({ type: 'square', from: 220, to: 90, dur: 0.14, gain: 0.05, at: 0.12 });
      break;
    }
    case 'zap': {
      for (let i = 0; i < 7; i++) {
        noise({ at: i * 0.042, dur: 0.035, gain: 0.16, type: 'highpass', freq: 2800 + Math.random() * 2000 });
      }
      tone({ type: 'sawtooth', from: 90, to: 340, dur: 0.32, gain: 0.06, wet: 0.2 });
      break;
    }
    case 'hum': {
      tone({ type: 'sawtooth', from: 60, to: 110, dur: 0.9, gain: 0.05, wet: 0.3 });
      tone({ type: 'sine', from: 120, dur: 0.9, gain: 0.04, wet: 0.3 });
      break;
    }
    case 'whoosh': {
      noise({ dur: 0.3, gain: 0.1, type: 'bandpass', freq: 500, freqTo: 1600, q: 1.4, pan: -0.2 });
      break;
    }
    case 'stab': {
      click(0, 0.14, 3400, 4);
      noise({ dur: 0.12, gain: 0.12, type: 'bandpass', freq: 1200, freqTo: 500, q: 1.2 });
      break;
    }
    case 'velcro': {
      // 魔术贴撕开
      for (let i = 0; i < 8; i++) {
        noise({ at: i * 0.04, dur: 0.05, gain: 0.09, type: 'bandpass', freq: 2200 + Math.random() * 2400, q: 2 });
      }
      break;
    }
    default:
      break;
  }
}

/* ═══════════ BGM ═══════════ */

function buildDrone() {
  const t = ctx.currentTime;

  M.filt = ctx.createBiquadFilter();
  M.filt.type = 'lowpass';
  M.filt.frequency.value = 320;
  M.filt.Q.value = 1.7;

  M.dGain = ctx.createGain();
  M.dGain.gain.value = 0.0001;

  M.filt.connect(M.dGain);
  M.dGain.connect(A.music);
  const send = ctx.createGain();
  send.gain.value = 0.4;
  M.dGain.connect(send);
  send.connect(A.revIn);

  // 两层略微失谐的锯波（做"拍频"）+ 一层亚低音 + 一层五度
  const specs = [
    [55, 'sawtooth', 0.16],
    [55.4, 'sawtooth', 0.13],
    [27.5, 'sine', 0.2],
    [82.4, 'triangle', 0.05]
  ];
  M.osc = specs.map(([f, type, g]) => {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.value = f;
    const gn = ctx.createGain();
    gn.gain.value = g;
    o.connect(gn);
    gn.connect(M.filt);
    o.start(t);
    return o;
  });

  // 极慢的滤波器摆动，让持续音"呼吸"
  const lfo = ctx.createOscillator();
  lfo.frequency.value = 0.055;
  const lg = ctx.createGain();
  lg.gain.value = 110;
  lfo.connect(lg);
  lg.connect(M.filt.frequency);
  lfo.start(t);

  // 三全音（地狱音程），只在紧张时浮现
  const dis = ctx.createOscillator();
  dis.type = 'sawtooth';
  dis.frequency.value = 77.8;
  M.disGain = ctx.createGain();
  M.disGain.gain.value = 0.0001;
  dis.connect(M.disGain);
  M.disGain.connect(M.filt);
  dis.start(t);
}

function applyTension() {
  if (!ctx) return;
  const t = ctx.currentTime;
  const k = M.tension;

  M.bpm = 46 + k * 14; // 只决定和弦换位的疏密（46→60 拍/分），不再有任何节拍声

  if (M.dGain) M.dGain.gain.setTargetAtTime(0.05 + k * 0.1, t, 0.9);
  if (M.filt) M.filt.frequency.setTargetAtTime(300 + k * 820, t, 1.1);
  if (M.disGain) M.disGain.gain.setTargetAtTime(k > 0.45 ? (k - 0.45) * 0.13 : 0.0001, t, 1.2);
  if (A.music) A.music.gain.setTargetAtTime(M.on ? 0.5 + k * 0.3 : 0.0001, t, M.on ? 1.2 : 0.5);

  // 交给 CSS：画面红光的"呼吸"周期（与声音里已去掉的心跳脱钩，改成缓慢起伏）
  const root = document.documentElement.style;
  root.setProperty('--hb', (4.6 - k * 2).toFixed(2) + 's');
  root.setProperty('--tension', k.toFixed(3));
}

export function setTension(v) {
  M.tension = clamp01(Number(v) || 0);
  applyTension();
}

export function getTension() {
  return M.tension;
}

/** 调试用：一眼看到音频引擎活着没、BGM 在第几拍 */
export function audioState() {
  return {
    ready: !!ctx,
    state: ctx ? ctx.state : 'none',
    music: M.on,
    scene: M.scene,
    beat: M.beat,
    bpm: Math.round(M.bpm),
    tension: Math.round(M.tension * 100) / 100
  };
}

export function startMusic(scene = 'table') {
  const changed = M.scene !== scene;
  M.scene = scene;
  if (!musicWanted) return;
  if (!ensure()) return;
  if (!M.on) {
    M.on = true;
    M.beat = 0;
    M.next = ctx.currentTime + 0.2;
    M.timer = setInterval(sched, 220);
  } else if (changed) {
    // 换场景时重新起拍，避免节奏错位
    M.beat = 0;
    M.next = ctx.currentTime + 0.2;
  }
  applyTension();
}

/** 背景音乐单独开关（音效不受影响） */
export function setMusicEnabled(on) {
  musicWanted = !!on;
  if (!musicWanted) {
    stopMusic(0.5);
  } else if (ctx) {
    startMusic(M.scene);
  }
}

export function stopMusic(fade = 1.1) {
  if (!ctx) return;
  M.on = false;
  if (A.music) A.music.gain.setTargetAtTime(0.0001, ctx.currentTime, fade * 0.35);
  if (M.timer) {
    clearInterval(M.timer);
    M.timer = null;
  }
}

function sched() {
  if (!ctx || !M.on) return;
  if (document.hidden) {
    M.next = ctx.currentTime + 0.3;
    return;
  }
  const spb = 60 / M.bpm;
  let guard = 0;
  while (M.next < ctx.currentTime + 0.7 && guard++ < 32) {
    beatAt(M.beat, M.next, spb);
    M.next += spb;
    M.beat++;
  }
}

const SCALE_HI = [220, 261.63, 293.66, 329.63, 392, 440];
// 四小节一次的暗色和弦：Am / Fm / Gm / E，都带小三度，听起来都不"安稳"
const CHORDS = [
  [110, 130.81, 164.81],
  [87.31, 103.83, 130.81],
  [98, 116.54, 146.83],
  [82.41, 123.47, 164.81]
];

// BGM 刻意不带节拍：没有鼓、没有钟摆、没有心跳。
// 只剩一条持续低音 + 每 8 拍换一次的和声垫 + 偶尔一声飘忽的高音。
function beatAt(beat, when, spb) {
  const k = M.tension;
  const at = Math.max(0, when - ctx.currentTime);

  if (beat % 8 === 0) {
    const ch = CHORDS[((beat / 8) | 0) % CHORDS.length];
    ch.forEach((f, i) => {
      tone({
        at, type: 'triangle', from: f, dur: spb * 9,
        gain: 0.026 + k * 0.014, wet: 0.9,
        attack: spb * 2.2,          // 长起音，听不出"击打点"
        pan: (i - 1) * 0.22
      });
    });
  }

  // 极稀疏的高音泛音，只给空间一点空气感
  if (beat % 32 === 12 && Math.random() < 0.6) {
    const f = SCALE_HI[(Math.random() * SCALE_HI.length) | 0];
    tone({ at, type: 'sine', from: f, dur: 2.6, gain: 0.018, wet: 0.95, attack: 0.9 });
  }

  // 紧张时只把持续音推亮一点，不加任何打击感
  if (k > 0.55 && beat % 16 === 5) {
    tone({ at, type: 'sine', from: 77.8, dur: 3.4, gain: 0.03, wet: 0.9, attack: 1.2 });
  }
}

/* ═══════════ 场景切换小工具 ═══════════ */

/** 血量越低越紧张：ratio = 自己剩余生命比，threat = 场上最短命者剩余比 */
export function moodFor({ ratio = 1, threat = 1, shellsLeft = 9, phase = 'playing' } = {}) {
  if (phase === 'over') return 0.1;
  let t = 0.12 + (1 - ratio) * 0.62;
  t += Math.max(0, (0.45 - threat)) * 0.3;       // 有人快死了，气氛一起紧
  t += shellsLeft <= 2 ? 0.07 : 0;               // 弹仓快见底
  return clamp01(t);
}
