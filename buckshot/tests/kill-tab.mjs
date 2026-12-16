// 真实浏览器场景：A 建房 → B 进房 → 直接杀掉 B 的浏览器进程（等同"后台大退/关闭链接"）
// → A 的大厅里 B 的座位必须在几秒内消失。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import WebSocket from 'ws';

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find((p) => fs.existsSync(p));
if (!EDGE) { console.log('跳过：没找到 Edge'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

class Page {
  constructor(port, dir, tag) {
    this.port = port; this.tag = tag; this.id = 0; this.pending = new Map();
    this.proc = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-sandbox', '--mute-audio',
      `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--window-size=1200,800',
      'http://localhost:3000/'], { stdio: 'ignore' });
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
            if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); p.resolve(m.result); }
          });
          await this.send('Runtime.enable');
          return;
        }
      } catch {}
      await sleep(200);
    }
    throw new Error('CDP 连接失败');
  }
  send(method, params = {}) {
    const mid = ++this.id;
    return new Promise((res) => { this.pending.set(mid, { resolve: res }); this.ws.send(JSON.stringify({ id: mid, method, params })); });
  }
  async ev(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
    return r.result?.value;
  }
  killHard() { try { this.proc.kill('SIGKILL'); } catch {} }
  kill() { try { this.ws.close(); } catch {} this.proc.kill(); }
}

const TMP = os.tmpdir() + '/buckshot-kill';
const names = `(() => { const r = window.__dl.S.room; return r ? r.players.map(p => p.name) : null; })()`;

async function main() {
  const A = new Page(9371, TMP + 'A', 'A');
  const B = new Page(9372, TMP + 'B', 'B');
  await A.connect(); await B.connect();
  await sleep(900);

  await A.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await A.ev(`document.querySelector('#playerName').value='房主'; document.querySelector('#btnCreate').click(); 'x'`);
  await sleep(1000);
  const code = await A.ev(`document.querySelector('#roomCode').textContent.trim()`);

  await B.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await B.ev(`document.querySelector('#playerName').value='手机会员';
    document.querySelector('#joinCode').value=${JSON.stringify(code)};
    document.querySelector('#btnJoin').click(); 'x'`);
  await sleep(1000);
  check('B 进房后 2 人', (await A.ev(names)).length === 2, JSON.stringify(await A.ev(names)));

  // 直接杀进程 = 手机后台大退 / 关闭页面（没有 leave 消息）
  B.killHard();
  let left = null;
  for (let i = 0; i < 24; i++) {
    await sleep(250);
    left = await A.ev(names);
    if (left && left.length === 1) break;
  }
  check('杀掉客户端后座位自动收回', left && left.length === 1, JSON.stringify(left));

  // 同一浏览器（同 cid）重新打开再进房：还是 2 人，而不是留下第二个空位
  const B2 = new Page(9373, TMP + 'B2', 'B2');   // 注意：不同 user-data-dir → 不同 cid，模拟"另一台设备"
  await B2.connect();
  await sleep(900);
  await B2.ev(`document.querySelector('[data-act="mp"]').click(); 'x'`);
  await sleep(300);
  await B2.ev(`document.querySelector('#playerName').value='手机会员';
    document.querySelector('#joinCode').value=${JSON.stringify(code)};
    document.querySelector('#btnJoin').click(); 'x'`);
  await sleep(1000);
  check('重新进房仍是 2 人', (await A.ev(names)).length === 2, JSON.stringify(await A.ev(names)));

  // 房主这侧：掉线瞬间若还挂着，会显示"已断开"+移出按钮
  const ui = await A.ev(`(() => { const li = [...document.querySelectorAll('#roomPlayers li')];
    return li.map(x => x.textContent.replace(/\\s+/g, ' ').trim()); })()`);
  console.log('  大厅行：', JSON.stringify(ui));

  // 房主手动移出 B2：A 剩 1 人，B2 被打回大厅表单
  await A.ev(`(() => { const li = [...document.querySelectorAll('#roomPlayers li')]
      .find(x => x.textContent.includes('手机会员'));
    const b = li && li.querySelector('.kick-btn');
    if (b) b.click(); return !!b; })()`);
  await sleep(900);
  check('房主移出玩家：座位立即腾出', (await A.ev(names)).length === 1, JSON.stringify(await A.ev(names)));
  const bk = await B2.ev(`({ screen: window.__dl.S.screen, room: !!window.__dl.S.room })`);
  check('被移出的人回到大厅并释放房间状态', bk.screen === 'lobby' && bk.room === false, JSON.stringify(bk));

  A.kill(); B2.kill();
  try { fs.rmSync(TMP + 'A', { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(TMP + 'B', { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(TMP + 'B2', { recursive: true, force: true }); } catch (_) {}

  const bad = results.filter((r) => !r.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${bad.length} 项`);
  process.exit(bad.length ? 1 : 0);
}

main().catch((e) => { console.error('脚本出错', e); process.exit(2); });
