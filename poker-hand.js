'use strict';
const crypto = require('crypto');
const pokerRules = require('./poker-rules');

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

function stageLabel(stage) {
  return { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌' }[stage] || stage;
}
function cardText(c) {
  const label = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' }[c.r] || c.r;
  const suit = { s: '♠', h: '♥', d: '♦', c: '♣' }[c.s];
  return `${suit}${label}`;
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

module.exports = {
  SUITS, newDeck, score5, cmpScore, describeScore, evaluate7, stageLabel, cardText,
  computePots, oddChipWinnerOrder, awardPot,
};
