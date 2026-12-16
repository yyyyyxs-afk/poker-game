'use strict';
const squid = require('./squid');
const tournament = require('./tournament');
const {
  newDeck, evaluate7, cmpScore, stageLabel, cardText, computePots, awardPot,
} = require('./poker-hand');

// 每个实例只捕获服务依赖，所有对局状态均由调用方通过 room 传入。
function createPokerEngine({
  broadcast, ensureConnectedHost, scheduleRetainedRoomCleanup, armTournamentClock,
  finishTournamentRound, bankSession, scheduleNextHandIfReady, setTurn, clearTurnTimer,
  remainingMs, expireCurrentTurn, compactLeftPlayers, MIN_PLAYERS, MAX_PLAYERS,
  touchRoom = () => {}, nowMs = Date.now,
}) {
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
      const now=nowMs();
      if (room.tournament.status==='waiting') tournament.start(room.tournament, playable, now);
      room.tournament.appliedLevel=tournament.levelAt(room.tournament,now);
      Object.assign(room.settings,tournament.blindsAt(room.tournament,room.tournament.appliedLevel));
      armTournamentClock(room);
    }

    const sbAmt = room.settings.smallBlind;
    const bbAmt = room.settings.bigBlind;
    touchRoom(room);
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

    touchRoom(room);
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

  return {
    addLog, canRaise, startHand, applyAction, advanceAfterSeatRemoval,
    showdown, consumeQueueAndAdvance, resumeStuckTurn,
  };
}

module.exports = { createPokerEngine };
