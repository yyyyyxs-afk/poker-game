const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const vm = require('node:vm');

const serverFile = require.resolve('../server');
const serverSource = fs.readFileSync(serverFile, 'utf8');
const serverRequire = createRequire(serverFile);
const clientSource = fs.readFileSync(path.join(__dirname, '../public/client.js'), 'utf8');

function createClock() {
  let now = 1_800_000_000_000;
  let monotonicNow = 0;
  const pending = new Set();
  return {
    get now() { return now; },
    Date: class extends Date { static now() { return now; } },
    performance: { now: () => monotonicNow },
    elapse(ms) { now += ms; monotonicNow += ms; },
    jumpWallClock(ms) { now += ms; },
    setTimeout(callback, ms) {
      const timer = { callback, at: monotonicNow + ms, unref() {} };
      pending.add(timer);
      return timer;
    },
    clearTimeout(timer) { pending.delete(timer); },
    runDue() {
      const due = [...pending].filter(timer => timer.at <= monotonicNow).sort((a, b) => a.at - b.at);
      for (const timer of due) {
        if (pending.delete(timer)) timer.callback();
      }
    },
  };
}

// 替换传输层和时钟，实际执行服务端注册的 Socket 请求、结算和广播逻辑。
function table(stacks, settings = {}) {
  const clock = createClock();
  const io = new EventEmitter();
  const sockets = new Map();
  io.sockets = { sockets };
  io.to = (id) => ({
    emit(event, payload) {
      const socket = sockets.get(id);
      socket.events.push(event);
      if (event === 'state') socket.latest = JSON.parse(JSON.stringify(payload));
    },
  });
  const module = { exports: {} };
  vm.runInNewContext(serverSource, {
    module, __dirname: path.dirname(serverFile), process, console,
    require(name) {
      if (name === 'socket.io') return { Server: class { constructor() { return io; } } };
      if (name === 'perf_hooks') return { performance: clock.performance };
      return serverRequire(name);
    },
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  }, { filename: serverFile });

  let nextId = 1;
  function connect() {
    const socket = new EventEmitter();
    socket.id = String(nextId++);
    socket.request = { socket: { remoteAddress: '192.0.2.1' }, headers: {} };
    socket.events = [];
    socket.disconnect = () => {
      sockets.delete(socket.id);
      socket.emit('disconnect');
    };
    sockets.set(socket.id, socket);
    io.emit('connection', socket);
    return socket;
  }
  const clients = stacks.map(connect);
  const names = ['A', 'B', 'C'];
  const { code, token } = request(clients[0], 'create_room', { name: names[0], settings });
  const tokens = [token];
  for (let seat = 1; seat < clients.length; seat++) {
    tokens.push(request(clients[seat], 'join_room', { code, name: names[seat] }).token);
  }
  const room = module.exports.rooms.get(code);
  stacks.forEach((chips, seat) => {
    room.players[seat].chips = chips;
    room.session.get(names[seat]).buyIn = chips;
  });
  room.economyTotal = stacks.reduce((sum, chips) => sum + chips, 0);
  return {
    room, clock, clients,
    start() { request(clients[0], 'start_game'); },
    act(type, amount) { request(clients[room.turnSeat], 'action', { type, amount }); },
    reconnect(seat) {
      clients[seat] = connect();
      request(clients[seat], 'join_room', { code, name: names[seat], token: tokens[seat] });
      return clients[seat];
    },
  };
}

function request(socket, event, payload, expectedError) {
  let result;
  assert.ok(socket.emit(event, payload, (reply) => {
    socket.events.push('ack');
    result = reply;
  }), `缺少 ${event} 请求处理器`);
  assert.equal(result?.ok, expectedError === undefined, `${event}: ${result?.err}`);
  if (expectedError !== undefined) assert.equal(result.err, expectedError);
  return result;
}

// 提取生产 state 监听、计时逻辑及操作区渲染，夹具只替换无关页面功能。
function turnUi(now) {
  let monotonicNow = 1_000;
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) {
      const classes = new Set(['hidden']);
      elements.set(id, {
        innerHTML: '',
        classList: {
          add: name => classes.add(name),
          remove: name => classes.delete(name),
          contains: name => classes.has(name),
          toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
        },
      });
    }
    return elements.get(id);
  }
  let onState;
  let tick;
  let sounds = 0;
  const vibrations = [];
  const context = {
    state: null, mySeat: -1,
    activeRoomCode: '', lobbyExpectedRoom: '', resultDetailOpen: false,
    roomRecovery: { acceptState() {} }, render: () => context.renderMyArea(),
    socket: { on(event, handler) { assert.equal(event, 'state'); onState = handler; } },
    Date: { now: () => now },
    performance: { now: () => monotonicNow },
    setInterval(callback, ms) {
      assert.ok(ms >= 250 && ms <= 500);
      assert.equal(tick, undefined, '同一页面只应保留一个计时器');
      tick = callback;
      return 1;
    },
    clearInterval() { tick = undefined; },
    document: { getElementById: element },
    cfg: () => context.state.settings || {},
    renderHeroSeat() {}, cardEl() {}, waitingTipText() {}, updateActionBar() {},
    raiseContextKey() {}, hideRaisePanel() {}, resetFoldBtn() {},
    raiseOpen: false, foldContext: '',
    sfx: { turn() { sounds++; } }, navigator: { vibrate: ms => vibrations.push(ms) },
  };
  const stateHandler = clientSource.match(/^socket\.on\('state', \(s\) => \{[\s\S]*?^\}\);/m)[0];
  const timerCode = clientSource.slice(clientSource.indexOf('let lastTurnKey ='), clientSource.indexOf('function renderTableInfo'));
  const renderMyArea = clientSource.match(/^function renderMyArea\(\) \{[\s\S]*?^\}/m)[0];
  vm.runInNewContext(`${stateHandler}\n${timerCode}\n${renderMyArea}`, context);
  element('my-cards').appendChild = () => {};
  return {
    receive: onState, vibrations,
    elapse(ms) { now += ms; monotonicNow += ms; },
    jumpWallClock(ms) { now += ms; },
    tick() { assert.ok(tick, '应有待刷新的计时器'); tick(); },
    get active() { return !!tick; },
    get sounds() { return sounds; },
    get hidden() { return element('turn-timer').classList.contains('hidden'); },
    get seconds() { return Number(element('turn-timer').innerHTML.match(/<b>(\d+)<\/b>/)?.[1]); },
  };
}

function testClockAndTurnSequence() {
  const game = table([2000, 2000]);
  const { room, clock, clients } = game;
  const waiting = clients[0].latest;
  assert.equal(waiting.turnDeadline, 0);
  assert.equal(waiting.turnSeq, 0);
  const { info } = request(clients[1], 'room_info', { code: room.code });
  for (const key of ['turnDeadline', 'turnSeq', 'serverNow']) {
    assert.equal(Object.hasOwn(info, key), false, `room_info 不应公开 ${key}`);
  }
  game.start();
  const first = clients[0].latest;
  game.act('raise', 60);
  const other = clients[0].latest;
  game.act('raise', 180);
  const second = clients[0].latest;
  assert.deepEqual([first.turnSeat, other.turnSeat, second.turnSeat], [0, 1, 0]);
  for (const state of [first, other, second]) {
    assert.equal(state.stage, 'preflop');
    assert.equal(state.handNumber, first.handNumber);
    assert.equal(state.serverNow, clock.now);
    assert.equal(state.turnDeadline, state.serverNow + 45_000);
  }
  assert.ok(first.turnSeq > 0 && first.turnSeq < other.turnSeq && other.turnSeq < second.turnSeq);
  assert.equal(second.turnDeadline, room.turnDeadline);

  const ui = turnUi(clock.now + 60_000);
  ui.receive(first);
  assert.equal(ui.hidden, false);
  assert.equal(ui.seconds, 45);
  assert.equal(ui.sounds, 1);
  ui.receive(other);
  assert.equal(ui.hidden, true);
  ui.receive(second);
  assert.equal(ui.hidden, false);
  assert.equal(ui.seconds, 45);
  assert.equal(ui.sounds, 2);

  clock.elapse(31_000);
  clients[0].disconnect();
  clock.elapse(2_000);
  ui.elapse(33_000); // 模拟后台期间没有刷新页面。
  const rejoined = game.reconnect(0).latest;
  assert.equal(rejoined.turnSeq, second.turnSeq);
  assert.equal(rejoined.turnDeadline - rejoined.serverNow, 12_000);
  ui.receive(rejoined);
  assert.equal(ui.seconds, 12);
  assert.equal(ui.sounds, 2);
  assert.deepEqual(ui.vibrations, [120, 120]);

  ui.receive({ ...rejoined, turnDeadline: rejoined.serverNow + 6_000 });
  assert.equal(ui.seconds, 6, '同一行动的更正截止时间应立即生效');
  assert.equal(ui.sounds, 2);
  ui.receive({ ...rejoined, serverNow: null, turnDeadline: rejoined.serverNow + 6_000 });
  assert.equal(ui.seconds, 6, '同一行动缺少服务器时间时沿用正在运行的倒计时');
  ui.jumpWallClock(-30_000);
  ui.tick();
  assert.equal(ui.seconds, 6, '系统时钟回拨不改变行动剩余时间');
  ui.elapse(4_500);
  ui.tick();
  assert.equal(ui.seconds, 2, '后台跳过多次刷新后按实际经过时间显示');
  ui.jumpWallClock(60_000);
  ui.tick();
  assert.equal(ui.seconds, 2, '系统时钟前跳不改变行动剩余时间');
  ui.elapse(1_500);
  ui.tick();
  assert.equal(ui.hidden, true);
  assert.equal(ui.active, false);

  game.act('fold');
  assert.equal(clients[0].latest.turnDeadline, 0);
  assert.equal(room.turnDeadline, 0);
  assert.equal(clients[0].latest.turnSeq, second.turnSeq, '结算清除截止时间时保留行动序号');
  request(clients[0], 'next_hand');
  assert.ok(clients[0].latest.turnSeq > second.turnSeq, '新一手的行动序号继续递增');
  return [first, other, second];
}

function testLegacyClient(states) {
  const ui = turnUi(0);
  const [first, other, second] = states.map(({ turnSeq, turnDeadline, serverNow, ...state }) => state);
  ui.receive(first);
  assert.equal(ui.hidden, false);
  assert.equal(ui.seconds, 45);
  assert.equal(ui.sounds, 1);
  ui.elapse(4_000);
  ui.tick();
  assert.equal(ui.seconds, 41);
  ui.receive(first);
  assert.equal(ui.seconds, 41, '旧服务端的重复广播不重置本地截止时间');
  ui.receive(other);
  assert.equal(ui.hidden, true);
  ui.receive(second);
  assert.equal(ui.hidden, false);
  assert.equal(ui.seconds, 45);
  assert.equal(ui.sounds, 2, '缺少行动序号时，同街二次行动也应再次提示');

  const { serverNow, ...missingServerNow } = states[0];
  const unsyncedUi = turnUi(serverNow + 60_000);
  unsyncedUi.receive(missingServerNow);
  assert.equal(unsyncedUi.hidden, false, '仅缺服务器时间时也应显示倒计时');
  assert.equal(unsyncedUi.seconds, 45);
  unsyncedUi.elapse(1_000);
  unsyncedUi.tick();
  assert.equal(unsyncedUi.seconds, 44);
}

function testDisconnectGrace() {
  const game = table([2000, 2000]);
  const { clock, clients, room } = game;
  game.start();
  const { turnDeadline, turnSeq } = room;
  clock.elapse(44_700);
  clients[0].disconnect();
  assert.equal(room.turnDeadline, turnDeadline);
  assert.equal(room.timer.at - clock.performance.now(), 300);
  assert.equal(room.turnSeq, turnSeq);
  const graceTimer = room.timer;
  clock.elapse(100);
  game.reconnect(0);
  assert.notEqual(room.timer, graceTimer, '重连后按原剩余时间恢复行动计时器');
  assert.equal(room.timer.at - clock.performance.now(), 200, '恢复不足一秒的原剩余时间');
  clients[0].disconnect();
  assert.equal(room.turnDeadline, turnDeadline, '反复断线不延长保护窗');

  // 原截止已过才断线，新保护计时器还剩 1 毫秒时立即重连。
  game.reconnect(0);
  clock.elapse(201);
  clients[0].disconnect();
  assert.equal(room.preGrace.deadline, clock.now - 1);
  assert.equal(room.turnDeadline, clock.now + 1);
  assert.equal(game.reconnect(0).latest.stage, 'handover');
  assert.equal(room.timer, null);
  assert.equal(room.turnDeadline, 0);
  assert.equal(room.turnSeq, turnSeq);
  assert.equal(room.preGrace, null);
  assert.ok(room.handActions.some(action => action.seat === 0 && action.label === '自动弃牌'));

  const normal = table([2000, 2000]);
  normal.start();
  const originalDeadline = normal.room.turnDeadline;
  const originalSeq = normal.room.turnSeq;
  normal.clock.elapse(13_000);
  normal.clock.jumpWallClock(60_000);
  normal.clients[0].disconnect();
  assert.equal(normal.room.turnDeadline - normal.clock.now, 8_000);
  normal.clock.elapse(2_000);
  const restored = normal.reconnect(0).latest;
  assert.equal(restored.turnDeadline - restored.serverNow, 30_000);
  assert.equal(normal.room.turnDeadline, originalDeadline);
  assert.equal(normal.room.timer.at - normal.clock.performance.now(), 30_000);
  assert.equal(normal.room.turnSeq, originalSeq);

  normal.clock.jumpWallClock(-60_000);
  normal.clients[0].disconnect();
  normal.clock.elapse(8_000); // 保护窗已到期，故意不执行排队中的定时器回调。
  assert.equal(normal.room.turnDeadline, normal.clock.now);
  assert.equal(normal.room.preGrace.deadline - normal.clock.now, 22_000);
  assert.equal(normal.room.stage, 'preflop');
  normal.clock.jumpWallClock(-60_000);
  const rejoined = normal.reconnect(0).latest;
  assert.equal(rejoined.players[0].connected, true);
  assert.equal(rejoined.stage, 'handover');
  assert.equal(rejoined.turnDeadline, 0, '保护窗结束后不能恢复仍有 22 秒的原截止时间');
  assert.equal(normal.room.timer, null);
  assert.equal(normal.room.preGrace, null);
  assert.ok(normal.room.handActions.some(action => action.seat === 0 && action.label === '自动弃牌'));
}

function testServerClockJump() {
  const game = table([2000, 2000]);
  const { room, clock, clients } = game;
  game.start();
  assert.equal(room.turnSeat, 0);
  const chips = room.players[0].chips;
  const callAmount = room.currentBet - room.players[0].roundBet;
  assert.ok(callAmount > 0);

  clock.elapse(1_000);
  clock.jumpWallClock(60_000);
  clients[1].disconnect(); // 触发广播，行动者继续使用原来的计时器。
  const { serverNow, turnDeadline } = clients[0].latest;
  request(clients[0], 'action', { type: 'call' });
  assert.equal(serverNow, clock.now);
  assert.equal(turnDeadline - serverNow, 44_000);
  assert.equal(room.players[0].chips, chips - callAmount);
  assert.equal(room.players[0].folded, false);
  assert.equal(room.turnSeat, 1);
}

function testLateManualAction() {
  const game = table([2000, 2000]);
  const { room, clock, clients } = game;
  game.start();
  assert.equal(room.turnSeat, 0);
  const chips = room.players[0].chips;
  clock.elapse(room.turnDeadline - clock.now + 1);
  clock.jumpWallClock(-60_000);

  request(clients[0], 'action', { type: 'call' }, '本轮行动已超时');
  assert.equal(clients[0].latest.stage, 'handover', '拒绝迟到跟注的同时立即广播结算');
  assert.equal(room.results.forfeit, true);
  assert.equal(room.players[0].chips, chips, '迟到的跟注不扣筹码');
  assert.equal(room.handActions.at(-1).label, '自动弃牌');
  assert.equal(room.timer, null);
}

function rigShowdown(room) {
  const card = (r, s) => ({ r, s });
  room.players[0].hole = [card(2, 's'), card(2, 'h')];
  room.players[1].hole = [card(14, 's'), card(14, 'h')];
  if (room.players[2]) room.players[2].hole = [card(10, 's'), card(10, 'h')];
  room.deck = [card(3, 's'), card(5, 'h'), card(7, 'c'), card(9, 'd'), card(11, 's')];
}

function testSettlementAndReconnect() {
  for (const [stacks, rebuyAllowed, disconnect, remainingChips, paused] of [
    [[100, 2000], true, true, 0],
    [[2000, 100], true, true, 1900],
    [[100, 2000], false, false, 0],
    [[100, 2000], false, false, 0, true],
  ]) {
    const game = table(stacks, { rebuyAllowed });
    const { room, clock, clients } = game;
    game.start();
    if (paused) request(clients[0], 'set_next_hand_paused', { paused: true });
    rigShowdown(room);
    game.act(stacks[0] === 100 ? 'allin' : 'raise', 100);
    if (disconnect) clients[0].disconnect();
    game.act('call');
    assert.equal(room.stage, 'handover');
    assert.equal(room.results.forfeit, false);
    assert.equal(room.results.pots[0].winners[0].seat, 1);
    assert.equal(room.players[0].chips, remainingChips);
    assert.equal(room.players[0].connected, !disconnect);
    assert.equal(clients[1].latest.gameOver, !rebuyAllowed);
    assert.equal(room.gameOver, !rebuyAllowed);
    assert.equal(room.nextHandTimer, null);
    if (!rebuyAllowed) continue;

    assert.ok(room.logs.includes(remainingChips === 0
      ? '等待筹码为 0 的玩家重买后继续' : '等待离线或暂离玩家返回后继续'));
    const rejoined = game.reconnect(0);
    if (remainingChips === 0) {
      assert.equal(rejoined.latest.gameOver, false);
      assert.equal(room.nextHandTimer, null);
      rejoined.events.length = 0;
      request(rejoined, 'rebuy');
      assert.deepEqual(rejoined.events, ['ack', 'state']);
      assert.equal(rejoined.latest.players[0].chips, room.settings.startChips);
    }
    assert.ok(room.nextHandTimer, '玩家恢复开局资格后应有自动开局排期');
    clock.elapse(room.nextHandDeadline - clock.now);
    clock.runDue();
    assert.equal(room.handNumber, 2);
    assert.equal(room.stage, 'preflop');
    assert.equal(room.players[0].inHand, true);
  }
}

function testPausedGameOverOnLeave() {
  const game = table([100, 2000]);
  const { room, clients } = game;
  game.start();
  rigShowdown(room);
  game.act('allin');
  game.act('call');
  assert.equal(room.players[0].chips, 0);
  request(clients[0], 'set_next_hand_paused', { paused: true });
  assert.equal(room.gameOver, false);

  request(clients[1], 'leave_room');
  assert.equal(room.nextHandPaused, true);
  assert.equal(room.gameOver, true);
  assert.equal(clients[0].latest.gameOver, true, '留在桌上的玩家应收到终局状态');
  assert.equal(room.nextHandTimer, null);
  assert.equal(room.nextHandDeadline, 0);

  const { economyTotal } = room;
  request(clients[0], 'rebuy', undefined, '本场游戏已结束，无法重买');
  assert.equal(room.gameOver, true);
  assert.equal(room.players[0].chips, 0);
  assert.equal(room.economyTotal, economyTotal);
}

function testRebuyPreservesIntermission() {
  for (const paused of [false, true]) {
    const game = table([100, 2000, 2000]);
    const { room, clock, clients } = game;
    game.start();
    rigShowdown(room);
    game.act('allin');
    game.act('call');
    game.act('call');
    for (let i = 0; i < 6; i++) game.act('check');
    assert.equal(room.stage, 'handover');
    assert.equal(room.players[0].chips, 0);
    assert.ok(room.nextHandTimer && room.nextHandDeadline > clock.now);
    if (paused) request(clients[0], 'set_next_hand_paused', { paused: true });
    const { nextHandTimer, nextHandDeadline, economyTotal } = room;
    clock.elapse(1_000);
    clients.forEach(client => { client.events.length = 0; });
    request(clients[0], 'rebuy');
    assert.equal(room.nextHandTimer, nextHandTimer);
    assert.equal(room.nextHandDeadline, nextHandDeadline);
    assert.equal(room.nextHandPaused, paused);
    assert.equal(room.players[0].chips, room.settings.startChips);
    assert.equal(room.economyTotal, economyTotal + room.settings.startChips);
    assert.equal(room.players.reduce((sum, player) => sum + player.chips, 0), room.economyTotal);
    assert.deepEqual(clients.map(client => client.events), [['ack', 'state'], ['state'], ['state']]);
    assert.equal(clients[0].latest.nextHandDeadline, nextHandDeadline);
  }
}

const states = testClockAndTurnSequence();
console.log('通过 C1 单调行动时钟、系统时钟跳变与同街再次行动提醒');
testLegacyClient(states);
console.log('通过 C1 旧客户端状态字段回退');
testDisconnectGrace();
console.log('通过 C2 断线时限与重连恢复');
testServerClockJump();
console.log('通过 C2 服务端时钟前跳后合法跟注仍然生效');
testLateManualAction();
console.log('通过 C2 服务端时钟回拨后仍拒绝超时手动行动并立即结算');
testSettlementAndReconnect();
console.log('通过 C3 结算瞬断保留续局资格及禁重买结束');
testPausedGameOverOnLeave();
console.log('通过 C3 局间暂停期间主动离桌仍判定终局，且终局禁止重买');
testRebuyPreservesIntermission();
console.log('通过 C4 重买保留局间倒计时、暂停状态和广播顺序');
