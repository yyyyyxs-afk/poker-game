const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const client = fs.readFileSync(path.join(root, 'public', 'client.js'), 'utf8');

function clientSection(start, end) {
  const from = client.indexOf(start);
  const to = client.indexOf(end, from + 1);
  assert.ok(from >= 0 && to > from, `找不到客户端代码段: ${start} -> ${end}`);
  return client.slice(from, to);
}

function makeElement(id) {
  const classes = new Set();
  const listeners = new Map();
  let focused = false;
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    dataset: {},
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains: (name) => classes.has(name),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      if (typeof this.onclick === 'function') this.onclick();
      for (const fn of listeners.get('click') || []) fn({ target: this, currentTarget: this });
    },
    focus() { focused = true; },
    get focused() { return focused; },
    appendChild() {},
    querySelector() { return makeElement(`${id}-child`); },
    setAttribute() {},
    removeAttribute() {},
  };
}

function createHarness() {
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  getEl('nickname').value = '阿飞';
  getEl('conn-overlay').classList.add('hidden');
  getEl('conn-actions').classList.add('hidden');

  const handlers = new Map();
  const emitted = [];
  const storage = new Map();
  const alerts = [];
  const redirects = [];
  const tips = [];
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimerId = 0;
  let wallNow = 1_700_000_000_000;
  let monoTime = 10_000;
  let recoveryStarts = 0;
  let recoveryCancels = 0;
  let actionCancels = 0;
  let renderCount = 0;
  let renderMyAreaCount = 0;
  let winSounds = 0;

  const socket = {
    connected: true,
    on(event, fn) { handlers.set(event, fn); },
    timeout(ms) {
      return {
        volatile: {
          emit(event, payload, cb) {
            emitted.push({ event, payload, timeoutMs: ms, cb, volatile: true });
          },
        },
      };
    },
    emit(event, payload, cb) {
      emitted.push({ event, payload, cb, volatile: false });
    },
  };

  const context = vm.createContext({
    Date: { now: () => wallNow },
    performance: { now: () => monoTime },
    setInterval(fn, ms) {
      const id = ++nextTimerId;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, ms) {
      const id = ++nextTimerId;
      timeouts.set(id, { fn, at: monoTime + ms });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    document: { getElementById: getEl, createElement: (tag) => makeElement(tag) },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    location: {
      pathname: '/',
      replace: (url) => redirects.push(url),
    },
    alert: (msg) => alerts.push(msg),
    socket,
    activeRoomCode: '',
    lobbyExpectedRoom: '',
    roomConnectionReady: false,
    mySeat: -1,
    state: null,
    resultDetailOpen: false,
    resultReturnFocus: null,
    resultDetailBtn: getEl('btn-result-detail'),
    menuBtn: getEl('btn-menu'),
    sessionOverlay: getEl('session-overlay'),
    settingsOverlay: getEl('settings-overlay'),
    resultOverlay: getEl('result-overlay'),
    winnerBanner: getEl('winner-banner'),
    tournamentOverlay: getEl('tournament-overlay'),
    createRoomRecovery: () => ({
      start() { recoveryStarts++; },
      cancel() { recoveryCancels++; },
      acceptState() { return false; },
    }),
    createActionDelivery: () => ({
      send() {},
      cancel() { actionCancels++; },
    }),
    chatDelivery: { refresh() {} },
    mobileView: { refresh() {} },
    storedToken: () => ({}),
    resetTableToastBaseline() {},
    hideRaisePanel() {},
    resetFoldBtn() {},
    closeMenu() {},
    restoreModalFocus() {},
    escapeHtml: (v) => String(v),
    PokerExplanations: {
      number: (n) => String(n),
      signed: (n) => (n > 0 ? `+${n}` : String(n)),
      resultBreakdown: () => ({ returned: 0, pokerNet: 0, squidNet: 0 }),
    },
    avatarPng: () => 'avatar.png',
    winnerCardsHtml: () => '',
    renderShowdownReview() {},
    renderActionTimeline() {},
    renderSession() {},
    renderMyArea() { renderMyAreaCount++; },
    render() { renderCount++; },
    sfx: { win() { winSounds++; } },
    cfg: () => ({ actionTime: 45, nextHandDelay: 20 }),
    lastResultKey: '',
    countdown: 8,
    countdownTimer: null,
    turnCountdownTimer: null,
    turnCountdownDeadline: 0,
    monoNow: () => monoTime,
    stopTurnTimer() { context.turnStopped = (context.turnStopped || 0) + 1; },
  });

  const code = [
    clientSection('function enterRoom(code)', 'function copyText(text)'),
    clientSection('// 开始游戏（仅房主在等待阶段且人数 >= 2 时显示）', '// ---------------- 房管设置 ----------------'),
    clientSection("socket.on('state', (s) =>", 'function render()'),
    clientSection('let flashTipTimer = null;', '// ---------------- 日志 ----------------'),
    clientSection('let nextHandMonoDeadline = 0;', 'function openSession()'),
    clientSection('function isForfeitIntermission()', '// 动画去重只用内存'),
  ].join('\n');

  vm.runInContext(code, context);
  const origFlashTip = context.flashTip;
  context.flashTip = (msg) => {
    tips.push(msg);
    return origFlashTip(msg);
  };

  return {
    context,
    getEl,
    handlers,
    emitted,
    storage,
    alerts,
    redirects,
    tips,
    intervals,
    timeouts,
    advanceMono(ms) {
      monoTime += ms;
      for (const [id, t] of [...timeouts.entries()]) {
        if (t.at <= monoTime) {
          timeouts.delete(id);
          t.fn();
        }
      }
    },
    jumpWallClock(deltaMs) { wallNow += deltaMs; },
    tickIntervals() {
      for (const { fn } of [...intervals.values()]) fn();
    },
    get recoveryStarts() { return recoveryStarts; },
    get recoveryCancels() { return recoveryCancels; },
    get actionCancels() { return actionCancels; },
    get renderCount() { return renderCount; },
    get renderMyAreaCount() { return renderMyAreaCount; },
    get winSounds() { return winSounds; },
    get wallNow() { return wallNow; },
    get monoTime() { return monoTime; },
  };
}

function testRoomClosedAndKickedLifecycle() {
  const h = createHarness();
  h.handlers.get('connect')(); // 首次连接
  vm.runInContext("enterRoom('ABCD12');", h.context);
  assert.equal(h.storage.has('poker-last-room'), true);
  assert.equal(h.context.activeRoomCode, 'ABCD12');
  assert.equal(h.context.roomConnectionReady, true);

  // 打开若干弹窗和真实定时器（局间 + 锦标赛），验证 room_closed 能完整清理。
  h.getEl('session-overlay').classList.remove('hidden');
  h.getEl('result-overlay').classList.remove('hidden');
  h.context.resultDetailOpen = true;
  h.context.mySeat = 0;
  h.context.state = {
    code: 'ABCD12',
    stage: 'handover',
    handNumber: 1,
    isHost: true,
    gameOver: false,
    nextHandPaused: false,
    serverNow: h.wallNow,
    nextHandDeadline: h.wallNow + 20_000,
    results: {
      handNumber: 1,
      forfeit: true,
      pots: [{ amount: 30, winners: [{ seat: 0, name: '阿飞', amountWon: 30 }] }],
      changes: [],
    },
    tournament: {
      status: 'running',
      level: 1,
      smallBlind: 10,
      bigBlind: 20,
      pendingLevel: 1,
      upcoming: { smallBlind: 20, bigBlind: 40 },
      serverNow: h.wallNow,
      nextAt: h.wallNow + 60_000,
      members: [{ name: '阿飞', status: 'active', rank: null }],
    },
    players: [{ seat: 0, name: '阿飞', chips: 2010 }],
  };
  vm.runInContext('syncNextHandDeadline(); renderResults(); renderTournament();', h.context);
  assert.equal(h.intervals.size, 2, '局间与锦标赛定时器应均已启动');

  // 其他房间的关闭通知不应影响当前房间。
  h.handlers.get('room_closed')({ code: 'ZZZZ99' });
  assert.equal(h.context.activeRoomCode, 'ABCD12');
  assert.equal(h.getEl('conn-overlay').classList.contains('hidden'), true);

  // 当前房间被服务端回收。
  h.handlers.get('room_closed')({ code: 'abcd12' });
  assert.equal(h.context.activeRoomCode, '');
  assert.equal(h.context.roomConnectionReady, false);
  assert.equal(h.storage.has('poker-last-room'), false, '应清除自动恢复记录');
  assert.equal(h.intervals.size, 0, '局间与锦标赛定时器应全部清理');
  assert.equal(h.context.turnStopped, 1, '行动倒计时应停止');
  assert.equal(h.getEl('session-overlay').classList.contains('hidden'), true);
  assert.equal(h.getEl('result-overlay').classList.contains('hidden'), true);
  assert.equal(h.context.resultDetailOpen, false);
  assert.equal(h.getEl('conn-overlay').classList.contains('hidden'), false, '应显示关闭提示遮罩');
  assert.equal(h.getEl('conn-msg').textContent, '房间已关闭');
  assert.equal(h.getEl('btn-reconnect').classList.contains('hidden'), true, '已关闭房间不应显示重连按钮');
  assert.equal(h.getEl('btn-conn-lobby').focused, true);

  // 关闭后的网络抖动与迟到状态不能覆盖或关闭提示遮罩，也不能触发自动恢复。
  h.handlers.get('disconnect')();
  h.handlers.get('connect_error')();
  h.handlers.get('connect')();
  h.handlers.get('state')({ code: 'ABCD12', stage: 'waiting', youSeat: 0, players: [] });
  assert.equal(h.getEl('conn-overlay').classList.contains('hidden'), false);
  assert.equal(h.getEl('conn-msg').textContent, '房间已关闭');
  assert.equal(h.recoveryStarts, 0);
  assert.equal(h.renderCount, 0);

  // 返回大厅按钮清除查询串并跳回路径根。
  h.getEl('btn-conn-lobby').click();
  assert.deepEqual(h.redirects, ['/']);

  // L2: kicked 同样应清理本地状态并干净跳转。
  const h2 = createHarness();
  vm.runInContext("enterRoom('KICK01');", h2.context);
  h2.context.countdownTimer = h2.context.setInterval(() => {}, 1000);
  h2.handlers.get('kicked')({ reason: '房主将你移出房间' });
  assert.equal(h2.storage.has('poker-last-room'), false);
  assert.equal(h2.context.activeRoomCode, '');
  assert.equal(h2.intervals.size, 0);
  assert.deepEqual(h2.alerts, ['房主将你移出房间']);
  assert.deepEqual(h2.redirects, ['/']);
}

function testMonotonicIntermissionAndTournamentClocks() {
  const h = createHarness();
  const serverNow = h.wallNow - 90_000; // 客户端系统时钟比服务端快 90 秒
  const handoverState = {
    code: 'CLK001',
    stage: 'handover',
    handNumber: 1,
    isHost: true,
    gameOver: false,
    nextHandPaused: false,
    serverNow,
    nextHandDeadline: serverNow + 20_000,
    results: {
      handNumber: 1,
      forfeit: true,
      pots: [{ amount: 30, winners: [{ seat: 0, name: '阿飞', amountWon: 30 }] }],
      changes: [],
    },
    players: [{ seat: 0, name: '阿飞', chips: 2010 }],
  };
  h.context.state = handoverState;
  h.context.mySeat = 0;
  vm.runInContext('syncNextHandDeadline(); renderResults();', h.context);

  assert.equal(h.getEl('next-tip').textContent, '20 秒后自动开始下一局…', '客户端时钟快 90s 时仍应按 serverNow 显示 20 秒');
  assert.equal(vm.runInContext('forfeitStatus()', h.context), '下一局 20 秒');
  assert.equal(h.intervals.size, 1, 'handover 期间应只存在一个局间倒计时器');
  assert.equal(h.winSounds, 1);

  // 客户端系统时钟向前/向后大幅跳变不应影响单调倒计时。
  h.jumpWallClock(300_000);
  h.advanceMono(5_000);
  h.tickIntervals();
  assert.equal(h.getEl('next-tip').textContent, '15 秒后自动开始下一局…');
  assert.equal(vm.runInContext('forfeitStatus()', h.context), '下一局 15 秒');

  h.jumpWallClock(-600_000);
  h.advanceMono(15_000);
  h.tickIntervals();
  assert.equal(h.getEl('next-tip').textContent, '正在开始下一局…');

  // 相同结算重复广播不重复播音效；切到暂停/开局/终局时必须释放定时器。
  vm.runInContext('renderResults();', h.context);
  assert.equal(h.winSounds, 1);

  h.context.state = { ...handoverState, nextHandPaused: true };
  vm.runInContext('syncNextHandDeadline(); renderResults();', h.context);
  assert.equal(h.intervals.size, 0, '暂停下一局时不应保留空转定时器');
  assert.equal(h.getEl('btn-next-hand').classList.contains('hidden'), true);

  h.context.state = { ...handoverState, nextHandPaused: false };
  vm.runInContext('syncNextHandDeadline(); renderResults();', h.context);
  assert.equal(h.intervals.size, 1, '恢复自动发牌应重新启动局间倒计时器');
  assert.equal(h.getEl('btn-next-hand').classList.contains('hidden'), false);

  h.context.state = { ...handoverState, stage: 'preflop', results: null, lastResult: handoverState.results };
  vm.runInContext('syncNextHandDeadline(); renderResults();', h.context);
  assert.equal(h.intervals.size, 0, '进入新一手后必须停止局间倒计时器');

  // 锦标赛升盲时钟同样不受客户端系统时钟跳变影响。
  h.context.state = {
    code: 'TRN001',
    handNumber: 1,
    tournament: {
      status: 'running',
      level: 1,
      smallBlind: 10,
      bigBlind: 20,
      pendingLevel: 1,
      upcoming: { smallBlind: 20, bigBlind: 40 },
      serverNow,
      nextAt: serverNow + 125_000,
      members: [{ name: '阿飞', status: 'active', rank: null }],
    },
  };
  vm.runInContext('renderTournament();', h.context);
  assert.match(h.getEl('tournament-clock').textContent, /2:05 后升盲/);
  h.jumpWallClock(500_000);
  h.advanceMono(5_000);
  vm.runInContext('updateTournamentClock();', h.context);
  assert.match(h.getEl('tournament-clock').textContent, /2:00 后升盲/);
  h.context.state = { code: 'TRN001', handNumber: 2, tournament: null };
  vm.runInContext('renderTournament();', h.context);
  assert.equal(h.intervals.size, 0);
}

function testRoomCommandsAndFlashTip() {
  const h = createHarness();
  vm.runInContext("enterRoom('CMD001');", h.context);

  // 连点两次重买只发一次，且使用 volatile + timeout。
  h.getEl('btn-rebuy').click();
  h.getEl('btn-rebuy').click();
  assert.equal(h.emitted.length, 1);
  assert.equal(h.emitted[0].event, 'rebuy');
  assert.equal(h.emitted[0].volatile, true);
  assert.equal(h.emitted[0].timeoutMs, 8000);

  // 超时或畸形回执不抛异常，并释放锁定允许再次发送。
  h.emitted[0].cb(new Error('timeout'), undefined);
  assert.equal(h.tips.at(-1), '操作结果未确认，请核对最新牌局后再试');
  h.getEl('btn-rebuy').click();
  assert.equal(h.emitted.length, 2);
  h.emitted[1].cb(null, { ok: false, err: '你还有筹码，无需重买' });
  assert.equal(h.tips.at(-1), '你还有筹码，无需重买');

  // 断线时拒绝发送且清空在途锁定，防止 Socket.IO 离线队列补发。
  h.getEl('btn-start').click();
  assert.equal(h.emitted.length, 3);
  h.context.socket.connected = false;
  h.handlers.get('disconnect')();
  h.getEl('btn-start').click();
  assert.equal(h.emitted.length, 3, '离线时不应排队发送房间控制命令');
  assert.equal(h.tips.at(-1), '连接尚未恢复，本次操作未发送');

  // 重连恢复后可以重新发送，不受断线前未决请求阻塞。
  h.context.socket.connected = true;
  vm.runInContext("enterRoom('CMD001');", h.context);
  h.getEl('btn-start').click();
  assert.equal(h.emitted.length, 4);

  // flashTip 连续调用应取消旧定时器，且 state=null 时安全无异常。
  h.context.state = null;
  h.context.flashTip('提示一');
  h.advanceMono(1000);
  h.context.flashTip('提示二');
  h.advanceMono(600);
  assert.equal(h.getEl('waiting-tip').textContent, '提示二');
  assert.equal(h.renderMyAreaCount, 0);
  h.advanceMono(900);
  assert.equal(h.renderMyAreaCount, 0, 'state 为空时不应调用 renderMyArea');
  h.context.state = { code: 'CMD001' };
  h.context.flashTip('提示三');
  h.advanceMono(1500);
  assert.equal(h.renderMyAreaCount, 1);
}

const { extractRoomCode } = require('../public/lobby-ui');
const { createPokerAudio } = require('../public/audio');
const { escapeHtml, cardEl, renderLogsList, avatarPngFor, createCommunityRenderer } = require('../public/table-cards');

function testFrontendModulesAndPolish() {
  // 智能提取邀请码：支持完整邀请链接、带空格/中文分享文案、普通 6 位码，拒绝非法串。
  assert.equal(extractRoomCode('https://poker-game-1u1f.onrender.com/?room=ab12cd'), 'AB12CD');
  assert.equal(extractRoomCode('加入我的德州扑克房间 xy98zk https://example.com/?room=xy98zk'), 'XY98ZK');
  assert.equal(extractRoomCode('  a1b 2c3  '), 'A1B2C3');
  assert.equal(extractRoomCode('房间号 QWQ4TK 快进来'), 'QWQ4TK');
  assert.equal(extractRoomCode('太短'), '');

  // 音频模块：静音持久化与无 AudioContext 安全降级。
  const store = new Map([['poker-sound', 'off']]);
  const soundBtn = makeElement('btn-sound');
  const audio = createPokerAudio({
    doc: { addEventListener() {}, getElementById: () => soundBtn },
    win: {},
    storage: { getItem: (k) => store.get(k), setItem: (k, v) => store.set(k, v) },
    soundBtn,
  });
  assert.equal(soundBtn.classList.contains('off'), true);
  soundBtn.onclick();
  assert.equal(soundBtn.classList.contains('off'), false);
  assert.equal(store.get('poker-sound'), 'on');
  audio.sfx.turn(); // 无 AudioContext 时应安全无异常

  // 牌面与日志渲染：增量去重、防 XSS 与近底滚动保持。
  assert.equal(escapeHtml('<script>"\'&'), '&lt;script&gt;&quot;&#39;&amp;');
  const mockDoc = {
    created: [],
    els: new Map(),
    createElement(tag) {
      const el = { tag, className: '', innerHTML: '', textContent: '' };
      this.created.push(el);
      return el;
    },
    getElementById(id) {
      if (!this.els.has(id)) {
        this.els.set(id, {
          children: [],
          scrollTop: 0,
          scrollHeight: 200,
          clientHeight: 200,
          set innerHTML(v) { if (v === '') this.children = []; },
          appendChild(el) { this.children.push(el); },
        });
      }
      return this.els.get(id);
    },
  };
  const card = cardEl({ r: 14, s: 'h' }, true, mockDoc);
  assert.match(card.className, /\bcard\b.*\bdeal\b.*\bred\b/);
  assert.match(card.innerHTML, /<b>A<\/b><i>♥<\/i>/);
  assert.match(avatarPngFor({ players: [{ seat: 0, avatarId: 6 }] }, 0), /hk\/gao-jin\.png$/);

  // 首手翻牌圈未发公共牌槽必须带 card-slot empty 类，保证首局 5 槽轮廓立即可见。
  const boardDoc = {
    box: { children: [], appendChild(el) { this.children.push(el); }, removeChild(el) { this.children.pop(); } },
    getElementById(id) { assert.equal(id, 'community'); return this.box; },
    createElement() {
      return { className: '', innerHTML: '', dataset: {}, children: [], appendChild(el) { this.children.push(el); } };
    },
  };
  const renderBoard = createCommunityRenderer({ doc: boardDoc });
  renderBoard({ community: [{ r: 14, s: 's' }, { r: 13, s: 'h' }, { r: 12, s: 'd' }] });
  assert.deepEqual(boardDoc.box.children.map((s) => s.className), [
    'card-slot filled', 'card-slot filled', 'card-slot filled', 'card-slot empty', 'card-slot empty',
  ]);

  renderLogsList({ code: 'LOG1', logs: ['一', '二'] }, mockDoc);
  const createdAfterFirst = mockDoc.created.length;
  renderLogsList({ code: 'LOG1', logs: ['一', '二'] }, mockDoc);
  assert.equal(mockDoc.created.length, createdAfterFirst, '日志内容未变化时不应重建 DOM');
  const logUl = mockDoc.getElementById('log-list');
  logUl.scrollHeight = 500;
  logUl.clientHeight = 150;
  logUl.scrollTop = 20; // 用户向上翻阅历史记录
  renderLogsList({ code: 'LOG1', logs: ['一', '二', '三'] }, mockDoc);
  assert.equal(logUl.scrollTop, 20, '用户向上滚动查看日志时不应强行拉回底部');

  // 摊牌结算横幅切换 showdown-handover 避免压盖本局结束与底池 0。
  const h = createHarness();
  h.context.mySeat = 0;
  h.context.state = {
    code: 'SHW001',
    stage: 'handover',
    handNumber: 1,
    isHost: true,
    gameOver: false,
    nextHandPaused: false,
    serverNow: h.wallNow,
    nextHandDeadline: h.wallNow + 20_000,
    results: {
      handNumber: 1,
      forfeit: false,
      pots: [{ amount: 40, winners: [{ seat: 0, name: '阿飞', amountWon: 40, handName: '两对' }] }],
      changes: [],
    },
    players: [{ seat: 0, name: '阿飞', chips: 2020 }],
  };
  vm.runInContext('syncNextHandDeadline(); renderResults();', h.context);
  assert.equal(h.getEl('table').classList.contains('showdown-handover'), true, '摊牌结算应启用 showdown-handover');
  h.context.state = { ...h.context.state, stage: 'preflop', results: null, lastResult: h.context.state.results };
  vm.runInContext('syncNextHandDeadline(); renderResults();', h.context);
  assert.equal(h.getEl('table').classList.contains('showdown-handover'), false, '进入新一手后应移除 showdown-handover');
}

testRoomClosedAndKickedLifecycle();
testMonotonicIntermissionAndTournamentClocks();
testRoomCommandsAndFlashTip();
testFrontendModulesAndPolish();
console.log('客户端生命周期回归通过：room_closed/kicked、单调局间与升盲时钟、房间命令防重、离线保护与模块化前端');
