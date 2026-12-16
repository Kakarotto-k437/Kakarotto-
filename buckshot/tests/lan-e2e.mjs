// 局域网联机端到端：房主用 localhost 建房，客人用「本机网卡 IP」加入，走真实链路而不是回环。
// 需要：npm start（3000 端口）+ 本机 Edge。用法：node tests/lan-e2e.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import WebSocket from 'ws';

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(port, dir, url) {
    this.port = port;
    this.errors = [];
    this.id = 0;
    this.pending = new Map();
    this.proc = spawn(EDGE, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--mute-audio',
      `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`,
      '--window-size=1200,800', url
    ], { stdio: 'ignore' });
  }
  async connect() {
    for (let i = 0; i < 80; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json();
        const t = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
        if (t) {
          this.ws = new WebSocket(t.webSocketDebuggerUrl);
          await new Promise((res, rej) => { this.ws.on('open', res); this.ws.on('error', rej); });
          this.ws.on('message', (raw) => {
            const m = JSON.parse(raw.toString());
            if (m.id && this.pending.has(m.id)) {
              const p = this.pending.get(m.id); this.pending.delete(m.id);
              m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
            } else if (m.method === 'Runtime.exceptionThrown') {
              this.errors.push('EXC ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
            } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
              this.errors.push('CONSOLE ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
            }
          });
          await this.send('Runtime.enable');
          await this.send('Page.enable');
          return;
        }
      } catch {}
      await sleep(200);
    }
    throw new Error('CDP 连接失败 ' + this.port);
  }
  send(method, params = {}) {
    const mid = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(mid, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id: mid, method, params }));
    });
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('EVAL ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  kill() { try { this.ws.close(); } catch {} this.proc.kill(); }
}

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok, extra });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${extra ? '  ' + extra : ''}`);
};

// 从服务端问出真实局域网 IP，换台机器也能跑
const net = await (await fetch('http://localhost:3000/api/net')).json().catch(() => null);
const LAN = net && net.lan && net.lan[0];
if (!LAN) { console.log('跳过：没拿到局域网 IP（服务没起？）'); process.exit(0); }
const HOST = new Page(9401, os.tmpdir() + '/buckshot-lanA', 'http://localhost:3000/');
const GUEST = new Page(9402, os.tmpdir() + '/buckshot-lanB', `http://${LAN}:3000/`);

try {
  await Promise.all([HOST.connect(), GUEST.connect()]);
  await sleep(700);

  // 客人这一侧：地址栏已经是局域网 IP，页面应直接用 location.origin
  const guestOrigin = await GUEST.ev('location.origin');
  check('客人通过局域网 IP 打开页面', guestOrigin === `http://${LAN}:3000`, guestOrigin);

  // 房主：进联机大厅 → 建房
  await HOST.ev(`document.querySelector('[data-act="mp"]').click()`);
  await sleep(300);
  await HOST.ev(`document.querySelector('#playerName').value = '房主'`);
  await HOST.ev(`document.querySelector('#btnCreate').click()`);
  await sleep(1400);

  const hostRoom = await HOST.ev(`(() => {
    const S = window.__dl.S;
    return {
      code: S.roomCode,
      share: document.querySelector('#shareUrl').textContent,
      shareShown: !document.querySelector('#roomShare').hidden,
      players: S.room ? S.room.players.length : 0
    };
  })()`);
  check('房主建房成功', !!hostRoom.code, JSON.stringify(hostRoom));
  check('大厅显示可分享的局域网地址', hostRoom.share === `http://${LAN}:3000`, hostRoom.share);
  check('分享块可见', hostRoom.shareShown === true);

  // 客人：输入房间号加入
  await GUEST.ev(`document.querySelector('[data-act="mp"]').click()`);
  await sleep(300);
  await GUEST.ev(`document.querySelector('#playerName').value = '客人'`);
  await GUEST.ev(`document.querySelector('#joinCode').value = '${hostRoom.code}'`);
  await GUEST.ev(`document.querySelector('#btnJoin').click()`);
  await sleep(1500);

  const guestJoined = await GUEST.ev(`(() => {
    const S = window.__dl.S;
    return { screen: S.screen, code: S.roomCode, n: S.room ? S.room.players.length : 0, names: S.room ? S.room.players.map(p=>p.name) : [] };
  })()`);
  check('客人用房间号加入成功', guestJoined.code === hostRoom.code && guestJoined.n === 2, JSON.stringify(guestJoined));

  const hostSees = await HOST.ev(`window.__dl.S.room.players.map(p => p.name)`);
  check('房主看到 2 人', hostSees.length === 2, JSON.stringify(hostSees));

  // 房主开局
  await HOST.ev(`document.querySelector('#btnStart').click()`);
  await sleep(2200);

  const state = await Promise.all([
    HOST.ev(`(() => { const v = window.__dl.S.view; return v ? { screen: window.__dl.S.screen, phase: v.phase, seats: v.seats.length, you: v.you } : null; })()`),
    GUEST.ev(`(() => { const v = window.__dl.S.view; return v ? { screen: window.__dl.S.screen, phase: v.phase, seats: v.seats.length, you: v.you } : null; })()`)
  ]);
  check('双方都进入牌桌', !!(state[0] && state[1]) && state[0].screen === 'table' && state[1].screen === 'table', JSON.stringify(state));
  check('双方看到同一局 2 个座位', state[0]?.seats === 2 && state[1]?.seats === 2, JSON.stringify(state));
  check('两人是不同的玩家 id', state[0]?.you !== state[1]?.you, `${state[0]?.you} vs ${state[1]?.you}`);

  check('无 JS 异常', HOST.errors.length === 0 && GUEST.errors.length === 0, JSON.stringify([...HOST.errors, ...GUEST.errors]));
} catch (e) {
  check('执行未抛异常', false, e.message);
} finally {
  HOST.kill();
  GUEST.kill();
}

const fail = results.filter((r) => !r.ok).length;
console.log(`\n${fail ? '❌ 失败 ' + fail + ' 项' : '✅ 全部通过'}（${results.length} 项）`);
process.exit(fail ? 1 : 0);
