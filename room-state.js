'use strict';
const crypto = require('crypto');
const squid = require('./squid');

const START_CHIPS = 2000;   // 初始筹码
const SMALL_BLIND = 10;
const BIG_BLIND = 20;
// 邀请码：6 位大写字母数字，排除易混淆字符（0/O、1/I/L）
const ROOM_CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_CODE_LEN = 6;

function genRoomCode(rooms) {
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

function createRoom(rooms, hostName, now = Date.now()) {
  const code = genRoomCode(rooms);
  const room = {
    code,
    lastActivityAt: now,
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

module.exports = { createRoom, seatCount, compactLeftPlayers, bankSession };
