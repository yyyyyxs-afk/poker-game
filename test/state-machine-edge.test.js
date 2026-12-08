const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { io: connect } = require('socket.io-client');

// 临时服务只监听回环地址。给每桌独立的测试来源，避免共用同一建房配额。
process.env.POKER_TRUSTED_PROXIES = '127.0.0.1';
const { server, io, rooms, applyAction, __test: { showdown } } = require('../server');
const squid = require('../squid');

const sockets = [];
let nextTableAddress = 1;

async function request(socket, event, payload = null) {
  const result = await socket.timeout(3000).emitWithAck(event, payload);
  assert.equal(result.ok, true, `${event}: ${result.err}`);
  return result;
}

async function open(address) {
  const socket = connect(`http://127.0.0.1:${server.address().port}`, {
    transports: ['websocket'],
    extraHeaders: { 'X-Forwarded-For': address },
    reconnection: false,
    timeout: 3000,
  });
  sockets.push(socket);
  socket.on('state', (state) => { socket.latest = state; });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  return socket;
}

function setStacks(room, stacks) {
  room.players.forEach((player, seat) => {
    player.chips = stacks[seat];
    room.session.get(player.name).buyIn = player.chips;
  });
  room.economyTotal = stacks.reduce((sum, chips) => sum + chips, 0);
}

async function table(stacks, config = {}) {
  const address = `192.0.2.${nextTableAddress++}`;
  const clients = [await open(address)];
  const { code } = await request(clients[0], 'create_room', { name: 'A', ...config });
  for (const name of ['B', 'C', 'D'].slice(0, stacks.length - 1)) {
    const client = await open(address);
    await request(client, 'join_room', { code, name });
    clients.push(client);
  }
  const room = rooms.get(code);
  setStacks(room, stacks);
  return { room, clients, address };
}

async function waitFor(predicate, description) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, description);
    await delay(10);
  }
}

function act(clients, seat, type, amount) {
  return request(clients[seat], 'action', { type, amount });
}

async function assertBalances(room, observer) {
  const { handNumber, stage } = room;
  await waitFor(() => observer.latest?.handNumber === handNumber && observer.latest.stage === stage,
    `未收到第 ${handNumber} 手的 ${stage} 状态`);
  const unsettled = stage !== 'handover';
  const total = room.players.reduce((sum, p) => sum + squid.estate(p) + (unsettled ? p.totalBet : 0), 0);
  assert.equal(total, room.economyTotal, '服务端筹码总额守恒');
  assert.equal(observer.latest.economyTotal, total, '客户端筹码总额与服务端一致');
  assert.equal(observer.latest.session.reduce((sum, entry) => sum + entry.pl, 0), 0, '全场战绩零和');
  if (room.results) {
    assert.equal(room.results.changes.reduce((sum, entry) => sum + entry.delta, 0), 0, '本手结算零和');
  }
}

async function testSitOutSettlement() {
  for (const forfeit of [false, true]) {
    const { room, clients } = await table([2000, 2000]);
    await request(clients[0], 'start_game');
    if (forfeit) {
      // 非当前行动者弃牌，当前行动者直接赢池。
      await request(clients[1], 'sit_out');
    } else {
      for (let i = 0; room.stage !== 'handover'; i++) {
        assert.ok(i < 8, '跟注和过牌应在八次行动内完成摊牌');
        const seat = room.turnSeat;
        await act(clients, seat, room.players[seat].roundBet < room.currentBet ? 'call' : 'check');
      }
    }
    assert.equal(room.stage, 'handover');
    assert.equal(room.turnSeat, -1);
    assert.equal(room.results.forfeit, forfeit);
    assert.equal(room.community.length, forfeit ? 0 : 5);
    const { results, nextHandTimer, nextHandDeadline, economyTotal } = room;
    const snapshot = structuredClone(results);
    const stacks = room.players.map((p) => p.chips);
    const winner = results.pots[0].winners[0].seat;
    assert.ok(nextHandTimer || forfeit, '摊牌结算后已有下手倒计时');
    await request(clients[winner], 'sit_out');
    assert.equal(room.players[winner].sittingOut, true);
    assert.equal(room.players[winner].folded, false);
    assert.equal(room.nextHandTimer, nextHandTimer);
    assert.equal(room.nextHandDeadline, nextHandDeadline);
    assert.equal(room.economyTotal, economyTotal);
    assert.equal(room.results, results);
    assert.deepEqual(room.results, snapshot);
    assert.deepEqual(room.players.map((p) => p.chips), stacks);
    await assertBalances(room, clients[winner]);
  }

  const { room, clients } = await table([100, 2000]);
  await request(clients[0], 'start_game');
  await act(clients, 0, 'allin');
  assert.equal(room.players[0].allIn, true);
  assert.equal(room.turnSeat, 1);
  await request(clients[0], 'sit_out');
  assert.equal(room.players[0].sittingOut, true);
  assert.equal(room.players[0].folded, false);
  assert.equal(room.turnSeat, 1);
  await act(clients, 1, 'call');
  assert.equal(room.stage, 'handover');
  assert.deepEqual(room.results.showdown.map((p) => p.seat), [0, 1]);
  await assertBalances(room, clients[1]);
}

async function testSitOutBroadcastAndTimers() {
  {
    const { room, clients } = await table([2000, 2000, 2000]);
    await request(clients[0], 'start_game');
    assert.equal(room.turnSeat, 0);
    await request(clients[0], 'sit_out');
    assert.equal(room.stage, 'preflop');
    assert.equal(room.turnSeat, 1);
    for (const client of clients.slice(1)) {
      await waitFor(() => client.latest?.turnSeat === 1 && client.latest.players[0].folded,
        '其余客户端应收到当前行动者暂离后的新行动位');
      await assertBalances(room, client);
    }
  }

  for (const event of ['sit_out', 'leave_room', 'kick_player']) {
    const { room, clients } = await table([2000, 2000, 2000]);
    await request(clients[0], 'start_game');
    const { timer, turnSeat, turnDeadline } = room;
    assert.equal(turnSeat, 0);
    assert.ok(timer && turnDeadline > Date.now());
    if (event === 'kick_player') await request(clients[0], event, { seat: 1 });
    else await request(clients[1], event);
    assert.equal(room.players[1].folded, true, event);
    assert.deepEqual(room.queue, [0, 2], event);
    assert.equal(room.turnSeat, turnSeat, event);
    assert.equal(room.turnDeadline, turnDeadline, event);
    assert.equal(room.timer, timer, event);
    await waitFor(() => clients[0].latest?.players[1].folded, `${event} 后应广播弃牌状态`);
    await assertBalances(room, clients[0]);
    await act(clients, 0, 'fold');
    assert.equal(room.stage, 'handover');
    await assertBalances(room, clients[0]);
  }
}

function expireDisconnectTimer(room, seat, armedAfter, action, origDeadline = Infinity) {
  assert.equal(room.turnSeat, seat);
  assert.equal(room.players[seat].connected, false);
  assert.ok(room.turnDeadline >= Math.min(armedAfter + 8000, origDeadline)
    && room.turnDeadline <= Math.min(Date.now() + 8000, origDeadline),
    '断线保护窗最多 8 秒，且不得超过原截止时间');
  const actionCount = room.handActions.length;
  const expire = room.timer._onTimeout;
  clearTimeout(room.timer);
  expire();
  assert.ok(room.handActions.slice(actionCount).some((entry) => entry.seat === seat && entry.label === action));
}

async function testDisconnectedPlayers() {
  for (const count of [2, 3]) {
    const { room, clients } = await table(Array(count).fill(2000));
    await request(clients[0], 'start_game');
    const bb = count - 1;
    clients[bb].disconnect();
    await waitFor(() => !room.players[bb].connected, '大盲掉线事件应到达服务端');
    const armedAfter = Date.now();
    await act(clients, 0, 'raise', 500);
    if (count === 3) await act(clients, 1, 'call');
    assert.equal(room.stage, 'preflop');
    assert.equal(room.community.length, 0);
    assert.deepEqual(room.queue, [bb]);
    assert.equal(room.players[bb].roundBet, 20);
    assert.equal(applyAction(room, bb, 'call').ok, false, '离线玩家不能手动行动');
    await assertBalances(room, clients[0]);
    expireDisconnectTimer(room, bb, armedAfter, '自动弃牌');
    assert.equal(room.players[bb].folded, true);
    if (count === 2) {
      assert.equal(room.stage, 'handover');
      assert.equal(room.results.pots[0].winners[0].seat, 0);
    } else {
      assert.equal(room.stage, 'flop');
      assert.equal(room.community.length, 3);
      assert.equal(room.turnSeat, 1);
    }
    await assertBalances(room, clients[0]);
  }

  // 短牌单挑中，大盲已匹配下注时可以自动过牌，下一街仍要等其行动。
  const { room, clients } = await table([2000, 2000], { mode: 'short' });
  await request(clients[0], 'start_game');
  clients[1].disconnect();
  await waitFor(() => !room.players[1].connected, '短牌大盲应进入离线状态');
  const armedAfter = Date.now();
  await act(clients, 0, 'call');
  assert.equal(room.stage, 'preflop');
  const flopArmedAfter = Date.now();
  expireDisconnectTimer(room, 1, armedAfter, '自动过牌');
  assert.equal(room.stage, 'flop');
  assert.equal(room.community.length, 3);
  assert.deepEqual(room.queue, [1, 0]);
  assert.equal(room.players[1].folded, false);
  await assertBalances(room, clients[0]);
  expireDisconnectTimer(room, 1, flopArmedAfter, '自动过牌');
  assert.equal(room.stage, 'flop');
  assert.equal(room.turnSeat, 0);
  await assertBalances(room, clients[0]);
}

const card = (r, s) => ({ r, s });
const aces = [card(14, 'h'), card(14, 'd')];
const threeFive = [card(3, 'd'), card(5, 'c')];
const twoSeven = [card(2, 'h'), card(7, 'd')];
const showdownBoard = [card(2, 's'), card(3, 'h'), card(6, 'd'), card(11, 'c'), card(13, 's')];

function seedShowdown(room, entries) {
  setStacks(room, room.players.map((_, seat) => {
    const entry = entries[seat];
    return entry?.hole && entry.bet > 0 ? entry.bet : 2000;
  }));
  Object.assign(room, {
    stage: 'river',
    handNumber: room.handNumber + 1,
    dealerSeat: 0,
    community: [...showdownBoard],
  });
  room.players.forEach((p, seat) => {
    const entry = entries[seat];
    const totalBet = entry?.bet ?? 0;
    Object.assign(p, {
      handStartChips: p.chips,
      chips: p.chips - totalBet,
      totalBet,
      allIn: p.chips === totalBet,
      inHand: Boolean(entry),
      folded: !entry?.hole,
      hole: entry?.hole ?? [],
    });
  });
  showdown(room);
}

async function testDeadMoney() {
  const { room, clients } = await table([2000, 2000, 2000, 2000]);
  await request(clients[0], 'set_next_hand_paused', { paused: true });
  const scenarios = [
    { entries: [{ bet: 100, hole: aces }, { bet: 100, hole: threeFive }, { bet: 300 }, { bet: 100 }],
      pots: [[600, [[0, 600]]]] },
    { entries: [{ bet: 100, hole: threeFive }, { bet: 200, hole: twoSeven }, { bet: 300 }],
      pots: [[300, [[0, 300]]], [300, [[1, 300]]]] },
    { entries: [{ bet: 0, hole: aces }, { bet: 0, hole: threeFive }, { bet: 300 }],
      pots: [[300, [[0, 300]]]] },
    { entries: [{ bet: 100 }, { bet: 200 }], pots: [[300, []]] },
  ];
  for (const { entries, pots } of scenarios) {
    seedShowdown(room, entries);
    assert.equal(room.stage, 'handover');
    assert.deepEqual(room.results.pots.map((p) =>
      [p.amount, p.winners.map((w) => [w.seat, w.amountWon])]), pots);
    if (pots[0][1].length === 0) {
      assert.equal(room.results.noWinner, true);
      assert.deepEqual(room.results.refunds, [{ name: 'A', amount: 100 }, { name: 'B', amount: 200 }]);
    }
    await assertBalances(room, clients[0]);
  }
}

async function testHeadsUpBlinds() {
  for (const mode of ['classic', 'short']) {
    const { room, clients } = await table([2000, 2000, mode === 'short' ? 0 : 2000], { mode });
    if (mode === 'classic') await request(clients[2], 'sit_out');
    await request(clients[0], 'start_game');
    assert.deepEqual(room.players.filter((p) => p.inHand).map((p) => p.name), ['A', 'B']);
    const dealer = room.players[room.dealerSeat];
    assert.equal(dealer.isSB, true);
    assert.equal(dealer.isBB, false);
    assert.equal(room.players[1].isBB, true);
    assert.equal(room.turnSeat, room.dealerSeat);
    await assertBalances(room, clients[0]);
    await act(clients, 0, 'call');
    await act(clients, 1, 'check');
    assert.equal(room.stage, 'flop');
    assert.equal(room.turnSeat, 1);
    await assertBalances(room, clients[0]);
  }
}

const highBlinds = { startChips: 3200, smallBlind: 80, bigBlind: 160 };

async function testShortBlinds() {
  for (const mode of ['classic', 'short']) {
    for (const { stacks, settings, bets, call } of [
      { stacks: [10, 2000], bets: [10, 20] },
      { stacks: [300, 50], settings: highBlinds, bets: [80, 50] },
      { stacks: [300, 120], settings: highBlinds, bets: [120, 120], call: 40 },
    ]) {
      const { room, clients } = await table(stacks, { mode, settings });
      await request(clients[0], 'start_game');
      if (call) {
        assert.equal(room.stage, 'preflop');
        assert.equal(room.turnSeat, 0);
        assert.equal(room.currentBet - room.players[0].roundBet, call);
        await assertBalances(room, clients[0]);
        await act(clients, 0, 'call');
        assert.equal(room.results.actions.find((a) => a.label === '跟注 40')?.amount, call);
      }
      assert.equal(room.stage, 'handover');
      assert.equal(room.turnSeat, -1);
      assert.equal(room.community.length, 5);
      assert.deepEqual(room.players.map((p) => p.totalBet), bets);
      await assertBalances(room, clients[0]);
    }
  }

  // 鱿鱼房至少三人，先每人冻结 2 筹码，余下的 80/120 筹码由两位盲注全押。
  const { room, clients } = await table([302, 82, 122], { mode: 'squid', settings: highBlinds, squidPayment: 1 });
  await request(clients[0], 'start_game');
  assert.equal(room.stage, 'preflop');
  assert.equal(room.turnSeat, 0);
  assert.equal(room.currentBet, 120);
  await assertBalances(room, clients[0]);
  await act(clients, 0, 'call');
  assert.equal(room.stage, 'handover');
  assert.equal(room.turnSeat, -1);
  assert.equal(room.community.length, 5);
  assert.deepEqual(room.players.map((p) => p.totalBet), [120, 80, 120]);
  await assertBalances(room, clients[0]);
}

async function testSoleActorAfterRemoval() {
  for (const action of ['fold', 'sit_out', 'leave_room']) {
    const { room, clients } = await table([2000, 2000, 50], { settings: highBlinds });
    await request(clients[0], 'start_game');
    assert.equal(room.currentBet, 160);
    assert.equal(room.turnSeat, 0);
    assert.deepEqual(room.players.map((p) => p.roundBet), [0, 80, 50]);
    assert.equal(room.players[2].allIn, true);

    if (action === 'fold') {
      await act(clients, 0, 'fold');
    } else {
      if (action === 'leave_room') {
        // 先轮到小盲，再让非当前行动者的庄家离场。
        await act(clients, 0, 'call');
        assert.equal(room.turnSeat, 1);
      }
      await request(clients[0], action);
    }
    assert.equal(room.stage, 'handover', action);
    assert.equal(room.turnSeat, -1);
    assert.deepEqual(room.queue, []);
    assert.equal(room.results.forfeit, false);
    assert.equal(room.community.length, 5);
    assert.deepEqual(room.players.slice(1).map((p) => p.totalBet), [80, 50]);
    await assertBalances(room, clients[1]);
  }

  const { room, clients } = await table([2000, 2000, 120], { settings: highBlinds });
  await request(clients[0], 'start_game');
  assert.equal(room.currentBet, 160);
  await act(clients, 0, 'fold');
  assert.equal(room.stage, 'preflop');
  assert.equal(room.turnSeat, 1);
  assert.equal(room.currentBet, 120);
  assert.equal(room.currentBet - room.players[1].roundBet, 40);
  await act(clients, 1, 'call');
  assert.equal(room.stage, 'handover');
  assert.equal(room.results.forfeit, false);
  assert.equal(room.community.length, 5);
  assert.deepEqual(room.players.map((p) => p.totalBet), [0, 120, 120]);
  assert.equal(room.results.actions.find((a) => a.seat === 1 && a.label === '跟注 40')?.amount, 40);
  await assertBalances(room, clients[1]);
}

async function testGraceExpiresOnAction() {
  const { room, clients, address } = await table([2000, 2000]);
  await request(clients[0], 'start_game');
  await act(clients, 0, 'call');
  assert.equal(room.turnSeat, 1);
  const preflopDeadline = room.turnDeadline;
  assert.equal(room.settings.actionTime, 45);
  const { name, token } = room.players[1];
  const disconnectAt = Date.now();
  clients[1].disconnect();
  await waitFor(() => !room.players[1].connected, '大盲应进入断线保护');
  assert.deepEqual(room.preGrace, { seat: 1, deadline: preflopDeadline });
  expireDisconnectTimer(room, 1, disconnectAt, '自动过牌');
  assert.equal(room.stage, 'flop');
  assert.equal(room.turnSeat, 1);
  const flopDeadline = room.turnDeadline;
  assert.ok(flopDeadline < preflopDeadline, '翻牌应给尚未重连的大盲新的保护窗');

  const reconnected = await open(address);
  await request(reconnected, 'join_room', { code: room.code, name, token });
  assert.equal(room.turnDeadline, flopDeadline, '重连不能恢复翻牌前 45 秒的截止时间');
  assert.equal(room.preGrace, null);

  // 本街自动行动后仍在翻牌，旧截止时间也应立即清除。
  const disconnectAgainAt = Date.now();
  reconnected.disconnect();
  await waitFor(() => !room.players[1].connected, '大盲应再次进入断线保护');
  assert.deepEqual(room.preGrace, { seat: 1, deadline: flopDeadline });
  expireDisconnectTimer(room, 1, disconnectAgainAt, '自动过牌', flopDeadline);
  assert.equal(room.stage, 'flop');
  assert.equal(room.turnSeat, 0);
  assert.equal(room.preGrace, null);
}

async function testUncalledChipsDoNotCountAsWin() {
  const { room, clients } = await table([2000, 120], { settings: highBlinds });
  await request(clients[0], 'start_game');
  const [sb, bb] = room.players;
  assert.ok(sb.isSB && bb.isBB && bb.allIn);
  sb.hole = threeFive;
  bb.hole = aces;
  room.deck = [...showdownBoard].reverse();

  await act(clients, 0, 'raise', 300);
  assert.equal(room.stage, 'handover');
  assert.deepEqual(room.results.pots.map((p) =>
    [p.amount, p.winners.map((w) => [w.seat, w.amountWon])]), [
    [240, [[1, 240]]],
    [180, [[0, 180]]],
  ]);
  assert.equal(room.session.get(bb.name).wins, 1);
  assert.equal(room.session.get(sb.name).wins, 0);
  await assertBalances(room, clients[0]);
}

async function testSeatRemovalRecoversMissingTurn() {
  const { room, clients } = await table([2000, 2000, 2000]);
  await request(clients[0], 'start_game');
  assert.deepEqual(room.queue, [0, 1, 2]);
  clearTimeout(room.timer);
  room.timer = null;
  room.turnSeat = -1;
  room.turnDeadline = 0;

  await request(clients[1], 'sit_out');
  assert.equal(room.stage, 'preflop');
  assert.deepEqual(room.queue, [0, 2]);
  assert.equal(room.turnSeat, 0);
  assert.ok(room.timer && room.turnDeadline > Date.now());
  await act(clients, 0, 'call');
  await act(clients, 2, 'check');
  assert.equal(room.stage, 'flop');
  assert.equal(room.community.length, 3);
  await assertBalances(room, clients[0]);
}

async function testTournamentWithdrawalWithShortBigBlind() {
  {
    const { room, clients } = await table([2000, 2000, 5], { mode: 'tournament' });
    await request(clients[0], 'start_game');
    const [, sb, bb] = room.players;
    assert.ok(sb.isSB && bb.isBB && bb.allIn);
    assert.deepEqual([sb.roundBet, bb.roundBet, room.currentBet], [10, 5, 20]);
    sb.hole = aces;
    bb.hole = threeFive;
    room.deck = [...showdownBoard].reverse();

    await act(clients, 0, 'call');
    assert.equal(room.players[0].roundBet, 20);
    assert.equal(room.turnSeat, 1);
    await request(clients[0], 'leave_room');
    assert.equal(room.stage, 'handover');
    assert.equal(room.turnSeat, -1);
    assert.equal(room.results.forfeit, false);
    assert.deepEqual(room.community, showdownBoard);
    assert.deepEqual(room.results.pots.map((pot) =>
      pot.winners.map((winner) => [winner.name, winner.amountWon])), [[['B', 15]], [['B', 20]]]);
    await assertBalances(room, clients[1]);
  }

  {
    const { room, clients } = await table([2000, 2000, 15], { mode: 'tournament' });
    await request(clients[0], 'start_game');
    const { timer, turnDeadline } = room;
    assert.equal(room.turnSeat, 0);
    assert.equal(room.currentBet, 20);
    assert.ok(room.players[2].allIn);

    await request(clients[1], 'leave_room');
    assert.equal(room.stage, 'preflop');
    assert.equal(room.turnSeat, 0);
    assert.equal(room.currentBet, 15);
    assert.equal(room.turnDeadline, turnDeadline);
    assert.equal(room.timer, timer);
    await act(clients, 0, 'call');
    assert.equal(room.stage, 'handover');
    assert.equal(room.players[0].totalBet, 15);
    await assertBalances(room, clients[0]);
  }
}

async function testSidePotWithFoldedContributionCountsAsWin() {
  const { room, clients } = await table([100, 2000, 2000]);
  await request(clients[0], 'start_game');
  const [a, b, c] = room.players;
  a.hole = aces;
  b.hole = threeFive;
  c.hole = twoSeven;
  room.deck = [...showdownBoard].reverse();

  await act(clients, 0, 'allin');
  await act(clients, 1, 'raise', 200);
  await act(clients, 2, 'call');
  assert.equal(room.stage, 'flop');
  await act(clients, 1, 'raise', 300);
  await act(clients, 2, 'fold');
  assert.equal(room.stage, 'handover');
  assert.deepEqual(room.results.pots.map((pot) =>
    [pot.amount, pot.winners.map((winner) => [winner.name, winner.amountWon])]), [
    [300, [['A', 300]]],
    [200, [['B', 200]]],
    [300, [['B', 300]]],
  ]);
  assert.deepEqual([a, b, c].map(({ name }) => room.session.get(name).wins), [1, 1, 0]);
  await assertBalances(room, clients[0]);
}

async function main() {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    for (const [label, run] of [
      ['T1 局间及全押暂离', testSitOutSettlement],
      ['T2 暂离广播与行动计时', testSitOutBroadcastAndTimers],
      ['T3 断线玩家留在队列', testDisconnectedPlayers],
      ['T4 死钱边池与结算兜底', testDeadMoney],
      ['T5 单挑庄家与盲注位', testHeadsUpBlinds],
      ['T6 短盲全押与实际跟注额', testShortBlinds],
      ['T7 减员后唯一可行动者的实际跟注额', testSoleActorAfterRemoval],
      ['T8 行动完成后清除断线截止时间', testGraceExpiresOnAction],
      ['T9 未跟注筹码退回不计胜场', testUncalledChipsDoNotCountAsWin],
      ['T10 移除座位后恢复缺失的行动位', testSeatRemovalRecoversMissingTurn],
      ['T11 锦标赛退赛后自动摊牌或修正跟注额', testTournamentWithdrawalWithShortBigBlind],
      ['T12 含弃牌出资的边池计胜场', testSidePotWithFoldedContributionCountsAsWin],
    ]) {
      await run();
      console.log(`通过 ${label}`);
    }
  } finally {
    sockets.forEach((s) => s.disconnect());
    await new Promise((resolve) => io.close(resolve));
    for (const room of rooms.values()) {
      clearTimeout(room.timer);
      clearTimeout(room.nextHandTimer);
      clearTimeout(room.waitingCleanupTimer);
      clearTimeout(room.tournament?.blindTimer);
      room.players.forEach((p) => clearTimeout(p.tournamentOfflineTimer));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
