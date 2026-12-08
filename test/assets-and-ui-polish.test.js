const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRoomRecovery } = require('../public/room-connection');

const root = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const client = read('public/client.js');

function clientSection(start, end) {
  const from = client.indexOf(start);
  const to = client.indexOf(end, from + 1);
  assert.ok(from >= 0 && to > from, `找不到客户端代码段 ${start}`);
  return client.slice(from, to);
}

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(fn, delay) {
      timers.set(++nextId, { fn, at: now + delay });
      return nextId;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        const [id, timer] = next;
        now = timer.at;
        timers.delete(id);
        timer.fn();
      }
      now = target;
    },
  };
}

function checkAvatars() {
  const dir = path.join(root, 'public/assets/a1/avatars/hk');
  const names = fs.readdirSync(dir).filter((name) => name.endsWith('.png')).sort();
  assert.deepEqual(names, ['chan-siuto.png', 'gao-jin.png', 'hoi-tong.png', 'lung-five.png', 'lung-nine.png', 'sing.png']);
  let total = 0;
  for (const name of names) {
    const png = fs.readFileSync(path.join(dir, name));
    assert.ok(png.length >= 33 && png.length <= 40_000, `${name} 体积异常`);
    assert.deepEqual(png.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'), `${name} PNG 签名`);
    assert.equal(png.readUInt32BE(8), 13, `${name} IHDR 长度`);
    assert.equal(png.toString('ascii', 12, 16), 'IHDR', name);
    assert.equal(png.readUInt32BE(16), 160, `${name} 宽度`);
    assert.equal(png.readUInt32BE(20), 160, `${name} 高度`);
    total += png.length;
  }
  assert.ok(total <= 200_000, `六张头像合计 ${total} 字节`);
}

function checkCopyButtons() {
  const html = read('public/index.html');
  const clock = fakeClock();
  const flashCopied = vm.runInNewContext(clientSection('const copyFlashTimers', "document.getElementById('btn-copy-code').onclick") + '\nflashCopied;', clock);
  for (const [id, label] of [['btn-copy-code', '复制房号'], ['btn-copy-link', '复制邀请链接']]) {
    const [, dataLabel, textContent] = html.match(new RegExp(`<button\\b[^>]*id="${id}"[^>]*data-label="([^"]+)"[^>]*>([^<]+)</button>`)) || [];
    assert.equal(dataLabel, label, `${id} data-label`);
    assert.equal(textContent, label, `${id} 原文`);
    const button = { dataset: { label: dataLabel }, textContent };
    flashCopied(button, true);
    clock.advance(400);
    flashCopied(button, true);
    clock.advance(800);
    assert.equal(button.textContent, '已复制', '旧定时器提前复位');
    clock.advance(399);
    assert.equal(button.textContent, '已复制');
    clock.advance(1);
    assert.equal(button.textContent, label);
  }
  const legacyButton = { dataset: {}, textContent: '复制房号' };
  flashCopied(legacyButton, true);
  flashCopied(legacyButton, false);
  assert.equal(legacyButton.textContent, '请手动复制');
  clock.advance(1200);
  assert.equal(legacyButton.textContent, '复制房号', '缺少 data-label 时应记住初始文字');
}

function checkBetToasts() {
  const toasts = [];
  const tips = [];
  const handlers = new Map();
  const storage = new Map();
  const clock = fakeClock();
  const classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  const socket = {
    connected: true,
    on: (event, handler) => handlers.set(event, handler),
    timeout() { return this; },
    emit(event) { assert.equal(event, 'join_room'); },
  };
  const view = { refresh() {} };
  const context = vm.createContext({
    ...clock,
    document: { getElementById: () => ({ classList, value: '阿飞' }) },
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    socket,
    createRoomRecovery: (options) => createRoomRecovery({
      ...options, schedule: clock.setTimeout, unschedule: clock.clearTimeout,
    }),
    activeRoomCode: '',
    lobbyExpectedRoom: '',
    roomConnectionReady: false,
    mySeat: -1,
    state: null,
    sessionOverlay: { classList },
    actionDelivery: { cancel() {} },
    chatDelivery: view,
    mobileView: view,
    hideRaisePanel() {},
    resetFoldBtn() {},
    storedToken: () => ({ 'AAAA_阿飞': 'seat-token' }),
    flashTip: (msg) => tips.push(msg),
    cfg: () => ({ smallBlind: 10, bigBlind: 20 }),
    showToast: (msg) => toasts.push(msg),
  });
  vm.runInContext(clientSection('let prevPot', 'let turnCountdownTimer') +
    clientSection('function renderTableInfo()', 'let toastTimer') +
    clientSection('function enterRoom(code)', 'const actionDelivery =') +
    clientSection("socket.on('state', (s) =>", 'function render()') +
    '\nfunction render() { renderTableInfo(); }', context);
  const snapshot = (handNumber, stage, currentBet, code = 'AAAA') => ({
    code, handNumber, stage, currentBet, pot: 0, youSeat: 0,
    players: [{ name: '阿飞', roundBet: currentBet }],
  });
  const render = (...args) => {
    context.state = snapshot(...args);
    vm.runInContext('renderTableInfo();', context);
  };
  render(0, 'waiting', 0);
  render(1, 'preflop', 20);
  assert.deepEqual(toasts, []);
  render(1, 'preflop', 60);
  render(1, 'preflop', 60);
  assert.deepEqual(toasts.splice(0), ['阿飞 加注到 60']);
  render(1, 'handover', 0);
  render(2, 'preflop', 20);
  render(3, 'preflop', 40);
  assert.deepEqual(toasts, [], '切换牌局时不应比较之前的加注额');
  render(3, 'flop', 0);
  render(3, 'flop', 20);
  assert.deepEqual(toasts.splice(0), ['阿飞 下注 20']);
  render(3, 'turn', 30);
  assert.deepEqual(toasts, [], '收到新街的首个快照时不应比较上一条街');
  render(3, 'river', 0);
  render(3, 'river', 80);
  assert.deepEqual(toasts.splice(0), ['阿飞 下注 80']);

  handlers.get('connect')();
  vm.runInContext("enterRoom('AAAA');", context);
  const receiveState = handlers.get('state');
  receiveState(snapshot(1, 'preflop', 20));
  socket.connected = false;
  handlers.get('disconnect')();
  socket.connected = true;
  handlers.get('connect')();
  receiveState(snapshot(1, 'preflop', 60));
  assert.deepEqual(tips, ['已重新连接，回到牌局']);
  assert.deepEqual(toasts, [], '重连首帧不应补报断线期间的加注');
  receiveState(snapshot(1, 'preflop', 120));
  assert.deepEqual(toasts.splice(0), ['阿飞 加注到 120'], '同房同手同街的新加注应正常提示');

  render(1, 'preflop', 180, 'BBBB');
  assert.deepEqual(toasts, [], '不同房间的相同手数和街次不应共用下注基线');
}

function checkLeaveRoom() {
  function fixture(connected) {
    const button = {};
    const calls = [];
    const redirects = [];
    const clock = fakeClock();
    vm.runInNewContext(clientSection('const leaveBtn', '// 开始游戏'), {
      ...clock,
      document: { getElementById: (id) => { assert.equal(id, 'btn-leave'); return button; } },
      socket: { connected, emit: (...args) => calls.push(args) },
      location: { pathname: '/', replace: (target) => redirects.push(target) },
      state: null,
      closeMenu() {}, clearLastRoom() {}, hideRaisePanel() {},
      roomRecovery: { cancel() {} }, actionDelivery: { cancel() {} },
      roomConnectionReady: connected, activeRoomCode: 'TEST',
      connOverlay: { classList: { add() {} } },
    });
    button.onclick();
    button.onclick();
    if (connected) {
      assert.equal(calls.length, 1, '重复点击不能重复发出退出请求');
      assert.equal(calls[0].length, 3);
      assert.deepEqual(calls[0].slice(0, 2), ['leave_room', null]);
      assert.equal(typeof calls[0][2], 'function');
      assert.deepEqual(redirects, []);
    } else {
      assert.deepEqual(calls, [], '离线时不应缓存退出请求');
    }
    return { ack: calls[0]?.[2], redirects, clock };
  }

  const replied = fixture(true);
  replied.clock.advance(600);
  assert.deepEqual(replied.redirects, [], '未收到回执时须继续等待');
  replied.ack({ ok: true });
  assert.deepEqual(replied.redirects, ['/'], '收到回执应立即跳转');
  replied.clock.advance(1500);
  assert.deepEqual(replied.redirects, ['/'], '兜底定时器不能再次跳转');

  const timedOut = fixture(true);
  timedOut.clock.advance(1499);
  assert.deepEqual(timedOut.redirects, []);
  timedOut.clock.advance(1);
  assert.deepEqual(timedOut.redirects, ['/'], '1500ms 到期应跳转');
  timedOut.ack({ ok: true });
  assert.deepEqual(timedOut.redirects, ['/'], '迟到的回执不能再次跳转');

  const offline = fixture(false);
  assert.deepEqual(offline.redirects, ['/'], '离线时应立即跳转');
}

checkAvatars();
checkCopyButtons();
checkBetToasts();
checkLeaveRoom();
const ci = read('.github/workflows/test.yml');
assert.match(ci, /^\s*- run: npm ci\s*$[\s\S]*?^\s*- run: npm test\s*$/m);
console.log('资源与界面回归通过：头像、复制反馈、下注提示、退出回执和 CI');
