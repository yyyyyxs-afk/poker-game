'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const hand = require('../poker-hand');
const { createPokerEngine } = require('../poker-engine');
const { createRoom, compactLeftPlayers } = require('../room-state');

function standalone() {
  assert.doesNotMatch(fs.readFileSync(require.resolve('../poker-engine'), 'utf8'),
    /require\s*\(\s*['"](?:express|socket\.io)['"]/);
  const noop = () => {};
  const engine = createPokerEngine({
    MIN_PLAYERS: 2, MAX_PLAYERS: 6, compactLeftPlayers,
    setTurn(room, seat) { room.turnSeat = seat; },
    clearTurnTimer: noop, broadcast: noop, scheduleNextHandIfReady: noop,
    scheduleRetainedRoomCleanup: noop,
  });
  for (const count of [2, 3]) {
    const room = createRoom(new Map(), 'A');
    room.mode = count === 2 ? 'classic' : 'short';
    for (const name of 'ABC'.slice(0, count)) {
      room.players.push({ name, connected: true, chips: 1000 });
      room.session.set(name, { hands: 0, wins: 0, buyIn: 1000 });
    }
    engine.startHand(room);
    for (const stage of ['preflop', 'flop', 'turn', 'river']) {
      for (let i = 0; i < count; i++) {
        assert.equal(room.stage, stage);
        const seat = room.turnSeat;
        const action = i === 0 ? 'raise' : 'call';
        assert.deepEqual(engine.applyAction(room, seat, action, 40), { ok: true });
      }
    }
    assert.equal(room.stage, 'handover');
    assert.equal(room.turnSeat, -1);
    assert.equal(room.community.length, 5);
    assert.equal(room.results.showdown.length, count);
    assert.equal(room.results.pots[0].amount, count * 160);
    assert.equal(room.players.reduce((n, p) => n + p.chips, 0), count * 1000);
    assert.equal(room.results.changes.reduce((n, p) => n + p.delta, 0), 0);
  }
  for (const name of ['express', 'socket.io', '../server']) assert.equal(require.cache[require.resolve(name)], undefined);
  console.log('E2 独立引擎两人、三人四街下注与摊牌守恒通过');
}

function handChecks(api) {
  for (const key of ['newDeck', 'score5', 'describeScore', 'evaluate7', 'computePots', 'oddChipWinnerOrder', 'awardPot']) {
    assert.equal(hand[key], api[key]);
  }
  for (const [mode, min] of [['classic', 2], ['short', 6]]) {
    const deck = hand.newDeck(mode);
    assert.equal(deck.length, (15 - min) * 4);
    assert.equal(new Set(deck.map(hand.cardText)).size, deck.length);
    assert.equal(Math.min(...deck.map(c => c.r)), min);
    const cards = [14, 13, 12, 11, 10, 9, 8].map(r => ({ r, s: 'h' }));
    assert.deepEqual(hand.evaluate7(cards, mode), api.evaluate7(cards, mode));
    assert.deepEqual(hand.evaluate7(cards, mode).score, [8, 14, 0, 0, 0, 0]);
    const room = { mode, dealerSeat: 0, players: [50, 50, 101].map((totalBet, i) =>
      ({ chips: 0, totalBet, folded: i === 2 })) };
    assert.deepEqual(hand.computePots(room), [{ amount: 201, eligible: [0, 1], contributors: 3 }]);
    assert.deepEqual([...hand.awardPot(room, 201, [0, 1])], [[0, 100], [1, 101]]);
    assert.deepEqual(room.players.map(p => p.chips), [100, 101, 0]);
  }
  console.log('E1 双模式牌堆、牌力、死钱合并、零头分池与原导出通过');
}

async function limits() {
  const { server, io, rooms, applyAction, __test } = require('../server');
  const { io: connect } = require('socket.io-client');
  const { sweepIdleRooms, MAX_ROOMS, IDLE_ROOM_MS } = __test;
  assert.equal(MAX_ROOMS, 2);
  assert.equal(IDLE_ROOM_MS, 60000);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const clients = Array.from({ length: 3 }, () => connect('http://127.0.0.1:' + server.address().port,
    { transports: ['websocket'], reconnection: false }));
  const [a, b, c] = clients;
  const request = (client, event, data = {}) => client.timeout(3000).emitWithAck(event, data);
  async function create(client) {
    const res = await request(client, 'create_room', { name: '玩家' });
    assert.ok(res.ok, res.err);
    return rooms.get(res.code);
  }
  try {
    const first = await create(a);
    const second = await create(b);
    assert.deepEqual(await request(c, 'create_room', { name: '第三人' }),
      { ok: false, err: '当前房间数已达服务器上限，请稍后再试' });
    assert.deepEqual([...rooms.keys()], [first.code, second.code]);
    assert.ok((await request(a, 'leave_room')).ok);
    assert.equal(rooms.size, 1);
    const third = await create(c);
    assert.equal(rooms.size, 2);
    console.log('E3 满房拒绝、离开释放与再次建房通过');

    second.lastActivityAt = 1;
    assert.ok((await request(b, 'chat_message', { text: '在桌' })).ok);
    assert.ok(second.lastActivityAt > 1);
    const closed = new Promise(resolve => c.once('room_closed', resolve));
    third.lastActivityAt = 1;
    const replacement = await create(a); // 触顶时自动清扫
    assert.deepEqual(await closed, { code: third.code });
    assert.equal(rooms.size, 2);
    assert.equal(rooms.get(second.code), second);
    assert.equal(rooms.has(third.code), false);

    for (const stage of ['waiting', 'handover', 'showdown']) {
      const room = stage === 'waiting' ? replacement : await create(c);
      room.stage = stage;
      room.gameOver = stage === 'showdown';
      room.lastActivityAt = 100;
      const timer = () => setTimeout(() => assert.fail('房间定时器未取消'), 30000);
      room.timer = timer();
      room.nextHandTimer = timer();
      room.waitingCleanupTimer = timer();
      room.tournament = { blindTimer: timer() };
      room.players[0].tournamentOfflineTimer = timer();
      sweepIdleRooms(100 + IDLE_ROOM_MS - 1);
      assert.ok(rooms.has(room.code));
      sweepIdleRooms(100 + IDLE_ROOM_MS);
      assert.equal(rooms.has(room.code), false);
      for (const handle of [room.timer, room.nextHandTimer, room.waitingCleanupTimer,
        room.tournament.blindTimer, room.players[0].tournamentOfflineTimer]) assert.equal(handle, null);
    }
    assert.ok((await request(c, 'join_room', { code: second.code, name: '同桌' })).ok);
    assert.ok((await request(b, 'start_game')).ok);
    assert.equal(second.stage, 'preflop');
    const turnTimer = second.timer;
    assert.ok(turnTimer);
    second.lastActivityAt = 1;
    for (const stage of ['preflop', 'flop', 'turn', 'river']) {
      second.stage = stage;
      second.gameOver = stage !== 'preflop';
      sweepIdleRooms();
      assert.equal(rooms.get(second.code), second);
      assert.equal(second.timer, turnTimer);
    }
    second.stage = 'preflop';
    second.gameOver = false;
    console.log('E4 活动续期、回收边界、通知与连接复用、定时器和下注街保护通过');

    assert.ok(applyAction(second, second.turnSeat, 'fold').ok);
    const other = await create(a);
    second.lastActivityAt = other.lastActivityAt = 1;
    const faulty = io.sockets.sockets.get(second.players[0].socketId);
    const peer = clients.find(client => client.id === second.players[1].socketId);
    const notified = new Promise(resolve => peer.once('room_closed', resolve));
    const emit = faulty.emit;
    let attempted = false;
    faulty.emit = function (event, ...args) {
      if (event !== 'room_closed') return emit.call(this, event, ...args);
      attempted = true;
      throw new Error('模拟关房通知失败');
    };
    try {
      assert.doesNotThrow(() => sweepIdleRooms());
    } finally {
      faulty.emit = emit;
    }
    assert.ok(attempted);
    assert.equal(rooms.size, 0);
    assert.deepEqual(await notified, { code: second.code });
    console.log('E5 单个通知失败不影响同桌通知和后续房间清扫通过');

    const pending = await create(a);
    assert.ok((await request(b, 'join_room', { code: pending.code, name: '同桌' })).ok);
    assert.ok((await request(a, 'start_game')).ok);
    const callbacks = new Map();
    const schedule = global.setTimeout;
    global.setTimeout = (callback, ...args) => {
      const handle = schedule(callback, ...args);
      callbacks.set(handle, callback);
      return handle;
    };
    try {
      assert.ok(applyAction(pending, pending.turnSeat, 'fold').ok);
    } finally {
      global.setTimeout = schedule;
    }
    const timer = pending.nextHandTimer;
    const late = callbacks.get(timer);
    const hands = pending.handNumber;
    assert.equal(typeof late, 'function');
    assert.equal(pending.stage, 'handover');
    const deadline = pending.nextHandDeadline;
    const newer = setTimeout(() => {}, 30000);
    pending.nextHandTimer = newer;
    try {
      late();
      assert.equal(pending.nextHandTimer, newer);
      assert.equal(pending.nextHandDeadline, deadline);
      assert.equal(pending.handNumber, hands);
    } finally {
      clearTimeout(newer);
      pending.nextHandTimer = timer;
    }
    pending.lastActivityAt = 1;
    sweepIdleRooms();
    assert.equal(pending.nextHandTimer, null);
    late();
    assert.equal(rooms.size, 0);
    assert.equal(pending.handNumber, hands);
    assert.equal(pending.timer, null);
    // 即使句柄仍匹配，已销毁的房间也不能再发牌。
    pending.nextHandTimer = timer;
    late();
    assert.equal(pending.nextHandTimer, null);
    assert.equal(pending.handNumber, hands);
    assert.equal(pending.timer, null);
    console.log('E6 销毁后迟到的自动开局回调不会重新发牌或启动行动计时通过');

    const idle = await create(a);
    assert.ok((await request(b, 'join_room', { code: idle.code, name: '同桌' })).ok);
    assert.ok((await request(b, 'sit_out')).ok);
    for (const event of ['start_game', 'next_hand', 'export_session']) {
      if (event === 'next_hand') idle.stage = 'handover';
      idle.lastActivityAt = 1;
      const exporting = event === 'export_session';
      const rejected = await request(b, event, exporting ? { invalid: true } : {});
      assert.equal(rejected.ok, false);
      assert.equal(idle.lastActivityAt, 1);
      const before = Date.now();
      const result = await request(exporting ? b : a, event);
      assert.ok(result.ok, result.err);
      if (exporting) assert.ok(result.csv);
      assert.equal(idle.stage, 'waiting');
      assert.ok(idle.lastActivityAt >= before, event);
      sweepIdleRooms();
      assert.equal(rooms.get(idle.code), idle);
    }
    console.log('E7 暂离时有效开局、下一手和战绩导出续期，被拒请求不续期通过');
  } finally {
    await io.close();
    clients.forEach(client => client.close());
  }
  assert.equal(rooms.size, 0);
}

function main() {
  standalone();
  handChecks(require('../server'));
  const env = { ...process.env, POKER_MAX_ROOMS: '2', POKER_IDLE_ROOM_MS: '60000' };
  for (const [name, values] of [['POKER_MAX_ROOMS', ['0', 'abc', '10001']],
    ['POKER_IDLE_ROOM_MS', ['', '0', '1.5', '9007199254740992']]]) {
    for (const value of values) {
      const result = spawnSync(process.execPath, ['-e', 'require(' + JSON.stringify(require.resolve('../server')) + ')'],
        { env: { ...env, [name]: value }, encoding: 'utf8', timeout: 5000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(name));
    }
  }
  const child = spawnSync(process.execPath, [__filename, '--limits'], { env, stdio: 'inherit', timeout: 20000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
}

if (process.argv[2] === '--limits') limits().catch(err => { console.error(err); process.exitCode = 1; });
else main();
