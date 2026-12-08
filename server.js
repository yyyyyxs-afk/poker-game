/**
 * 多人在线德州扑克 - 服务端（权威逻辑）
 *
 * 规则：无限注德州扑克 (No-Limit Texas Hold'em)
 * 流程：发牌 -> 翻牌前 -> 翻牌 -> 转牌 -> 河牌 -> 摊牌（含边池分配）
 */
const squid = require('./squid');
const tournament = require('./tournament');
const pokerRules = require('./poker-rules');
const {parseCreate,paymentError}=require('./room-config');
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { Server } = require('socket.io');
const { createNetworkPolicy, createGuards } = require('./network-guard');

const app = express();
const server = http.createServer(app);
const networkPolicy = createNetworkPolicy();
const guards = createGuards();
const io = new Server(server, {
  cors: { origin: (origin, callback) => callback(null, networkPolicy.allowsOrigin(origin)) },
  // CORS 只限制浏览器长轮询，WebSocket 也必须检查初始请求来源。
  allowRequest: (request, callback) => callback(null, networkPolicy.allowsOrigin(request.headers.origin)),
});

// 严重异常必须记录并退出，避免在未知状态下继续裁决牌局。
// 仅直接运行时安装进程处理器；测试夹具负责自己的退出路径。
if (require.main === module) {
  const fatal = (kind, reason) => {
    // 同步写入，确保退出前保留诊断；不记录房间状态或身份 token。
    require('fs').writeSync(2, JSON.stringify({
      time: new Date().toISOString(), level: 'fatal', event: kind,
      error: reason instanceof Error ? reason.stack : String(reason),
    }) + '\n');
    process.exit(1);
  };
  process.on('uncaughtException', (err) => fatal('uncaughtException', err));
  process.on('unhandledRejection', (err) => fatal('unhandledRejection', err));
}

app.get('/healthz', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
});

// 素材缓存一天。HTML、JS 和 CSS 每次重新验证，避免部署后混用不同版本。
const publicDir = path.join(__dirname, 'public');
const assetsDir = path.join(publicDir, 'assets');
app.use(express.static(publicDir, {
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    const relativePath = path.relative(assetsDir, filePath);
    const isAsset = relativePath.split(path.sep)[0] !== '..' && !path.isAbsolute(relativePath);
    res.setHeader('Cache-Control', isAsset ? 'public, max-age=86400' : 'no-cache');
  },
}));

// ---------------- 常量 ----------------
const START_CHIPS = 2000;   // 初始筹码
const SMALL_BLIND = 10;
const BIG_BLIND = 20;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 6;
const TURN_TIMEOUT = 45000; // 默认行动超时（毫秒），可在房间设置中调整
const NEXT_HAND_DELAY = 20000; // 默认摊牌后自动开下一局延迟，可在房间设置中调整
// 断线保护窗口：对局中掉线不立即判负，给这么长时间回来
// （重连恢复剩余行动时间，不会因断线获得额外思考时间）
const DISCONNECT_GRACE_MS = 8000;
// 邀请码：6 位大写字母数字，排除易混淆字符（0/O、1/I/L）
const ROOM_CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_CODE_LEN = 6;

// ---------------- 牌与牌力评估 ----------------
// 点数域、类别编号、轮子与牌型名都按模式取自 poker-rules.js；
// 这里不保留"当前牌堆/当前规则"之类的可变状态，模式一律由调用方按房间传入。
const SUITS = ['s', 'h', 'd', 'c']; // 黑桃 红心 方块 梅花
// 点数域由模式决定（经典 2–14、短牌 6–14），不再维护一份固定的牌面数组

function newDeck(mode = 'classic') {
  const deck = [];
  for (const s of SUITS) for (const r of pokerRules.rulesFor(mode).ranks) deck.push({ r, s });
  // Fisher-Yates + 密码学安全随机：私人局的洗牌公平性不依赖 Math.random
  for (let i = deck.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

/** 5 张牌评分，返回可按字典序比较的数组 [类别, k1..k5] */
function score5(cards, mode = 'classic') {
  const rules = pokerRules.rulesFor(mode);
  const rs = cards.map((c) => c.r).sort((a, b) => a - b);
  const flush = cards.every((c) => c.s === cards[0].s);
  const uniq = [...new Set(rs)];
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[4] - uniq[0] === 4) straightHigh = uniq[4];
    else if (uniq.join(',') === rules.wheelKey) straightHigh = rules.wheelHigh; // A 作小顺子的轮子，按模式取
  }
  const cnt = {};
  rs.forEach((r) => (cnt[r] = (cnt[r] || 0) + 1));
  const groups = Object.entries(cnt)
    .map(([r, c]) => [c, +r])
    .sort((a, b) => b[0] - a[0] || b[1] - a[1]); // 先按张数、再按点数降序

  const cat = rules.categories;
  let category, keys;
  if (flush && straightHigh) { category = cat.straightFlush; keys = [straightHigh]; }
  else if (groups[0][0] === 4) { category = cat.quads; keys = [groups[0][1], groups[1][1]]; }
  else if (groups[0][0] === 3 && groups[1][0] === 2) { category = cat.fullHouse; keys = [groups[0][1], groups[1][1]]; }
  else if (flush) { category = cat.flush; keys = [...rs].reverse(); }
  else if (straightHigh) { category = cat.straight; keys = [straightHigh]; }
  else if (groups[0][0] === 3) { category = cat.trips; keys = [groups[0][1], ...groups.slice(1).map((g) => g[1])]; }
  else if (groups[0][0] === 2 && groups[1][0] === 2) {
    category = cat.twoPair;
    const kicker = groups.find((g) => g[0] === 1);
    keys = [groups[0][1], groups[1][1], kicker ? kicker[1] : 0];
  } else if (groups[0][0] === 2) {
    category = cat.onePair;
    keys = [groups[0][1], ...groups.slice(1).map((g) => g[1])];
  } else { category = cat.highCard; keys = [...rs].reverse(); }

  const out = [category, ...keys];
  while (out.length < 6) out.push(0);
  return out;
}

function cmpScore(a, b) {
  for (let i = 0; i < 6; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// 7 选 5 的所有组合下标
const COMBOS_7_5 = [];
(function gen(start, picked) {
  if (picked.length === 5) { COMBOS_7_5.push([...picked]); return; }
  for (let i = start; i < 7; i++) { picked.push(i); gen(i + 1, picked); picked.pop(); }
})(0, []);

/** 把评分数组转成带关键点数的中文描述，如 "一对 3"、"两对 J 和 9"；牌型名随模式取 */
function describeScore(score, mode = 'classic') {
  return pokerRules.handNameFor(mode, score[0])(score);
}

/** 评估 7 张牌的最佳 5 张，返回 { score, name, best5 } */
function evaluate7(cards7, mode = 'classic') {
  let best = null;
  for (const combo of COMBOS_7_5) {
    const s = score5(combo.map((i) => cards7[i]), mode);
    if (!best || cmpScore(s, best.score) > 0) best = { score: s, cards: combo.map((i) => cards7[i]) };
  }
  return { score: best.score, name: describeScore(best.score, mode), best5: best.cards };
}

// ---------------- 房间管理 ----------------
/** rooms: Map<code, Room> */
const rooms = new Map();

function genRoomCode() {
  // 6 位字母数字邀请码，密码学随机；碰撞自动重生成
  let code;
  do {
    code = '';
    for (let i = 0; i < ROOM_CODE_LEN; i++) {
      code += ROOM_CODE_CHARS[crypto.randomInt(0, ROOM_CODE_CHARS.length)];
    }
  } while (rooms.has(code));
  return code;
}

const SELECTABLE_AVATAR_IDS = new Set(Array.from({ length: 12 }, (_, i) => i));
const AVATARS = ['🦊', '🐼', '🐯', '🦁', '🐸', '🐵', '🐨', '🦉'];

function createRoom(hostName) {
  const code = genRoomCode();
  const room = {
    code,
    players: [],           // 座位即数组下标；空位为 null
    stage: 'waiting',      // waiting | preflop | flop | turn | river | showdown | handover
    handNumber: 0,
    dealerSeat: -1,
    community: [],
    pot: 0,
    currentBet: 0,
    minRaise: BIG_BLIND,
    turnSeat: -1,
    queue: [],             // 本轮待行动座位队列
    logs: [],
    results: null,         // 摊牌结果
    lastResult: null,      // 最近一局完整复盘；开下一局后仍可回看
    handSquidEvents: [],
    handActions: [],       // 当前一手的结构化行动时间线
    chatMessages: [],      // 最近 50 条好友聊天
    nextChatId: 1,
    revealed: false,
    timer: null,
    turnDeadline: 0,       // 当前行动定时器的系统时钟截止时间
    turnDeadlineSnap: 0,
    turnMonoDeadline: 0,
    turnSeq: 0,
    preGrace: null,        // 行动者断线前保存的 { seat, deadline }，重连时恢复原剩余时间
    nextHandTimer: null,
    nextHandPaused: false,
    nextHandDeadline: 0,
    settings: {
      startChips: START_CHIPS,
      smallBlind: SMALL_BLIND,
      bigBlind: BIG_BLIND,
      actionTime: 45,      // 行动时长（秒），可选 20/30/45/60
      nextHandDelay: 20,   // 局间自动开局倒计时（秒），可选 5/10/20
      rebuyAllowed: true,  // 是否允许重买
      locked: false,       // 锁房后拒绝新玩家，但原座位仍可凭 token 重连
    },
    hostName: hostName || null, // 房主（可修改房间设置）
    economyTotal: 0,       // 经济总盘子：所有在场筹码之和。加入/重买增加，
                           // 离场玩家清退时扣除；测试用它校验筹码守恒
    session: new Map(),    // 本场战绩：name -> { buyIn, hands, wins }
    sessionLeft: [],       // 已离场玩家的战绩存档：{ name, buyIn, pl, hands, wins }
    winMarkedHand: -1,     // 已统计过胜场的手数（防止结算重复计胜）
  };
  rooms.set(code, room);
  return room;
}

function seatCount(room) {
  return room.players.filter((p) => p && !p.left).length;
}

/**
 * 在两手之间统一清退 left 座位，并把旧桌序中的庄家锚点映射到新数组。
 * 只扣玩家尚持有的 chips；totalBet 已在上一手结算进赢家筹码，不能重复扣除。
 */
function compactLeftPlayers(room) {
  let dealerAnchor = null;
  if (room.handNumber > 0 && room.players.length > 0 && room.dealerSeat >= 0) {
    const oldCount = room.players.length;
    for (let offset = 0; offset < oldCount; offset++) {
      const idx = ((room.dealerSeat - offset) % oldCount + oldCount) % oldCount;
      const candidate = room.players[idx];
      if (candidate && !candidate.left) {
        dealerAnchor = candidate;
        break;
      }
    }
  }

  room.players.filter((p) => !p || p.left).forEach((p) => {
    if (p) room.economyTotal -= squid.estate(p);
  });
  room.players = room.players.filter((p) => p && !p.left);
  room.dealerSeat = dealerAnchor ? room.players.indexOf(dealerAnchor) : -1;
}

function addLog(room, msg) {
  room.logs.push(msg);
  if (room.logs.length > 40) room.logs.shift();
}

function canRemainInQueue(p) {
  return Boolean(p && !p.left && !p.folded && !p.allIn && p.chips > 0 && p.inHand && !p.sittingOut);
}

function canManuallyAct(p) {
  return canRemainInQueue(p) && p.connected;
}

function reconcileSoleActor(room) {
  if (!['preflop', 'flop', 'turn', 'river'].includes(room.stage)) return false;
  const actors = room.players.filter(canRemainInQueue);
  if (actors.length !== 1) return false;

  const sole = actors[0];
  const opponents = room.players.filter((p) => p && p.inHand && !p.folded && p !== sole);
  if (opponents.length === 0) return false;
  const maxOtherBet = Math.max(0, ...opponents.map((p) => p.roundBet));
  if (sole.roundBet < maxOtherBet) {
    room.currentBet = Math.min(room.currentBet, maxOtherBet);
    return false;
  }

  room.queue = [];
  setTurn(room, -1);
  nextStreet(room);
  return true;
}

/**
 * 玩家是否拥有加注权。
 * - 尚未在本轮行动：可以加注；
 * - 已行动后遇到不足额全押：仍需跟注/弃牌，但不自动恢复加注权；
 * - 多个不足额全押累计达到其上次面对的完整最小加注幅度：恢复加注权。
 */
function canRaise(room, p) {
  if (!canRemainInQueue(p)) return false;
  if (!Number.isFinite(p.actedBet) || !Number.isFinite(p.actedMinRaise)) return true;
  return room.currentBet - p.actedBet >= p.actedMinRaise;
}

function markBettingAction(room, p) {
  p.actedBet = room.currentBet;
  p.actedMinRaise = room.minRaise;
}

function reopenRaiseRights(room, raiser) {
  room.players.forEach((p) => {
    if (!p) return;
    p.actedBet = null;
    p.actedMinRaise = null;
  });
  markBettingAction(room, raiser);
}

function nextSeat(room, from, filterFn) {
  const n = room.players.length;
  for (let i = 1; i <= n; i++) {
    const idx = (from + i) % n;
    const p = room.players[idx];
    if (p && (!filterFn || filterFn(p))) return idx;
  }
  return -1;
}

function pay(p, amount) {
  const amt = Math.min(amount, p.chips);
  p.chips -= amt;
  p.roundBet += amt;
  p.totalBet += amt;
  if (p.chips === 0) p.allIn = true;
  return amt;
}

// ---------------- 一局流程 ----------------
function startHand(room) {
  if (room.tournament?.status === 'finished') return {ok:false,err:'锦标赛已结束，不能继续发牌'};
  if (room.stage === 'handover' && room.nextHandPaused) return;
  const waitingReason = squid.check(room);
  if (waitingReason) { broadcast(room); return { ok:false, err:waitingReason }; }
  const seated = room.players.filter((p) => p && !p.left);
  if (seated.length < MIN_PLAYERS) return;

  // 移除已离开的玩家（在两手之间）；0 筹码玩家保留座位（可重买或 sit out）。
  // compactLeftPlayers 会在压缩前保存庄家锚点，避免离场导致庄家/盲注错位。
  compactLeftPlayers(room);
  // 可参与本局的玩家：有筹码、未暂离、已连接
  const tournamentRunning=room.tournament?.status==='running';
  const playable = room.players.filter((p) => p && p.chips > 0 && !p.sittingOut && (p.connected || tournamentRunning));
  if (playable.length < MIN_PLAYERS) {
    // 凑不齐人进入等待时也必须先清掉上一局残留状态：
    // 此时赢家筹码已经发放，若 totalBet 还挂着不清，广播出的 waiting
    // 状态会同时包含"新筹码+旧下注"，底池虚高且筹码守恒被破坏。
    room.players.forEach((p) => {
      if (!p) return;
      p.folded = true;
      p.inHand = false;
      p.roundBet = 0;
      p.totalBet = 0;
      p.allIn = false;
      p.hole = [];
      p.isSB = false;
      p.isBB = false;
    });
    room.pot = 0;
    room.currentBet = 0;
    room.minRaise = room.settings.bigBlind;
    room.community = [];
    room.revealed = false;
    room.results = null;
    room.queue = [];
    setTurn(room, -1);
    room.stage = 'waiting';
    ensureConnectedHost(room);
    scheduleRetainedRoomCleanup(room);
    broadcast(room);
    return;
  }
  const squidReason = squid.prepare(room);
  if (squidReason) { broadcast(room); return { ok:false, err:squidReason }; }
  if (room.players.length > MAX_PLAYERS) room.players = room.players.slice(0, MAX_PLAYERS);

  if (room.tournament) {
    const now=Date.now();
    if (room.tournament.status==='waiting') tournament.start(room.tournament, playable, now);
    room.tournament.appliedLevel=tournament.levelAt(room.tournament,now);
    Object.assign(room.settings,tournament.blindsAt(room.tournament,room.tournament.appliedLevel));
    armTournamentClock(room);
  }

  const sbAmt = room.settings.smallBlind;
  const bbAmt = room.settings.bigBlind;
  room.handNumber++;
  room.stage = 'preflop';
  room.community = [];
  room.pot = 0;
  room.currentBet = bbAmt;
  room.minRaise = bbAmt;
  room.results = null;
  room.handActions = [{ type: 'street', street: 'preflop', cards: [] }];
  room.revealed = false;
  room.queue = [];
  room.preGrace = null; // 新一手开始，旧的断线保护恢复记录作废

  room.players.forEach((p) => {
    if (!p) return;
    // 记录本手开局时的筹码，结算后用于生成“本局筹码变化”。
    // 必须在扣除盲注前记录，才能反映这一整手的真实盈亏。
    p.handStartChips = squid.estate(p);
    // 暂离或 0 筹码玩家不参与本局
    if (p.sittingOut || p.chips <= 0 || (!p.connected && !tournamentRunning)) {
      p.inHand = false;
      p.folded = true;
    } else {
      p.folded = false;
      p.inHand = true;
    }
    p.roundBet = 0;
    p.totalBet = 0;
    p.allIn = false;
    p.hole = [];
    p.isSB = false;
    p.isBB = false;
    p.actedBet = null;
    p.actedMinRaise = null;
  });

  // 本场战绩：参与本手的玩家计一手
  room.players.forEach((p) => {
    if (p && p.inHand) {
      const st = room.session.get(p.name);
      if (st) st.hands++;
    }
  });

  // 庄家位轮转（跳过暂离/0筹码/未连接的玩家）
  const isPlayable = (p) => p && !p.left && !p.sittingOut && p.chips > 0 && (p.connected || tournamentRunning);
  room.dealerSeat = room.handNumber === 1
    ? room.players.findIndex(isPlayable)
    : nextSeat(room, room.dealerSeat, isPlayable);

  // 盲注位：单挑时庄家是小盲；多人时庄家下一位小盲、再下一位大盲
  const n = room.players.length;
  let sbSeat, bbSeat;
  if (playable.length === 2) {
    sbSeat = room.dealerSeat;
    bbSeat = nextSeat(room, sbSeat, isPlayable);
  } else {
    sbSeat = nextSeat(room, room.dealerSeat, isPlayable);
    bbSeat = nextSeat(room, sbSeat, isPlayable);
  }

  room.deck = newDeck(room.mode);
  for (let round = 0; round < 2; round++) {
    for (let i = 1; i <= n; i++) {
      const idx = (sbSeat + i) % n; // 从小盲开始顺时针发牌
      const p2 = room.players[idx];
      if (p2 && p2.inHand) p2.hole.push(room.deck.pop());
    }
  }

  addLog(room, `第 ${room.handNumber} 局开始，盲注 ${sbAmt}/${bbAmt}`);

  const sbP = room.players[sbSeat];
  const bbP = room.players[bbSeat];
  const sbPaid = pay(sbP, sbAmt);
  const bbPaid = pay(bbP, bbAmt);
  addLog(room, `${sbP.name} 小盲 ${sbPaid}，${bbP.name} 大盲 ${bbPaid}`);
  room.handActions.push(
    { type: 'action', street: 'preflop', seat: sbSeat, name: sbP.name, label: `小盲 ${sbPaid}`, amount: sbPaid },
    { type: 'action', street: 'preflop', seat: bbSeat, name: bbP.name, label: `大盲 ${bbPaid}`, amount: bbPaid },
  );
  sbP.isSB = true; bbP.isBB = true;

  if (reconcileSoleActor(room)) return;
  buildQueueFrom(room, nextSeat(room, bbSeat, canRemainInQueue));

  broadcast(room);
}

function buildQueueFrom(room, firstSeat) {
  const q = [];
  const n = room.players.length;
  let idx = firstSeat;
  if (idx < 0) { room.queue = []; setTurn(room, -1); nextStreet(room); return; }
  for (let i = 0; i < n; i++) {
    const s = (firstSeat + i) % n;
    if (canRemainInQueue(room.players[s])) q.push(s);
  }
  void idx;
  room.queue = q;
  setTurn(room, q.length ? q[0] : -1);
}

function setTurn(room, seat) {
  room.turnSeat = seat;
  if (seat >= 0) {
    room.turnSeq = (room.turnSeq || 0) + 1;
    armTurnTimer(room);
  } else {
    clearTurnTimer(room);
  }
}

function streetBetsToPot(room) {
  room.pot = room.players.reduce((sum, p) => sum + (p ? p.totalBet : 0), 0);
}

function nextStreet(room) {
  room.preGrace = null;
  room.players.forEach((p) => {
    if (!p) return;
    p.roundBet = 0;
    p.actedBet = null;
    p.actedMinRaise = null;
  });
  room.currentBet = 0;
  room.minRaise = room.settings.bigBlind;
  streetBetsToPot(room);

  const alive = room.players.filter((p) => p && !p.folded && p.inHand);
  if(alive.length===0&&room.tournament){consumeQueueAndAdvance(room,-1);return;}
  if (alive.length <= 1) { showdown(room); return; }

  if (room.stage === 'preflop') {
    room.stage = 'flop';
    room.community.push(newDeckPop3(room));
    room.community = room.community.flat();
    room.handActions.push({ type: 'street', street: 'flop', cards: room.community.slice(-3) });
  } else if (room.stage === 'flop') {
    room.stage = 'turn';
    room.community.push(room.deck.pop());
    room.handActions.push({ type: 'street', street: 'turn', cards: room.community.slice(-1) });
  } else if (room.stage === 'turn') {
    room.stage = 'river';
    room.community.push(room.deck.pop());
    room.handActions.push({ type: 'street', street: 'river', cards: room.community.slice(-1) });
  } else if (room.stage === 'river') {
    showdown(room);
    return;
  }
  addLog(room, stageLabel(room.stage) +
    (room.stage !== 'preflop' ? `：${room.community.map(cardText).join(' ')}` : ''));

  // 若能行动的玩家不足 2 人（全押局面），自动连续发完到摊牌
  const actors = room.players.filter(canRemainInQueue).length;
  if (actors < 2) { nextStreet(room); return; }

  buildQueueFrom(room, nextSeat(room, room.dealerSeat, canRemainInQueue));
}

function newDeckPop3(room) {
  return [room.deck.pop(), room.deck.pop(), room.deck.pop()];
}

function stageLabel(stage) {
  return { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌' }[stage] || stage;
}
function cardText(c) {
  const label = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' }[c.r] || c.r;
  const suit = { s: '♠', h: '♥', d: '♦', c: '♣' }[c.s];
  return `${suit}${label}`;
}

function applyAction(room, seat, action, amount, opts = {}) {
  const p = room.players[seat];
  // 断线玩家仍保留队列资格，由保护窗口触发自动动作。
  const actable = room.turnSeat === seat &&
    (opts.auto ? canRemainInQueue(p) : canManuallyAct(p));
  if (!actable) return { ok: false, err: '还没轮到你行动' };
  if (!opts.auto && room.turnDeadline > 0 &&
      remainingMs(room.turnDeadline, room.turnDeadlineSnap, room.turnMonoDeadline) <= 0) {
    expireCurrentTurn(room);
    return { ok: false, err: '本轮行动已超时' };
  }

  switch (action) {
    case 'fold':
      p.folded = true;
      markBettingAction(room, p);
      addLog(room, `${p.name} 弃牌`);
      room.handActions.push({ type: 'action', street: room.stage, seat, name: p.name, label: opts.auto ? '自动弃牌' : '弃牌' });
      break;
    case 'check': {
      if (p.roundBet !== room.currentBet) return { ok: false, err: '当前有人加注，不能过牌' };
      markBettingAction(room, p);
      addLog(room, `${p.name} 过牌`);
      room.handActions.push({ type: 'action', street: room.stage, seat, name: p.name, label: opts.auto ? '自动过牌' : '过牌' });
      break;
    }
    case 'call': {
      const need = room.currentBet - p.roundBet;
      if (need <= 0) return { ok: false, err: '无需跟注，可以过牌' };
      const paid = pay(p, need);
      markBettingAction(room, p);
      addLog(room, `${p.name} 跟注 ${paid}${p.allIn ? '（全押）' : ''}`);
      room.handActions.push({ type: 'action', street: room.stage, seat, name: p.name, label: `跟注 ${paid}${p.allIn ? '（全押）' : ''}`, amount: paid });
      break;
    }
    case 'raise':
    case 'allin': {
      let target;
      if (action === 'allin') target = p.roundBet + p.chips;
      else {
        if (!Number.isInteger(amount) || amount <= 0) return { ok: false, err: '加注金额无效' };
        target = Math.min(amount, p.roundBet + p.chips); // 超出部分按全押截断
      }
      const need = target - p.roundBet;
      if (need <= 0) return { ok: false, err: '金额需大于已下注额' };
      const isAllIn = need >= p.chips;
      if (target > room.currentBet) {
        const raiseSize = target - room.currentBet;
        const fullRaise = raiseSize >= room.minRaise;
        if (!canRaise(room, p)) {
          return { ok: false, err: '不足额全押未重新开放加注权，只能跟注或弃牌' };
        }
        if (!isAllIn && raiseSize < room.minRaise) {
          return { ok: false, err: `最小加注到 ${room.currentBet + room.minRaise}` };
        }
        pay(p, need);
        room.currentBet = target;
        if (fullRaise) {
          room.minRaise = raiseSize;
          reopenRaiseRights(room, p);
        } else {
          // 不足额全押只提高跟注金额，不改变完整最小加注幅度和已行动玩家的加注权。
          markBettingAction(room, p);
        }
        addLog(room, `${p.name} 加注到 ${target}${isAllIn ? '（全押）' : ''}`);
        room.handActions.push({ type: 'action', street: room.stage, seat, name: p.name, label: `${isAllIn ? '全押到' : '加注到'} ${target}`, amount: target });
        // 有新加注：其余未弃牌未全押玩家重新获得行动权
        const n = room.players.length;
        room.queue = [];
        for (let i = 1; i <= n; i++) {
          const s = (seat + i) % n;
          if (canRemainInQueue(room.players[s])) room.queue.push(s);
        }
      } else {
        // target <= currentBet：只有全押跟注（押上全部筹码）才允许，
        // 否则属于"少于跟注额的加注"，直接拒绝，防止玩家少付钱留在局中
        if (!isAllIn) {
          return { ok: false, err: `加注至少到 ${room.currentBet}` };
        }
        pay(p, need);
        markBettingAction(room, p);
        addLog(room, `${p.name} 全押跟注 ${need}`);
        room.handActions.push({ type: 'action', street: room.stage, seat, name: p.name, label: `全押跟注 ${need}`, amount: need });
      }
      break;
    }
    default:
      return { ok: false, err: '未知操作' };
  }

  if (room.preGrace?.seat === seat) room.preGrace = null;
  consumeQueueAndAdvance(room, seat);
  broadcast(room);
  return { ok: true };
}

function advanceAfterSeatRemoval(room, seats) {
  const removed = Array.isArray(seats) ? seats : [seats];
  const oldTurn = room.turnSeat;
  room.queue = room.queue.filter((seat) => !removed.includes(seat));
  if (reconcileSoleActor(room)) return;

  const alive = room.players.filter((p) => p && p.inHand && !p.folded).length;
  if (alive <= 1 || removed.includes(oldTurn) || oldTurn < 0 || room.queue.length === 0) {
    consumeQueueAndAdvance(room, -1);
  }
}

function refundHandWithoutWinner(room) {
  streetBetsToPot(room);
  const refunds = room.players.filter((p) => p && p.totalBet > 0)
    .map((p) => ({ name: p.name, amount: p.totalBet }));
  room.players.forEach((p) => { if (p) p.chips += p.totalBet || 0; });
  room.results = { pots: [{ amount: room.pot, winners: [] }], forfeit: false, noWinner: true, refunds };
  addLog(room, '本手无有效玩家，投入筹码退回各自账户');
  endHand(room);
}

function consumeQueueAndAdvance(room, actedSeat) {
  room.queue = room.queue.filter((s) => s !== actedSeat);
  const alive = room.players.filter((p) => p && !p.folded && p.inHand);

  if (alive.length === 0 && room.tournament) {
    refundHandWithoutWinner(room);
    return;
  }

  if (alive.length === 1) {
    // 其余全部弃牌，直接赢池
    streetBetsToPot(room);
    const winner = alive[0];
    const winnerSeat = room.players.indexOf(winner);
    const awards = awardPot(room, room.pot, [winnerSeat]);
    const wst = room.session.get(winner.name);
    if (wst && room.winMarkedHand !== room.handNumber) { wst.wins++; room.winMarkedHand = room.handNumber; }
    addLog(room, `${winner.name} 赢得底池 ${room.pot}（其余玩家均弃牌）`);
    room.results = {
      pots: [{ amount: room.pot, winners: [{
        seat: winnerSeat, name: winner.name, chips: winner.chips,
        amountWon: awards.get(winnerSeat), handName: null,
      }] }],
      forfeit: true,
    };
    endHand(room);
    return;
  }

  if (room.queue.length === 0) {
    setTurn(room, -1);
    nextStreet(room);
  } else {
    if (alive.length > 1 && reconcileSoleActor(room)) return;
    setTurn(room, room.queue[0]);
  }
}

// ---------------- 摊牌与边池 ----------------
function computePots(room) {
  // 以每位玩家的总投入分层构建边池
  const contrib = room.players
    .map((p, seat) => ({ seat, p, amt: p.totalBet }))
    .filter((c) => c.amt > 0);
  const pots = [];
  while (contrib.some((c) => c.amt > 0)) {
    const layer = contrib.filter((c) => c.amt > 0);
    const lvl = Math.min(...layer.map((c) => c.amt));
    const amount = layer.length * lvl;
    const eligible = [];
    for (const c of layer) {
      c.amt -= lvl;
      if (!c.p.folded) eligible.push(c.seat);
    }
    if (eligible.length === 0 && pots.length > 0) {
      const prev = pots[pots.length - 1];
      prev.amount += amount;
      prev.contributors = Math.max(prev.contributors, 2);
    } else {
      pots.push({ amount, eligible, contributors: layer.length });
    }
  }
  return pots;
}

/**
 * 平分底池时，零头筹码从庄家左侧起按顺时针发给最先遇到的赢家。
 * 每个主池/边池都独立使用同一顺序。
 */
function oddChipWinnerOrder(room, winners) {
  const n = room.players.length;
  if (!n || !Number.isInteger(room.dealerSeat) || room.dealerSeat < 0) {
    return [...winners].sort((a, b) => a - b);
  }
  const distance = (seat) => {
    const d = (seat - room.dealerSeat + n) % n;
    return d === 0 ? n : d;
  };
  return [...winners].sort((a, b) => distance(a) - distance(b));
}

function awardPot(room, amount, winners) {
  const share = Math.floor(amount / winners.length);
  let remainder = amount - share * winners.length;
  const oddChipOrder = oddChipWinnerOrder(room, winners);
  const awards = new Map();
  for (const s of winners) {
    room.players[s].chips += share;
    awards.set(s, share);
  }
  for (const s of oddChipOrder) {
    if (remainder <= 0) break;
    room.players[s].chips++;
    awards.set(s, awards.get(s) + 1);
    remainder--;
  }
  return awards;
}

function showdown(room) {
  const aliveSeats = room.players
    .map((p, seat) => ({ p, seat }))
    .filter((x) => x.p && !x.p.folded && x.p.inHand)
    .map((x) => x.seat);
  if (aliveSeats.length === 0) {
    refundHandWithoutWinner(room);
    return;
  }
  room.stage = 'showdown';
  room.revealed = true;
  streetBetsToPot(room);
  clearTurnTimer(room);

  const evals = {};
  for (const seat of aliveSeats) {
    evals[seat] = evaluate7([...room.players[seat].hole, ...room.community], room.mode);
    addLog(room, `${room.players[seat].name} 摊牌 ${evals[seat].name}（${room.players[seat].hole.map(cardText).join('')}）`);
  }

  const pots = computePots(room);
  const wonNames = new Set();
  const potResults = [];
  for (const { amount, eligible, contributors } of pots) {
    const eligibleAlive = eligible.filter((s) => aliveSeats.includes(s));
    // 没有符合本池资格的存活玩家时，仍按牌力决定赢家。
    const contenders = eligibleAlive.length ? eligibleAlive : aliveSeats;
    let bestScore = null;
    for (const s of contenders) {
      if (!bestScore || cmpScore(evals[s].score, bestScore) > 0) bestScore = evals[s].score;
    }
    const winners = contenders.filter((s) => cmpScore(evals[s].score, bestScore) === 0);
    const awards = awardPot(room, amount, winners);
    // 两人及以上出资的底池才计胜场，弃牌者的投入也算在内。
    if (contributors > 1) {
      winners.forEach((seat) => wonNames.add(room.players[seat].name));
    }
    potResults.push({
      amount,
      winners: winners.map((s) => ({
        seat: s,
        name: room.players[s].name,
        chips: room.players[s].chips,
        amountWon: awards.get(s),
        handName: evals[s] ? evals[s].name : null,
        bestCards: evals[s] ? evals[s].best5 : null,
        hole: room.players[s].hole,
      })),
    });
  }

  for (const pr of potResults) {
    const label = potResults.length > 1 ? (potResults.indexOf(pr) === 0 ? '主池' : '边池') : '底池';
    addLog(room, `${label} ${pr.amount} 归 ${pr.winners.map((w) => w.name).join('、')}`);
  }

  // 本场战绩按玩家每手最多记一胜。
  if (room.winMarkedHand !== room.handNumber) {
    for (const name of wonNames) {
      const st = room.session.get(name);
      if (st) st.wins++;
    }
    room.winMarkedHand = room.handNumber;
  }

  room.results = {
    pots: potResults,
    forfeit: false,
    showdown: aliveSeats.map((seat) => ({
      seat,
      name: room.players[seat].name,
      handName: evals[seat].name,
      hole: [...room.players[seat].hole],
      bestCards: [...evals[seat].best5],
    })),
  };
  endHand(room);
}

function endHand(room) {
  room.stage = 'handover';
  setTurn(room, -1);
  // 包括本手未入局但收到/支付鱿鱼筹码的玩家；所有 delta 相加应为 0。
  // 在离场玩家战绩入账前生成，保留完整的本手座位和结算快照。
  if (room.results) {
    squid.finishHand(room);
    room.results.squidEvents = room.handSquidEvents || [];
    room.handSquidEvents = [];
    room.results.handNumber = room.handNumber;
    room.results.community = [...room.community];
    room.results.actions = room.handActions.map((entry) => ({
      ...entry,
      cards: Array.isArray(entry.cards) ? [...entry.cards] : undefined,
    }));
    room.results.changes = room.players
      .map((p, seat) => ({ p, seat }))
      .filter(({ p }) => p && (p.inHand || squid.estate(p) !== p.handStartChips))
      .map(({ p, seat }) => ({
        seat,
        name: p.name,
        delta: squid.estate(p) - (Number.isFinite(p.handStartChips) ? p.handStartChips : squid.estate(p)),
        chips: p.chips,
        frozen: squid.frozen(p),
        estate: squid.estate(p),
      }));
    room.lastResult = room.results;
  }
  if (room.tournament?.status==='running') finishTournamentRound(room);
  // 对局中明确离开的玩家为维持座位索引暂留到本手结束；结算完成后再固化战绩。
  room.players.forEach((p) => { if (p && p.left) bankSession(room, p); });
  scheduleNextHandIfReady(room);
  scheduleRetainedRoomCleanup(room);
  broadcast(room);
}

// 盲注时间只用于确定下一手级别；广播不修改当前手的下注条件。
function armTournamentClock(room) {
  const t=room.tournament;
  if(!t)return;
  clearTimeout(t.blindTimer); t.blindTimer=null;
  if(t.status!=='running')return;
  const next=tournament.snapshot(t,Date.now()).nextAt;
  if(next===null)return;
  t.blindTimer=setTimeout(()=>{
    t.blindTimer=null;
    if(rooms.get(room.code)!==room||t.status!=='running')return;
    broadcast(room); armTournamentClock(room);
  },Math.max(1,next-Date.now()));
  t.blindTimer.unref();
}
function clearTournamentTimers(room) {
  if(!room.tournament)return;
  clearTimeout(room.tournament.blindTimer); room.tournament.blindTimer=null;
  room.players.forEach(p=>{if(p){clearTimeout(p.tournamentOfflineTimer);p.tournamentOfflineTimer=null;p.tournamentOfflineDeadline=null;}});
}
function finishTournamentRound(room) {
  const t=room.tournament;
  const finished=tournament.settle(t,room.players,room.handNumber,Date.now());
  room.players.forEach(p=>{if(p&&t.members[p.tournamentIndex]?.status!=='active'){clearTimeout(p.tournamentOfflineTimer);p.tournamentOfflineTimer=null;p.tournamentOfflineDeadline=null;}});
  if(finished){
    room.gameOver=true; clearTournamentTimers(room);
    const champion=t.members.find(m=>m.status==='champion');
    if(champion)addLog(room,`锦标赛冠军：${champion.name}`);
    else addLog(room,'锦标赛结束，全部参赛者退赛，无冠军');
  }
}
function scheduleTournamentRetirement(room,p) {
  if(room.tournament?.status!=='running'||p.tournamentIndex==null||room.tournament.members[p.tournamentIndex]?.status!=='active')return;
  clearTimeout(p.tournamentOfflineTimer);
  p.tournamentOfflineDeadline=Date.now()+10*60*1000;
  const expire=()=>{
    p.tournamentOfflineTimer=null;
    if(rooms.get(room.code)!==room||room.tournament?.status!=='running')return;
    const now=Date.now();
    const expired=room.players.filter(x=>x&&!x.connected&&!x.left&&room.tournament.members[x.tournamentIndex]?.status==='active'&&x.tournamentOfflineDeadline!=null&&x.tournamentOfflineDeadline<=now);
    withdrawTournamentPlayers(room,expired,'离线超过10分钟');
    if(!p.left&&!p.connected&&p.tournamentOfflineDeadline!=null&&room.tournament?.status==='running'&&room.tournament.members[p.tournamentIndex]?.status==='active'){
      p.tournamentOfflineTimer=setTimeout(expire,Math.max(1,p.tournamentOfflineDeadline-Date.now()));
      p.tournamentOfflineTimer.unref();
    }
  };
  p.tournamentOfflineTimer=setTimeout(expire,10*60*1000);
  p.tournamentOfflineTimer.unref();
}
function withdrawTournament(room,p,reason) {
  withdrawTournamentPlayers(room,[p],reason);
}
function withdrawTournamentPlayers(room,players,reason) {
  const leaving=players.filter(p=>room.players.includes(p)&&!p.left&&room.tournament?.members[p.tournamentIndex]?.status==='active');
  if(!leaving.length)return;
  const midHand=['preflop','flop','turn','river'].includes(room.stage);
  const oldHost=leaving.find(p=>p.name===room.hostName);
  const indices=leaving.map(p=>room.players.indexOf(p));
  leaving.forEach(p=>{
    clearTimeout(p.tournamentOfflineTimer);p.tournamentOfflineTimer=null;p.tournamentOfflineDeadline=null;
    p.left=true;p.connected=false;p.socketId=null;p.tournamentWithdrawReason=reason;
    if(midHand&&p.inHand&&!p.folded)p.folded=true;
    addLog(room,`${p.name} ${reason}，已投入筹码留在底池`);
  });
  if(oldHost)transferHostAfterLeave(room,oldHost);
  if(midHand){
    advanceAfterSeatRemoval(room,indices);
  }else{
    leaving.forEach(p=>bankSession(room,p)); finishTournamentRound(room); scheduleNextHandIfReady(room);
  }
  broadcast(room);
}

/**
 * 资格恢复只补缺失的局间排期，保留已有倒计时和显式暂停。
 */
function resumeNextHandIfReady(room) {
  if (room.stage !== 'handover' || room.gameOver || room.nextHandPaused || room.nextHandTimer) return;
  scheduleNextHandIfReady(room);
}

// 更新局间排期和结束状态，由调用方统一广播。
function scheduleNextHandIfReady(room) {
  clearTimeout(room.nextHandTimer);
  room.nextHandTimer = null;
  room.nextHandDeadline = 0;
  if (room.stage !== 'handover' || room.tournament?.status==='finished') return;
  if (squid.check(room)) return;
  const canRebuy = room.settings.rebuyAllowed !== false && !room.tournament;
  const retained = room.players.filter((p) => p && !p.left && (p.chips > 0 || canRebuy));
  if (retained.length < MIN_PLAYERS) {
    if (!room.gameOver) {
      const champ = retained.find((p) => p.chips > 0);
      if (champ) addLog(room, `🏆 ${champ.name} 赢得整场游戏！`);
      room.gameOver = true;
    }
    return;
  }
  if (room.nextHandPaused) return;
  const playable = retained.filter((p) => !p.sittingOut && p.chips > 0 && (p.connected || room.tournament?.status==='running'));
  if (playable.length < MIN_PLAYERS) {
    const waitingForRebuy = canRebuy && retained.some((p) => p.chips === 0);
    addLog(room, waitingForRebuy ? '等待筹码为 0 的玩家重买后继续' : '等待离线或暂离玩家返回后继续');
    return;
  }
  room.nextHandDeadline = Date.now() + ((room.settings && room.settings.nextHandDelay) || 20) * 1000;
  room.nextHandTimer = setTimeout(() => {
    room.nextHandTimer = null;
    room.nextHandDeadline = 0;
    if (room.stage !== 'handover' || room.nextHandPaused) return;
    startHand(room);
  }, ((room.settings && room.settings.nextHandDelay) || 20) * 1000);
}

// ---------------- 回合超时 ----------------
function turnTimeoutMs(room) {
  return ((room.settings && room.settings.actionTime) || 45) * 1000;
}

function remainingMs(deadline, snap, monoDeadline) {
  // 兼容测试直接覆写系统时钟截止时间。
  if (deadline !== snap || monoDeadline === undefined) return deadline - Date.now();
  return monoDeadline - performance.now();
}

function expireCurrentTurn(room) {
  const seat = room.turnSeat;
  const p = room.players[seat];
  clearTurnTimer(room);
  room.preGrace = null;
  if (!p) return;
  const autoAction = p.roundBet === room.currentBet ? 'check' : 'fold';
  addLog(room, `${p.name}${p.connected ? ' 超时' : ' 断线超时'}，自动${autoAction === 'check' ? '过牌' : '弃牌'}`);
  applyAction(room, seat, autoAction, undefined, { auto: true });
}

/** 以指定时长武装行动定时器（唯一入口，避免双重计时） */
function armTurnTimerFor(room, ms, original = null) {
  clearTurnTimer(room);
  // 恢复原截止时间时直接复用，避免反复断线重连积累计时偏差。
  room.turnDeadline = original?.deadline ?? (Date.now() + ms);
  room.turnDeadlineSnap = room.turnDeadline;
  room.turnMonoDeadline = original?.monoDeadline ?? (performance.now() + ms);
  room.timer = setTimeout(() => expireCurrentTurn(room), Math.max(1, Math.ceil(ms)));
}

function armTurnTimer(room) {
  if (room.turnSeat < 0) return;
  const p = room.players[room.turnSeat];
  // 已离线的玩家轮到行动时，直接以保护窗口作为本轮时限。
  const ms = p && !p.connected ? DISCONNECT_GRACE_MS : turnTimeoutMs(room);
  armTurnTimerFor(room, ms);
}
function clearTurnTimer(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
  room.turnDeadline = 0;
  room.turnDeadlineSnap = 0;
  room.turnMonoDeadline = 0;
}

// ---------------- 状态广播 ----------------
function sanitizeState(room, viewerSocketId) {
  const viewerIdx = room.players.findIndex((p) => p && p.socketId === viewerSocketId);
  const viewer = room.players[viewerIdx];
  const serverNow = Date.now();
  let turnDeadline = room.turnSeat >= 0 ? (room.turnDeadline || 0) : 0;
  if (turnDeadline > 0 && turnDeadline === room.turnDeadlineSnap) {
    turnDeadline = serverNow + Math.max(0, Math.round(room.turnMonoDeadline - performance.now()));
  }
  return {
    code: room.code,
    stage: room.stage,
    handNumber: room.handNumber,
    smallBlind: room.settings.smallBlind,
    bigBlind: room.settings.bigBlind,
    startChips: room.settings.startChips,
    settings: room.settings,
    mode: room.mode || 'classic',
    tournament: room.tournament ? tournament.snapshot(room.tournament,Date.now()) : null,
    squid: squid.snapshot(room),
    isHost: !!viewer && viewer.name === room.hostName,
    hostName: room.hostName,
    nextHandPaused: !!room.nextHandPaused,
    nextHandDeadline: room.nextHandDeadline || 0,
    dealerSeat: room.dealerSeat,
    community: room.community,
    // 结算阶段筹码已发放，底池归零以免与弹窗结果对不上
    pot: ['showdown', 'handover'].includes(room.stage)
      ? 0
      : room.players.reduce((s, p) => s + (p ? p.totalBet : 0), 0),
    currentBet: room.currentBet,
    minRaise: room.minRaise,
    turnSeat: room.turnSeat,
    turnDeadline,
    turnSeq: room.turnSeq || 0,
    serverNow,
    youSeat: viewerIdx,
    gameOver: !!room.gameOver,
    economyTotal: room.economyTotal,
    // 本场战绩：在场玩家带实时筹码，离场玩家带存档盈亏；全场 Σ盈亏恒为 0。
    // 对局中已投入底池的 totalBet 尚未结算，实时盈亏需将其计入
    session: [
      ...[...room.session.entries()].map(([n, st]) => {
        // 对局中主动离开的玩家会以 left 标记留到本手结算，仍需把其筹码/下注计入实时零和。
        // 局间旧座位会保留到下一手；同名重新入座时优先使用当前座位。
        const sp = room.players.find((x) => x && x.name === n && !x.left)
          || room.players.find((x) => x && x.name === n && x.left);
        const owned = sp ? squid.estate(sp) + (['showdown', 'handover'].includes(room.stage) ? 0 : sp.totalBet) : 0;
        return { name: n, buyIn: st.buyIn, chips: sp ? sp.chips : 0, frozen: sp ? squid.frozen(sp) : 0, estate: owned, pl: owned - st.buyIn, hands: st.hands, wins: st.wins, left: !!(sp && sp.left) };
      }),
      ...room.sessionLeft.map((e) => ({ ...e, chips: null, left: true })),
    ],
    results: room.results,
    lastResult: room.lastResult,
    chatMessages: room.chatMessages.slice(-50),
    revealed: room.revealed,
    logs: room.logs.slice(-12),
    players: room.players.map((p, seat) => ({
      seat,
      name: p.name,
      avatar: p.avatar,
      avatarId: p.avatarId,
      lobbySeat: p.lobbySeat,
      chips: p.chips,
      frozen: squid.frozen(p),
      roundBet: p.roundBet,
      totalBet: p.totalBet,
      folded: p.folded,
      allIn: p.allIn,
      connected: p.connected,
      left: !!p.left,
      inHand: p.inHand,
      sittingOut: !!p.sittingOut,
      raiseAllowed: canRaise(room, p),
      isDealer: seat === room.dealerSeat,
      // 摊牌只公开仍在本手且未弃牌者；已弃牌者的底牌始终仅本人可见。
      hole: p.hole && (seat === viewerIdx || (room.revealed && p.inHand && !p.folded)) ? p.hole : null,
      shownCards: room.stage === 'handover' && room.results && room.results.forfeit && room.results.pots[0].winners[0].seat === seat ? (room.results.pots[0].winners[0].voluntaryCards || []) : [],
      holeCount: p.hole ? p.hole.length : 0,
    })),
  };
}

function broadcast(room) {
  if (['waiting','handover'].includes(room.stage)) squid.check(room);
  for (const p of room.players) {
    if (p && p.socketId && p.connected) {
      io.to(p.socketId).emit('state', sanitizeState(room, p.socketId));
    }
  }
}

function publicRoomInfo(room) {
  return {
    code: room.code,
    stage: room.stage,
    playerCount: seatCount(room),
    maxPlayers: MAX_PLAYERS,
  };
}

// ---------------- Socket 处理 ----------------
const nicknameSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

function isPayloadObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasFields(value, fields) {
  return isPayloadObject(value) && fields.every((field) => Object.prototype.hasOwnProperty.call(value, field));
}

/**
 * 昵称以 NFKC 统一兼容等价写法，并按字素簇（用户看到的字符）计数。
 * 控制字符、双向/零宽格式字符、孤立代理项直接拒绝，避免日志和同名判断被混淆。
 */
function normalizeNickname(input) {
  if (typeof input !== 'string') return { err: '昵称必须是 1-8 个可见字符' };
  if (input.length > 128) return { err: '昵称最多 8 个可见字符' };
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(input)) return { err: '昵称不能包含控制字符或零宽字符' };

  const name = input.normalize('NFKC').trim();
  if (!name) return { err: '昵称不能为空或只含空格' };
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) return { err: '昵称不能包含控制字符或零宽字符' };
  // 只有空白/组合附加符号不构成可辨认昵称；常见中文、字母、数字、标点和 emoji 均保留。
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(name)) return { err: '昵称必须包含可见字符' };

  const length = nicknameSegmenter
    ? [...nicknameSegmenter.segment(name)].length
    : Array.from(name).length;
  if (length < 1 || length > 8) return { err: '昵称必须是 1-8 个可见字符' };
  return { name };
}

function requireObjectPayload(payload, reply, fields) {
  if (!hasFields(payload, fields)) {
    reply({ ok: false, err: '请求参数格式错误' });
    return null;
  }
  return payload;
}

function requireEmptyPayload(payload, reply) {
  const isEmptyObject = isPayloadObject(payload) && Object.keys(payload).length === 0;
  if (payload !== undefined && payload !== null && !isEmptyObject) {
    reply({ ok: false, err: '该请求不接受额外参数' });
    return false;
  }
  return true;
}

/**
 * 统一处理 Socket 请求参数和异常：无 payload、非对象或处理器内部异常都给出回执，
 * 不让外部输入落到 process 的 uncaughtException 兜底。
 */
function onSocketRequest(socket, event, handler) {
  socket.on(event, (...args) => {
    const ack = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const payload = args.length ? args[0] : undefined;
    let answered = false;
    const reply = (body) => {
      if (!answered && ack) {
        answered = true;
        ack(body);
      }
    };
    try {
      handler(payload, reply);
    } catch (err) {
      console.error(`[socket:${event}]`, err && err.stack ? err.stack : err);
      reply({ ok: false, err: '请求处理失败，请重试' });
    }
  });
}

function rejectExistingRoom(socket, reply) {
  const current = findRoomBySocket(socket.id);
  if (!current) return false;
  reply({
    ok: false,
    err: `当前连接已在房间 ${current.code} 中，请先离开当前房间`,
    code: current.code,
  });
  return true;
}

function allowRequestRate(limiter, key, reply, message) {
  const result = limiter.take(key);
  if (result.ok) return true;
  reply({ ok: false, err: message, retryAfterMs: result.retryAfterMs });
  return false;
}

io.on('connection', (socket) => {
  const clientKey = networkPolicy.clientKey(socket.request);
  onSocketRequest(socket, 'create_room', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['name']);
    if (!data) return;
    const nick = normalizeNickname(data.name);
    if (nick.err) return reply({ ok: false, err: nick.err });
    if (rejectExistingRoom(socket, reply)) return;

    if (!allowRequestRate(guards.create, clientKey, reply, '创建房间过于频繁，请稍后再试')) return;

    const config=parseCreate(data);
    if(config.err)return reply({ok:false,err:config.err});
    const room = createRoom(nick.name);
    room.mode=config.mode;
    room.settings=config.settings;
    room.squid={enabled:config.mode==='squid',payment:config.payment,round:0,current:null,waitingReason:null};
    if(config.mode==='tournament')room.tournament=tournament.makeTournament(config.blindIntervalMinutes,config.settings.smallBlind,config.settings.bigBlind);
    const res = joinPlayer(room, socket, nick.name);
    if (res.err) {
      rooms.delete(room.code);
      return reply({ ok: false, err: res.err });
    }
    reply({ ok: true, code: room.code, token: res.token });
  });

  onSocketRequest(socket, 'room_info', (payload, reply) => {
    const data=requireObjectPayload(payload,reply,['code']);if(!data)return;
    if(typeof data.code!=='string'||!data.code.trim()||data.code.length>64||Object.keys(data).some(k=>k!=='code'))return reply({ok:false,err:'邀请码格式错误'});
    if(!allowRequestRate(guards.join,clientKey,reply,'查询/加入房间过于频繁，请稍后再试'))return;
    const room=rooms.get(data.code.trim().toUpperCase());
    if(!room){
      if(!allowRequestRate(guards.missingRoom,clientKey,reply,'尝试过于频繁，请稍后再试'))return;
      return reply({ok:false,err:'房间不存在，请核对邀请码'});
    }
    if(room.tournament&&room.tournament.status!=='waiting')return reply({ok:false,err:'锦标赛已开赛，不接受新玩家'});
    if(room.settings.locked)return reply({ok:false,err:'房主已锁定房间，暂不接受新玩家'});
    if(!['waiting','handover'].includes(room.stage))return reply({ok:false,err:'本局进行中，请稍等局结束后加入'});
    const count=room.players.filter(p=>p&&!p.left).length;
    if(count>=MAX_PLAYERS)return reply({ok:false,err:'房间已满（最多6人）'});
    const s=room.settings;
    reply({ok:true,info:{code:room.code,mode:room.mode||'classic',settings:{startChips:s.startChips,smallBlind:s.smallBlind,bigBlind:s.bigBlind,actionTime:s.actionTime,nextHandDelay:s.nextHandDelay,rebuyAllowed:s.rebuyAllowed},squidPayment:room.mode==='squid'?squid.snapshot(room).payment:null,blindIntervalMinutes:room.tournament?.intervalMinutes}});
  });

  onSocketRequest(socket, 'join_room', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['code', 'name']);
    if (!data) return;
    if (typeof data.code !== 'string' || !data.code.trim() || data.code.length > 64) {
      return reply({ ok: false, err: '邀请码格式错误' });
    }
    if (data.token !== undefined && (typeof data.token !== 'string' || data.token.length > 256)) {
      return reply({ ok: false, err: '重连凭证格式错误' });
    }
    const nick = normalizeNickname(data.name);
    if (nick.err) return reply({ ok: false, err: nick.err });
    if (rejectExistingRoom(socket, reply)) return;

    // 统一大写、去空格：邀请码不区分大小写输入
    const normalized = data.code.trim().toUpperCase();
    const room = rooms.get(normalized);
    const returning = room && room.players.find((p) => p && !p.left && p.name === nick.name
      && p.token && p.token === data.token
      && !(p.socketId && io.sockets.sockets.has(p.socketId)));
    // 正确 token 只能恢复自己的原座位，不因同网络有人刷房而失去断线保护。
    if (returning) {
      const res = joinPlayer(room, socket, nick.name, data.token);
      if (res.err) return reply({ ok: false, err: res.err });
      return reply({ ok: true, code: room.code, token: res.token });
    }
    if (!allowRequestRate(guards.join, clientKey, reply, '加入房间过于频繁，请稍后再试')) return;
    if (!room) {
      if (!allowRequestRate(guards.missingRoom, clientKey, reply, '尝试过于频繁，请稍后再试')) return;
      return reply({ ok: false, err: '房间不存在，请核对邀请码' });
    }
    if(room.tournament&&room.tournament.status!=='waiting')return reply({ok:false,err:'锦标赛已开赛，只能凭原身份重连'});
    // 断线重连：同名匹配到离线玩家时，任何阶段都允许恢复座位
    const offlineSameName = room.players.find((p) => p && !p.left && p.name === nick.name && !p.connected);
    // 满员判断按有效座位算（排除已离开的占位）；同名断线座位即将被 token 恢复，
    // 不计入满员，否则满员桌任何玩家刷新后都会被"房间已满"锁在门外（经用户授权的最小修复）
    if (room.players.filter((p) => p && !p.left && p !== offlineSameName).length >= MAX_PLAYERS) {
      return reply({ ok: false, err: '房间已满（最多 6 人）' });
    }
    if (!offlineSameName && room.settings.locked) {
      return reply({ ok: false, err: '房主已锁定房间，暂不接受新玩家' });
    }
    const stageOpen = ['waiting', 'handover'].includes(room.stage);
    if (!offlineSameName && !stageOpen) {
      return reply({ ok: false, err: '本局进行中，请稍等局结束后加入' });
    }
    const res = joinPlayer(room, socket, nick.name, data.token);
    if (res.err) return reply({ ok: false, err: res.err });
    reply({ ok: true, code: room.code, token: res.token });
  });

  onSocketRequest(socket, 'start_game', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    const room = findRoomBySocket(socket.id);
    if (!room) return reply({ ok: false, err: '不在房间中' });
    const p = room.players.find((x) => x && x.socketId === socket.id);
    if (!p || p.name !== room.hostName) return reply({ ok: false, err: '只有房主可以开始游戏' });
    if(room.tournament?.status!=='waiting'&&room.tournament)return reply({ok:false,err:'锦标赛已开赛或已结束'});
    if(room.tournament&&room.players.some(x=>x&&!x.left&&!x.connected))return reply({ok:false,err:'请等待所有参赛者在线后开赛'});
    // 只能在等待/局间开局，防止对局中重复开局重扣盲注
    if (!['waiting', 'handover'].includes(room.stage)) {
      return reply({ ok: false, err: '本局正在进行中' });
    }
    if (seatCount(room) < MIN_PLAYERS) return reply({ ok: false, err: '至少需要 2 名玩家' });
    // 清掉局间自动开局的定时器，避免手动开局后定时器再触发一次摧毁当前局
    if (room.nextHandPaused && room.handNumber > 0) return reply({ ok: false, err: '下一局已暂停，请先恢复自动发牌' });
    clearTimeout(room.nextHandTimer);
    room.nextHandTimer = null;
    room.nextHandDeadline = 0;
    room.gameOver = false;
    const started = startHand(room);
    reply(started || { ok: true });
  });

  onSocketRequest(socket, 'next_hand', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    const room = findRoomBySocket(socket.id);
    if (!room || room.stage !== 'handover') return reply({ ok: false, err: '当前不能开局' });
    if(room.tournament?.status==='finished')return reply({ok:false,err:'锦标赛已结束，不能继续发牌'});
    const p = room.players.find((x) => x && x.socketId === socket.id);
    if (!p || p.name !== room.hostName) return reply({ ok: false, err: '只有房主可以立即开始下一局' });
    if (room.nextHandPaused) return reply({ ok: false, err: '下一局已暂停，请先恢复自动发牌' });
    clearTimeout(room.nextHandTimer);
    room.nextHandTimer = null;
    room.nextHandDeadline = 0;
    const started = startHand(room);
    reply(started || { ok: true });
  });

  onSocketRequest(socket, 'set_next_hand_paused', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['paused']);
    if (!data) return;
    if (typeof data.paused !== 'boolean') return reply({ ok: false, err: '暂停参数格式错误' });
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find((x) => x && x.socketId === socket.id);
    if (!p || p.name !== room.hostName) return reply({ ok: false, err: '只有房主可以暂停或恢复下一局' });
    if(room.tournament?.status==='finished')return reply({ok:false,err:'锦标赛已结束'});
    if (room.nextHandPaused !== data.paused) {
      room.nextHandPaused = data.paused;
      addLog(room, data.paused ? '房主暂停下一局（当前手照常进行）' : '房主恢复下一局自动发牌');
      scheduleNextHandIfReady(room);
      broadcast(room);
    }
    reply({ ok: true });
  });

  // 创建后玩法固定，旧客户端也不能通过原切换接口改变玩法。
  onSocketRequest(socket, 'set_squid', (payload, reply) => {
    reply({ok:false,err:'玩法在创建时固定，请退出后重新创建房间'});
  });

  onSocketRequest(socket, 'set_squid_payment', (payload, reply) => {
    const data=requireObjectPayload(payload,reply,['payment']);if(!data)return;
    const err=paymentError(data.payment);
    if(err||Object.keys(data).some(k=>k!=='payment'))return reply({ok:false,err:err||'支付参数无效'});
    const room=findRoomBySocket(socket.id),p=room&&room.players.find(p=>p&&!p.left&&p.socketId===socket.id);
    if(!p||p.name!==room.hostName)return reply({ok:false,err:'只有房主可以修改支付额'});
    if(room.mode!=='squid')return reply({ok:false,err:'当前玩法没有鱿鱼支付设置'});
    if(!['waiting','handover'].includes(room.stage))return reply({ok:false,err:'只能在等待或局间修改下轮支付额'});
    const s=squid.init(room);
    if(s.payment===data.payment)return reply({ok:true});
    s.payment=data.payment;
    resumeNextHandIfReady(room);
    broadcast(room);reply({ok:true});
  });

  onSocketRequest(socket, 'cancel_squid_round', (payload, reply) => {
    if(!requireEmptyPayload(payload,reply))return;
    const room=findRoomBySocket(socket.id),p=room&&room.players.find(p=>p&&!p.left&&p.socketId===socket.id);
    if(!p||p.name!==room.hostName)return reply({ok:false,err:'只有房主可以取消本轮'});
    if(room.mode!=='squid')return reply({ok:false,err:'当前玩法没有鱿鱼轮次'});
    if(!['waiting','handover'].includes(room.stage))return reply({ok:false,err:'请在局间取消本轮'});
    squid.cancel(room,'房主取消本轮');
    squid.check(room);
    scheduleNextHandIfReady(room);
    broadcast(room);reply({ok:true});
  });

  // 只公开服务器选定的真实赢家底牌子集，手数防止迟到请求跨局。
  onSocketRequest(socket, 'show_winner_cards', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['handNumber', 'indices']);
    if (!data) return;
    if (!Number.isSafeInteger(data.handNumber) || !Array.isArray(data.indices) || data.indices.length < 1 || data.indices.length > 2 || data.indices.some(i => !Number.isInteger(i) || i < 0 || i > 1)) return reply({ ok: false, err: '亮牌参数无效' });
    const room = findRoomBySocket(socket.id);
    if (!room || room.stage !== 'handover' || room.handNumber !== data.handNumber || !room.results || !room.results.forfeit) return reply({ ok: false, err: '本手当前不能自愿亮牌' });
    const p = room.players.find(x => x && !x.left && x.socketId === socket.id);
    const winner = room.results.pots[0].winners[0];
    if (!p || room.players[winner.seat] !== p || !p.inHand || p.folded || !p.hole || p.hole.length !== 2) return reply({ ok: false, err: '只有本手弃牌单赢者可以亮牌' });
    const shown = winner.voluntaryCards || [];
    let changed = false;
    for (const index of data.indices) {
      if (!shown.some(e => e.index === index)) { shown.push({ index, card: { ...p.hole[index] } }); changed = true; }
    }
    if (changed) {
      winner.voluntaryCards = shown.sort((a, b) => a.index - b.index);
      // lastResult与当前results共享已结算快照；仅把公开子集加入快照。
      broadcast(room);
    }
    reply({ ok: true });
  });

  onSocketRequest(socket, 'choose_avatar', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['avatarId']);
    if (!data) return;
    if (!Number.isInteger(data.avatarId) || !SELECTABLE_AVATAR_IDS.has(data.avatarId)) return reply({ ok: false, err: '请选择现有头像' });
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find(x => x && x.socketId === socket.id);
    if (!p) return reply({ ok: false, err: '不在房间中' });
    p.avatarId = data.avatarId;
    broadcast(room); reply({ ok: true });
  });

  onSocketRequest(socket, 'choose_seat', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['seat']);
    if (!data) return;
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find(x => x && x.socketId === socket.id);
    if (!p) return reply({ ok: false, err: '不在房间中' });
    if (room.stage !== 'waiting' || room.handNumber !== 0) return reply({ ok: false, err: '只能在首次开局前选择座位' });
    if (!Number.isInteger(data.seat) || data.seat < 0 || data.seat >= 6) return reply({ ok: false, err: '座位无效' });
    if (room.players.some(x => x && !x.left && x !== p && x.lobbySeat === data.seat)) return reply({ ok: false, err: '该座位已有人，请选择空位' });
    p.lobbySeat = data.seat;
    room.players.sort((a, b) => a.lobbySeat - b.lobbySeat);
    broadcast(room); reply({ ok: true });
  });

  onSocketRequest(socket, 'export_session', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    const room = findRoomBySocket(socket.id);
    if (!room) return reply({ ok: false, err: '不在房间中' });
    if (!['waiting', 'handover'].includes(room.stage)) return reply({ ok: false, err: '本手尚未结算，请在局间导出战绩' });
    const { buildSessionCsv } = require('./session-csv');
    reply({ ok: true, csv: buildSessionCsv(room, sanitizeState(room, socket.id).session), filename: `好友局-${room.code}-战绩.csv` });
  });

  // 重买：筹码输光的玩家在两手之间补充筹码
  onSocketRequest(socket, 'rebuy', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find((x) => x && x.socketId === socket.id);
    if (!p) return reply({ ok: false, err: '已不在房间中，请刷新页面用邀请码重新加入' });
    if (room.gameOver) return reply({ ok: false, err: '本场游戏已结束，无法重买' });
    if(room.tournament)return reply({ok:false,err:'锦标赛禁止补买'});
    if (!['waiting', 'handover'].includes(room.stage)) return reply({ ok: false, err: '只能在本局结束后重买' });
    if (room.settings.rebuyAllowed === false) return reply({ ok: false, err: '本房间已禁止重买' });
    if (p.chips > 0 && !squid.canRebuy(room,p)) return reply({ ok: false, err: '你还有筹码，无需重买' });
    const amount = room.settings.startChips;
    p.chips += amount;
    p.sittingOut = false;
    room.economyTotal += amount;
    const st = room.session.get(p.name);
    if (st) st.buyIn += amount;
    addLog(room, `${p.name} 重买 ${amount} 筹码`);
    // 先回执再广播：客户端要先确认重买到账再收到含新筹码的状态，
    // 保证"筹码变化"与"到账通知"在订阅端严格有序
    reply({ ok: true });
    resumeNextHandIfReady(room);
    broadcast(room);
  });

  // 房管设置：房主在等待阶段修改起始筹码 / 盲注
  onSocketRequest(socket, 'update_settings', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, [
      'startChips', 'smallBlind', 'bigBlind', 'actionTime', 'nextHandDelay', 'rebuyAllowed',
    ]);
    if (!data) return;
    if(Object.keys(data).some(k=>!['startChips','smallBlind','bigBlind','actionTime','nextHandDelay','rebuyAllowed','locked','blindIntervalMinutes'].includes(k)))return reply({ok:false,err:'设置字段无效，玩法在创建时固定'});
    const { startChips, smallBlind, bigBlind, actionTime, nextHandDelay, rebuyAllowed } = data;
    if (typeof rebuyAllowed !== 'boolean') return reply({ ok: false, err: '重买设置格式错误' });
    if (data.locked !== undefined && typeof data.locked !== 'boolean') {
      return reply({ ok: false, err: '锁房设置格式错误' });
    }
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find((x) => x && x.socketId === socket.id);
    if (!room || !p) return reply({ ok: false, err: '不在房间中' });
    if (p.name !== room.hostName) return reply({ ok: false, err: '只有房主可以修改设置' });
    if(room.tournament?.status!=='waiting'&&room.tournament)return reply({ok:false,err:'开赛后不能修改比赛设置'});
    if(!room.tournament&&data.blindIntervalMinutes!==undefined)return reply({ok:false,err:'该玩法不使用升盲设置'});
    if(room.tournament&&(![5,10,15].includes(data.blindIntervalMinutes)||rebuyAllowed!==false))return reply({ok:false,err:'锦标赛禁止补买，升盲间隔仅支持5、10或15分钟'});
    if(room.tournament&&![startChips,smallBlind,bigBlind].every(Number.isSafeInteger))return reply({ok:false,err:'锦标赛筹码和盲注必须为整数'});
    if (room.stage !== 'waiting' || squid.init(room).current) return reply({ ok: false, err: '只能在等待且没有进行中的鱿鱼轮次时修改' });

    const sc = Math.round(Number(startChips));
    const sb = Math.round(Number(smallBlind));
    const bb = Math.round(Number(bigBlind));
    if (!Number.isFinite(sc) || sc < 100 || sc > 1000000) {
      return reply({ ok: false, err: '起始筹码需在 100 ~ 1,000,000 之间' });
    }
    if (!Number.isFinite(sb) || sb < 1 || !Number.isFinite(bb) || bb < sb) {
      return reply({ ok: false, err: '盲注无效：大盲需 ≥ 小盲 ≥ 1' });
    }
    if (bb * 20 > sc) return reply({ ok: false, err: '起始筹码至少为大盲注的 20 倍' });

    const at = Number(actionTime);
    if (!Number.isFinite(at) || ![20, 30, 45, 60].includes(at)) {
      return reply({ ok: false, err: '行动时长仅支持 20 / 30 / 45 / 60 秒' });
    }
    const nh = Number(nextHandDelay);
    if (!Number.isFinite(nh) || ![5, 10, 20].includes(nh)) {
      return reply({ ok: false, err: '局间倒计时仅支持 5 / 10 / 20 秒' });
    }
    const rb = rebuyAllowed !== false;
    const locked = data.locked === undefined ? !!room.settings.locked : data.locked;

    room.settings = {
      startChips: sc, smallBlind: sb, bigBlind: bb,
      actionTime: at, nextHandDelay: nh, rebuyAllowed: rb, locked,
    };
    if(room.tournament)room.tournament=tournament.makeTournament(data.blindIntervalMinutes,sb,bb);
    // 还没开过局：已就座玩家统一按新起始筹码重置（战绩买入同步重算）
    if (room.handNumber === 0) {
      room.players.forEach((x) => { if (x && !x.left) x.chips = sc; });
      room.economyTotal = sc * room.players.filter((x) => x && !x.left).length;
      room.session.forEach((st) => { st.buyIn = sc; });
      room.sessionLeft = [];
    }
    addLog(room, `房主修改设置：起始筹码 ${sc}，盲注 ${sb}/${bb}，行动 ${at}s，局间 ${nh}s${rb ? '' : '，禁止重买'}${locked ? '，已锁房' : ''}`);
    broadcast(room);
    reply({ ok: true, settings: room.settings });
  });

  onSocketRequest(socket, 'action', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['type']);
    if (!data) return;
    if (typeof data.type !== 'string'
      || (data.amount !== undefined && typeof data.amount !== 'number')) {
      return reply({ ok: false, err: '操作参数格式错误' });
    }
    const room = findRoomBySocket(socket.id);
    if (!room) return reply({ ok: false, err: '不在房间中' });
    if(room.tournament&&!['preflop','flop','turn','river'].includes(room.stage))return reply({ok:false,err:'当前没有进行中的下注'});
    const seat = room.players.findIndex((p) => p && p.socketId === socket.id);
    const res = applyAction(room, seat, data.type, data.amount);
    reply(res);
  });

  // 原 token 重连保留个人配额；换身份/换房仍共用网络配额。
  onSocketRequest(socket, 'chat_message', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['text']);
    if (!data) return;
    if (typeof data.text !== 'string' || data.text.length > 500) {
      return reply({ ok: false, err: '消息格式错误' });
    }
    const room = findRoomBySocket(socket.id);
    const seat = room && room.players.findIndex((p) => p && p.socketId === socket.id);
    const player = room && seat >= 0 ? room.players[seat] : null;
    if (!room || !player) return reply({ ok: false, err: '不在房间中' });

    const text = data.text.normalize('NFKC').trim().replace(/\s+/gu, ' ');
    if (!text) return reply({ ok: false, err: '消息不能为空' });
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text)) return reply({ ok: false, err: '消息包含不可见字符' });
    if (Array.from(text).length > 80) return reply({ ok: false, err: '消息最多 80 个字符' });

    const now = Date.now();
    if (!allowRequestRate(guards.chatPlayer, player.token, reply, '消息发得太快了')) return;
    if (!allowRequestRate(guards.chatAddress, clientKey, reply, '当前网络消息过于频繁，请稍后再试')) return;

    room.chatMessages.push({ id: room.nextChatId++, seat, name: player.name, text, at: now });
    if (room.chatMessages.length > 50) room.chatMessages.shift();
    reply({ ok: true });
    broadcast(room);
  });

  // 表情快捷互动：转发给全房间，在自己头像上冒泡展示
  const EMOJIS = ['😀', '😂', '😭', '👍', '🎉', '🤔', '😈', '🔥'];
  const emojiLast = new Map(); // socketId -> 上次发送时间（限频 1 次/秒）
  onSocketRequest(socket, 'emoji', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['emoji']);
    if (!data) return;
    if (typeof data.emoji !== 'string') return reply({ ok: false, err: '表情参数格式错误' });
    const room = findRoomBySocket(socket.id);
    if (!room) return reply({ ok: false, err: '不在房间中' });
    if (!EMOJIS.includes(data.emoji)) return reply({ ok: false, err: '不支持的表情' });
    const now = Date.now();
    if (now - (emojiLast.get(socket.id) || 0) < 1000) {
      return reply({ ok: false, err: '发太快啦' });
    }
    emojiLast.set(socket.id, now);
    const seat = room.players.findIndex((p) => p && p.socketId === socket.id);
    for (const p of room.players) {
      if (p && p.socketId && p.connected) io.to(p.socketId).emit('emoji', { seat, emoji: data.emoji });
    }
    reply({ ok: true });
  });

  // 暂离（不参与下局，保留座位和筹码）
  onSocketRequest(socket, 'sit_out', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find((x) => x && x.socketId === socket.id);
    if (!p) return reply({ ok: false, err: '不在房间中' });
    if(room.tournament)return reply({ok:false,err:'锦标赛不能暂离，可选择退赛'});
    p.sittingOut = true;
    const midHand = ['preflop', 'flop', 'turn', 'river'].includes(room.stage);
    if (midHand && p.inHand && !p.folded && !p.allIn) {
      p.folded = true;
      addLog(room, `${p.name} 暂离，自动弃牌`);
      advanceAfterSeatRemoval(room, room.players.indexOf(p));
    } else {
      addLog(room, `${p.name} 暂离（下局不参与）`);
    }
    broadcast(room);
    reply({ ok: true });
  });

  // 坐回（重新参与）
  onSocketRequest(socket, 'sit_back', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find((x) => x && x.socketId === socket.id);
    if (!p) return reply({ ok: false, err: '不在房间中' });
    if(room.tournament)return reply({ok:false,err:'锦标赛不支持暂离或坐回'});
    p.sittingOut = false;
    addLog(room, `${p.name} 坐回`);
    resumeNextHandIfReady(room);
    broadcast(room);
    reply({ ok: true });
  });

  // 踢人（仅房主）
  onSocketRequest(socket, 'kick_player', (payload, reply) => {
    const data = requireObjectPayload(payload, reply, ['seat']);
    if (!data) return;
    if (!Number.isInteger(data.seat) || data.seat < 0) return reply({ ok: false, err: '座位参数格式错误' });
    const room = findRoomBySocket(socket.id);
    const p = room && room.players.find((x) => x && x.socketId === socket.id);
    if (!room || !p) return reply({ ok: false, err: '不在房间中' });
    if(room.tournament&&room.tournament.status!=='waiting')return reply({ok:false,err:'锦标赛开赛后不能踢人'});
    if (p.name !== room.hostName) return reply({ ok: false, err: '只有房主可以踢人' });
    const target = room.players[data.seat];
    if (!target || target.left) return reply({ ok: false, err: '该座位无人' });
    if (target.name === room.hostName) return reply({ ok: false, err: '不能踢自己' });
    addLog(room, `${target.name} 被房主移出房间`);
    const midHandKick = ['preflop', 'flop', 'turn', 'river'].includes(room.stage);
    const targetSocketId = target.socketId;
    if (squid.init(room).current && room.squid.current.members.some(m=>m.name===target.name)) squid.cancel(room,'参与者被移出房间');
    target.left = true;
    target.connected = false;
    target.socketId = null;
    if (targetSocketId) {
      io.to(targetSocketId).emit('kicked', { reason: '房主将你移出房间' });
      const s = io.sockets.sockets.get(targetSocketId);
      if (s) s.disconnect(true);
    }
    // 对局中被踢：标记弃牌并推进行动队列，防止无手牌玩家参与摊牌分池
    if (midHandKick && target.inHand && !target.folded) {
      target.folded = true;
      advanceAfterSeatRemoval(room, data.seat);
    }
    if (!midHandKick) {
      // 局间立即归档；handover 仍保留旧桌序和 results 的 seat 引用，下一手再清退。
      // waiting 没有待展示的结算结果，可立即统一压缩。
      bankSession(room, target);
      if (room.stage === 'waiting') compactLeftPlayers(room);
    }
    if (room.stage === 'waiting' && room.dealerSeat >= room.players.length) room.dealerSeat = -1;
    clearTimeout(room.nextHandTimer);
    room.nextHandTimer = null;
    scheduleNextHandIfReady(room);
    broadcast(room);
    reply({ ok: true });
  });

  onSocketRequest(socket, 'leave_room', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    handleLeave(socket);
    reply({ ok: true });
  });

  socket.on('disconnect', () => {
    handleLeave(socket, true);
  });
});

/**
 * 加入/恢复座位。返回 { token } 表示成功，返回 { err } 表示失败。
 * 安全规则：同名玩家在线时拒绝进入（防冒名）；接管离线座位需 token 匹配，
 * 防止他人凭昵称劫持座位看底牌/代打。
 */
function joinPlayer(room, socket, name, token) {
  const existing = room.players.find((p) => p && !p.left && p.name === name);
  if (existing) {
    // "connected" 可能是刷新页面时的幽灵记录（旧 socket 已死但 disconnect 未到）：
    // 只有旧 socket 真实存活时才视为在线冲突，拒绝冒名进入
    const oldSocketAlive = existing.socketId && io.sockets.sockets.has(existing.socketId);
    if (oldSocketAlive && existing.socketId !== socket.id) {
      return { err: '该昵称已在线，请换一个昵称' };
    }
    // 接管（含刷新重连、断线恢复）都必须出示原 token，防止冒名劫持座位
    if (existing.token && token !== existing.token) {
      return { err: '该昵称已被其他玩家使用，请换一个昵称' };
    }
    const wasOffline = !existing.connected;
    clearTimeout(existing.tournamentOfflineTimer); existing.tournamentOfflineTimer=null; existing.tournamentOfflineDeadline=null;
    clearTimeout(room.waitingCleanupTimer);
    room.waitingCleanupTimer = null;
    existing.socketId = socket.id;
    existing.connected = true;
    ensureConnectedHost(room);
    if (!existing.token) existing.token = newToken();
    addLog(room, wasOffline ? `${name} 重新连接` : `${name} 重新进入（接管原座位）`);
    // 同一次行动的保护窗或原截止时间已到期时，立即结算超时。
    const seatIdx = room.players.indexOf(existing);
    const original = room.preGrace?.seat === seatIdx ? room.preGrace : null;
    if (original) room.preGrace = null;
    if (room.turnSeat === seatIdx) {
      const originalRemaining = original ? remainingMs(original.deadline, original.deadline, original.monoDeadline) : Infinity;
      if ((room.turnDeadline > 0 && remainingMs(room.turnDeadline, room.turnDeadlineSnap, room.turnMonoDeadline) <= 0) ||
          originalRemaining <= 0) {
        expireCurrentTurn(room);
      } else if (original) {
        armTurnTimerFor(room, originalRemaining, original);
      }
    }
    resumeStuckTurn(room);
    resumeNextHandIfReady(room);
    broadcast(room);
    return { token: existing.token };
  }
  clearTimeout(room.waitingCleanupTimer);
  room.waitingCleanupTimer = null;
  const avatar = AVATARS[room.players.filter(Boolean).length % AVATARS.length];
  const t = newToken();
  room.players.push({
    socketId: socket.id,
    name,
    token: t,
    avatar,
    avatarId: room.players.filter(Boolean).length % 6,
    lobbySeat: Array.from({ length: 6 }, (_, i) => i).find(i => !room.players.some(p => p && !p.left && p.lobbySeat === i)),
    chips: room.settings.startChips,
    hole: [],
    roundBet: 0,
    totalBet: 0,
    folded: false,
    allIn: false,
    inHand: false,
    connected: true,
    sittingOut: false,
  });
  if (room.handNumber === 0) room.players.sort((a, b) => a.lobbySeat - b.lobbySeat);
  room.economyTotal += room.settings.startChips;
  // 本场战绩登记：买入从当前设置起始筹码算起
  if (!room.session.has(name)) {
    room.session.set(name, { buyIn: room.settings.startChips, hands: 0, wins: 0 });
  }
  ensureConnectedHost(room);
  addLog(room, `${name} 加入房间`);
  resumeNextHandIfReady(room);
  broadcast(room);
  return { token: t };
}

function newToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function findRoomBySocket(socketId) {
  for (const room of rooms.values()) {
    if (room.players.some((p) => p && p.socketId === socketId)) return room;
  }
  return null;
}

/**
 * 恢复卡住的行动轮：修复前的版本里，断线玩家若正轮到行动，turnSeat 会被置 -1
 * 且没有任何定时器/事件再推进牌局（重连也不恢复）。重连时检测到这种冻结态，
 * 就把行动队列继续向前推。正常进行中的牌局 turnSeat >= 0，本函数直接返回。
 */
function resumeStuckTurn(room) {
  if (!['preflop', 'flop', 'turn', 'river'].includes(room.stage)) return;
  if (room.turnSeat >= 0) return;
  addLog(room, '牌局恢复，继续行动');
  consumeQueueAndAdvance(room, -1);
}

/**
 * 离场玩家战绩入账：以当前真实持有筹码计盈亏（pl = chips - buyIn）。
 * 其留在底池的 totalBet 之后会由在场玩家瓜分，盈亏在全场范围内仍然零和。
 */
function bankSession(room, p) {
  const st = room.session.get(p.name);
  if (!st) return;
  room.sessionLeft.push({
    name: p.name, buyIn: st.buyIn, pl: squid.estate(p) - st.buyIn, hands: st.hands, wins: st.wins,
  });
  room.session.delete(p.name);
}

// 等待/局间保留身份的房间无人在线时，最多保留10分钟。
// 不重复排期，避免阶段切换延长保留时间；返回者由joinPlayer取消。
function scheduleRetainedRoomCleanup(room) {
  if (!['waiting', 'handover'].includes(room.stage) || room.players.some(p => p && !p.left && p.connected) || room.waitingCleanupTimer) return;
  const timer = setTimeout(() => {
    if (room.waitingCleanupTimer !== timer) return;
    room.waitingCleanupTimer = null;
    if (rooms.get(room.code) !== room || !['waiting', 'handover'].includes(room.stage) || room.players.some(p => p && !p.left && p.connected)) return;
    clearTurnTimer(room);
    clearTimeout(room.nextHandTimer);
    room.nextHandTimer = null;
    room.nextHandDeadline = 0;
    clearTournamentTimers(room);
    rooms.delete(room.code);
  }, 10 * 60 * 1000);
  room.waitingCleanupTimer = timer;
  timer.unref();
}

// 保留断线身份的阶段，管理权交给在线有效玩家。
function ensureConnectedHost(room) {
  if (!['waiting', 'handover'].includes(room.stage)) return;
  const online = p => p && !p.left && p.connected;
  if (room.players.some(p => online(p) && p.name === room.hostName)) return;
  const nextHost = room.players.find(online);
  room.hostName = nextHost ? nextHost.name : null;
  if (nextHost) addLog(room, `${nextHost.name} 成为新房主`);
}

function transferHostAfterLeave(room, p) {
  if (['waiting', 'handover'].includes(room.stage)) { ensureConnectedHost(room); return; }
  if (p.name !== room.hostName) return;
  if(room.tournament){
    const next=room.players.find(x=>x&&!x.left&&x.connected);
    room.hostName=next?next.name:null;
    if(next)addLog(room,`${next.name} 成为新房主`);
    return;
  }
  const nextHost = room.players.find((x) => x && !x.left);
  room.hostName = nextHost ? nextHost.name : null;
  if (nextHost) addLog(room, `${nextHost.name} 成为新房主`);
}

function handleLeave(socket, isDisconnect = false) {
  const room = findRoomBySocket(socket.id);
  if (!room) return;
  const idx = room.players.findIndex((p) => p && p.socketId === socket.id);
  if (idx < 0) return;
  const p = room.players[idx];

  if(room.tournament?.status==='running'&&room.tournament.members[p.tournamentIndex]?.status==='active'){
    if(!isDisconnect){withdrawTournament(room,p,'主动退赛');return;}
    scheduleTournamentRetirement(room,p);
  }

  if (isDisconnect && ['waiting', 'handover'].includes(room.stage)) {
    p.connected = false; p.socketId = null;
    ensureConnectedHost(room);
    addLog(room, `${p.name} 离线，保留座位`);
    scheduleRetainedRoomCleanup(room);
    broadcast(room); return;
  }
  if (!isDisconnect && squid.init(room).current && room.squid.current.members.some(m=>m.name===p.name)) squid.cancel(room,'参与者主动离场');
  const midHand = !['waiting', 'handover'].includes(room.stage);
  if (midHand) {
    const wasInHand = p.inHand && !p.folded;
    p.connected = false;
    p.socketId = null;
    if (!isDisconnect) {
      // 明确退出与网络断线语义分离：本手保留占位以维持 seat 索引，结算后清退，不能再用 token 恢复。
      p.left = true;
      transferHostAfterLeave(room, p);
      if (wasInHand) {
        p.folded = true;
        addLog(room, `${p.name} 退出并弃牌`);
        advanceAfterSeatRemoval(room, idx);
      } else {
        addLog(room, `${p.name} 离开房间`);
      }
    } else if (room.turnSeat === idx) {
      addLog(room, `${p.name} 离线`);
      let original = {
        deadline: room.turnDeadline,
        monoDeadline: room.turnDeadline === room.turnDeadlineSnap ? room.turnMonoDeadline : undefined,
      };
      let originalRemaining = remainingMs(original.deadline, original.deadline, original.monoDeadline);
      const previous = room.preGrace;
      if (previous?.seat === idx) {
        const previousRemaining = remainingMs(previous.deadline, previous.deadline, previous.monoDeadline);
        if (previousRemaining < originalRemaining) {
          original = previous;
          originalRemaining = previousRemaining;
        }
      }
      room.preGrace = { seat: idx, deadline: original.deadline };
      Object.defineProperty(room.preGrace, 'monoDeadline', { value: original.monoDeadline });
      const ms = Math.max(1, Math.min(DISCONNECT_GRACE_MS, originalRemaining));
      armTurnTimerFor(room, ms, ms === originalRemaining ? original : null);
    } else {
      addLog(room, `${p.name} 离线`);
    }
    // 断线且不在行动中：什么都不做，保持手牌；等轮到他时 armTurnTimer 自动给保护窗口
  } else {
    // 不把槽位置为 null：座位索引被 turnSeat/youSeat/客户端按位引用，
    // 置 null 会让 sanitizeState 崩溃。改为打 left 标记，下一局开始时统一清场。
    p.left = true;
    p.connected = false;
    p.socketId = null;
    addLog(room, `${p.name} 离开房间`);
    // 离场玩家战绩入账（以当前真实持有筹码计盈亏）
    bankSession(room, p);
    // 房主离开：转移给剩余玩家中的第一位
    transferHostAfterLeave(room, p);
    // handover 需保留旧桌序和 results 的 seat 引用，统一在下一手开始时清退；
    // waiting 没有待展示的结算结果，可立即压缩并同步庄家锚点。
    if (room.stage === 'waiting') compactLeftPlayers(room);
    if (room.stage === 'waiting' && room.dealerSeat >= room.players.length) room.dealerSeat = -1;
    // 局间有人离开后要重排自动开局的定时器，否则永远卡在本局结束
    clearTimeout(room.nextHandTimer);
    room.nextHandTimer = null;
    scheduleNextHandIfReady(room);
  }
  scheduleRetainedRoomCleanup(room);
  broadcast(room);

  // 房间空了就销毁
  if (seatCount(room) === 0) {
    clearTurnTimer(room);
    clearTimeout(room.nextHandTimer);
    clearTimeout(room.waitingCleanupTimer);
    clearTournamentTimers(room);
    rooms.delete(room.code);
  }
}

const PORT = process.env.PORT || 3000;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`德州扑克服务器已启动: http://localhost:${PORT}`);
  });
}

// 供自动化测试使用
module.exports = {
  server, io, rooms,
  evaluate7, computePots, score5, newDeck, describeScore, normalizeNickname, newToken,
  applyAction, canRaise, oddChipWinnerOrder, awardPot,
  __test: { showdown, consumeQueueAndAdvance },
};
