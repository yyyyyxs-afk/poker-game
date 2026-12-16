/**
 * 多人在线德州扑克 - 服务端（权威逻辑）
 *
 * 规则：无限注德州扑克 (No-Limit Texas Hold'em)
 * 流程：发牌 -> 翻牌前 -> 翻牌 -> 转牌 -> 河牌 -> 摊牌（含边池分配）
 */
const squid = require('./squid');
const tournament = require('./tournament');
const { evaluate7, computePots, score5, newDeck, describeScore, oddChipWinnerOrder, awardPot } = require('./poker-hand');
const { createPokerEngine } = require('./poker-engine');
const { createRoom, seatCount, compactLeftPlayers, bankSession } = require('./room-state');
const { normalizeNickname, requireObjectPayload, requireEmptyPayload, onSocketRequest, allowRequestRate } = require('./socket-request');
const {parseCreate,paymentError}=require('./room-config');
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { Server } = require('socket.io');
const { createNetworkPolicy, createGuards } = require('./network-guard');

function positiveLimit(name, fallback, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} 必须为 1 到 ${max} 之间的整数`);
  }
  return value;
}

const MAX_ROOMS = positiveLimit('POKER_MAX_ROOMS', 200, 10000);
const IDLE_ROOM_MS = positiveLimit('POKER_IDLE_ROOM_MS', 2 * 60 * 60 * 1000);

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
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 6;
// 断线保护窗口：对局中掉线不立即判负，给这么长时间回来
// （重连恢复剩余行动时间，不会因断线获得额外思考时间）
const DISCONNECT_GRACE_MS = 8000;
// ---------------- 房间管理 ----------------
/** rooms: Map<code, Room> */
const rooms = new Map();

const SELECTABLE_AVATAR_IDS = new Set(Array.from({ length: 12 }, (_, i) => i));
const AVATARS = ['🦊', '🐼', '🐯', '🦁', '🐸', '🐵', '🐨', '🦉'];

const {
  addLog, canRaise, startHand, applyAction, advanceAfterSeatRemoval,
  showdown, consumeQueueAndAdvance, resumeStuckTurn,
} = createPokerEngine({
  broadcast, ensureConnectedHost, scheduleRetainedRoomCleanup, armTournamentClock,
  finishTournamentRound, bankSession, scheduleNextHandIfReady, setTurn, clearTurnTimer,
  remainingMs, expireCurrentTurn, compactLeftPlayers, MIN_PLAYERS, MAX_PLAYERS,
  touchRoom, nowMs: () => Date.now(),
});

function touchRoom(room) {
  room.lastActivityAt = Date.now();
}

function destroyRoom(room) {
  clearTurnTimer(room);
  clearTimeout(room.nextHandTimer);
  clearTimeout(room.waitingCleanupTimer);
  room.nextHandTimer = room.waitingCleanupTimer = null;
  room.nextHandDeadline = 0;
  clearTournamentTimers(room);
  if (rooms.get(room.code) === room) rooms.delete(room.code);
}

function sweepIdleRooms(now = Date.now(), idleMs = IDLE_ROOM_MS) {
  for (const room of rooms.values()) {
    if (['preflop', 'flop', 'turn', 'river'].includes(room.stage)) continue;
    if (!['waiting', 'handover'].includes(room.stage) && room.gameOver !== true) continue;
    if (now - (room.lastActivityAt || 0) < idleMs) continue;
    destroyRoom(room);
    for (const p of room.players) {
      if (!p?.connected || !p.socketId) continue;
      try {
        io.sockets.sockets.get(p.socketId)?.emit('room_closed', { code: room.code });
      } catch (_) {}
    }
  }
}

let idleSweepTimer;
server.on('listening', () => {
  idleSweepTimer = setInterval(sweepIdleRooms, 5 * 60 * 1000);
  idleSweepTimer.unref();
});
server.on('close', () => {
  clearInterval(idleSweepTimer);
  for (const room of rooms.values()) destroyRoom(room);
});

function setTurn(room, seat) {
  room.turnSeat = seat;
  if (seat >= 0) {
    room.turnSeq = (room.turnSeq || 0) + 1;
    armTurnTimer(room);
  } else {
    clearTurnTimer(room);
  }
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
  const delay = (room.settings.nextHandDelay || 20) * 1000;
  room.nextHandDeadline = Date.now() + delay;
  const timer = setTimeout(() => {
    if (room.nextHandTimer !== timer) return;
    room.nextHandTimer = null;
    room.nextHandDeadline = 0;
    if (rooms.get(room.code) !== room || room.stage !== 'handover' || room.nextHandPaused) return;
    startHand(room);
  }, delay);
  room.nextHandTimer = timer;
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

// ---------------- Socket 处理 ----------------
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
    if (rooms.size >= MAX_ROOMS) sweepIdleRooms();
    if (rooms.size >= MAX_ROOMS) return reply({ ok: false, err: '当前房间数已达服务器上限，请稍后再试' });
    const room = createRoom(rooms, nick.name, Date.now());
    room.mode=config.mode;
    room.settings=config.settings;
    room.squid={enabled:config.mode==='squid',payment:config.payment,round:0,current:null,waitingReason:null};
    if(config.mode==='tournament')room.tournament=tournament.makeTournament(config.blindIntervalMinutes,config.settings.smallBlind,config.settings.bigBlind);
    const res = joinPlayer(room, socket, nick.name);
    if (res.err) {
      destroyRoom(room);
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
    if (started?.ok !== false) touchRoom(room);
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
    if (started?.ok !== false) touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
    broadcast(room); reply({ ok: true });
  });

  onSocketRequest(socket, 'export_session', (payload, reply) => {
    if (!requireEmptyPayload(payload, reply)) return;
    const room = findRoomBySocket(socket.id);
    if (!room) return reply({ ok: false, err: '不在房间中' });
    if (!['waiting', 'handover'].includes(room.stage)) return reply({ ok: false, err: '本手尚未结算，请在局间导出战绩' });
    const { buildSessionCsv } = require('./session-csv');
    const csv = buildSessionCsv(room, sanitizeState(room, socket.id).session);
    touchRoom(room);
    reply({ ok: true, csv, filename: `好友局-${room.code}-战绩.csv` });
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
    touchRoom(room);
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
  touchRoom(room);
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

// 等待/局间保留身份的房间无人在线时，最多保留10分钟。
// 不重复排期，避免阶段切换延长保留时间；返回者由joinPlayer取消。
function scheduleRetainedRoomCleanup(room) {
  if (!['waiting', 'handover'].includes(room.stage) || room.players.some(p => p && !p.left && p.connected) || room.waitingCleanupTimer) return;
  const timer = setTimeout(() => {
    if (room.waitingCleanupTimer !== timer) return;
    room.waitingCleanupTimer = null;
    if (rooms.get(room.code) !== room || !['waiting', 'handover'].includes(room.stage) || room.players.some(p => p && !p.left && p.connected)) return;
    destroyRoom(room);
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
  touchRoom(room);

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
  if (seatCount(room) === 0) destroyRoom(room);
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
  __test: { showdown, consumeQueueAndAdvance, sweepIdleRooms, MAX_ROOMS, IDLE_ROOM_MS },
};
