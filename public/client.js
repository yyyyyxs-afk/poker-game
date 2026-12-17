/* 德州扑克客户端（A1 Phase 2 视觉结构版）
 * 牌局数据、Socket.IO 协议与操作逻辑保持不变；
 * 本轮重写 DOM 渲染：Header / Play Stage（牌桌 + 席位 + 下注层）/ Hero Dock / Raise Controller。 */
const socket = io();

let mySeat = -1;
let state = null;
let raiseOpen = false;
let raiseContext = '';
let allInIntent = null;
let activeRoomCode = '';
let roomConnectionReady = false;

// ---------------- 音效（Web Audio 合成，无外部资源，见 audio.js） ----------------
const { tone, sfx } = createPokerAudio();

// ---------------- Header 菜单 / 记录与聊天面板 / 无障碍弹窗（详见 modal-chrome.js） ----------------
const sessionOverlay = document.getElementById('session-overlay');
const tournamentOverlay = document.getElementById('tournament-overlay');
const rulesOverlay = document.getElementById('rules-overlay');
const rulesCloseBtn = document.getElementById('btn-rules-close');
const rulesTabs = [...document.querySelectorAll('[data-rules-tab]')];
const rulesPanels = [...document.querySelectorAll('[data-rules-panel]')];
let rulesReturnFocus = null;

const { menuBtn, closeMenu, closeRoomInfo, setLogCollapsed, syncChatUnread } = initHeaderAndPanels({
  getState: () => state,
  onRenderChats: () => renderChats(),
  onLayoutChange: () => {
    if (!state) return;
    requestAnimationFrame(() => {
      renderSeats();
      renderBets();
      if (raiseOpen && typeof positionRaisePanel === 'function') positionRaisePanel();
      if (typeof syncSeatPopover === 'function') syncSeatPopover();
    });
  },
});
const { getTopOpenModal, restoreModalFocus } = createModalManager({
  getOverlays: () => [
    { el: settingsOverlay, close: closeSettings },
    { el: resultOverlay, close: closeResultDetail },
    { el: sessionOverlay, close: closeSession },
    { el: tournamentOverlay, close: closeTournament },
    { el: rulesOverlay, close: closeRules },
  ],
});

function selectRulesTab(name) {
  rulesTabs.forEach((tab) => {
    const active = tab.dataset.rulesTab === name;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });
  rulesPanels.forEach((panel) => panel.classList.toggle('hidden', panel.dataset.rulesPanel !== name));
}

// 牌型速查按当前房间玩法切换：短牌与经典的牌型顺序不同，各自显示自己的表。
// 大厅（还没有房间状态）按经典显示。
function renderHandRanks(mode = state?.mode || 'classic') {
  const isShort = mode === 'short';
  document.getElementById('hand-ranks-classic').classList.toggle('hidden', isShort);
  document.getElementById('hand-ranks-short').classList.toggle('hidden', !isShort);
  document.getElementById('rank-mode-note').classList.toggle('hidden', !isShort);
}

function openRules(tab = 'quick', trigger = document.activeElement) {
  const activeModal = getTopOpenModal();
  rulesReturnFocus = activeModal && activeModal.contains(document.activeElement)
    ? document.activeElement : trigger;
  renderHandRanks();
  selectRulesTab(tab);
  rulesOverlay.classList.remove('hidden');
  document.body.classList.add('modal-open');
  rulesCloseBtn.focus();
}

function closeRules() {
  if (rulesOverlay.classList.contains('hidden')) return;
  rulesOverlay.classList.add('hidden');
  document.body.classList.remove('modal-open');
  const returnFocus = rulesReturnFocus;
  rulesReturnFocus = null;
  restoreModalFocus(returnFocus, [document.getElementById('btn-rules-lobby'), menuBtn]);
}

document.getElementById('btn-rules-lobby').addEventListener('click', (event) => openRules('quick', event.currentTarget));
document.getElementById('btn-rules-game').addEventListener('click', () => {
  closeMenu();
  openRules('quick', menuBtn);
});
rulesTabs.forEach((tab) => tab.addEventListener('click', () => selectRulesTab(tab.dataset.rulesTab)));
rulesCloseBtn.addEventListener('click', closeRules);
rulesOverlay.addEventListener('click', (event) => { if (event.target === rulesOverlay) closeRules(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeRules(); });

// ---------------- 大厅（详见 lobby-ui.js） ----------------
let lobbyExpectedRoom = '';
const { storedToken } = initLobbyUI({
  socket,
  createLobbyRequests,
  onEnterRoom: (code) => enterRoom(code),
  onPendingRoomChange: (code) => { lobbyExpectedRoom = code; },
});

function enterRoom(code) {
  const normalizedCode = String(code || '').trim().toUpperCase();
  if (!normalizedCode) return;
  roomClosed = false;
  if (typeof pendingRoomCommands !== 'undefined') pendingRoomCommands.clear();
  resetTableToastBaseline();
  activeRoomCode = normalizedCode;
  roomConnectionReady = socket.connected;
  hideRaisePanel();
  const name = document.getElementById('nickname').value.trim();
  if (name) localStorage.setItem('poker-nickname', name);
  saveLastRoom(normalizedCode, name || localStorage.getItem('poker-nickname') || '');
  document.getElementById('lobby').classList.add('hidden');
  document.getElementById('game').classList.remove('hidden');
  document.getElementById('room-code-display').textContent = normalizedCode;
  chatDelivery.refresh();
  mobileView.refresh();
}

// ---------------- 断线自动重连（token 恢复座位，客户端行为） ----------------
// 服务端断线保护窗口与座位语义不变；这里只做：断线后 socket 重连成功时，
// 用本地保存的房号/昵称/token 恢复座位；等待有时限，拿到本人状态后再允许行动。
const LAST_ROOM_KEY = 'poker-last-room';
let roomClosed = false;
function saveLastRoom(code, name) {
  if (!code || !name) return;
  localStorage.setItem(LAST_ROOM_KEY, JSON.stringify({ code, name }));
}
function getLastRoom() {
  try { return JSON.parse(localStorage.getItem(LAST_ROOM_KEY) || 'null'); }
  catch { return null; }
}
function clearLastRoom() { localStorage.removeItem(LAST_ROOM_KEY); }

const connOverlay = document.getElementById('conn-overlay');
const connMsg = document.getElementById('conn-msg');
const connSub = document.getElementById('conn-sub');
const connActions = document.getElementById('conn-actions');
function setConnState(msg, sub, showActions, showReconnect = true) {
  connMsg.textContent = msg;
  connSub.textContent = sub || '';
  connActions.classList.toggle('hidden', !showActions);
  const reconnectBtn = document.getElementById('btn-reconnect');
  if (reconnectBtn) reconnectBtn.classList.toggle('hidden', !showActions || !showReconnect);
}
const roomRecovery = createRoomRecovery({
  socket,
  getTarget: () => {
    const last = getLastRoom();
    if (!activeRoomCode || last?.code !== activeRoomCode) return null;
    return { code: last.code, name: last.name, token: storedToken()[`${last.code}_${last.name}`] };
  },
  onChange: (status, detail) => {
    if (status === 'offline' || status === 'restoring') resetTableToastBaseline();
    roomConnectionReady = false;
    connOverlay.classList.remove('hidden');
    setConnState(status === 'restoring' ? '正在恢复牌局…' : status === 'offline' ? '连接断开，正在重连…' : '暂时无法恢复牌局', detail, status !== 'restoring');
  },
  onRestored: target => {
    enterRoom(target.code);
    connOverlay.classList.add('hidden');
    flashTip('已重新连接，回到牌局');
  },
});
const actionDelivery = createActionDelivery({
  socket,
  isReady: () => roomConnectionReady && !!state && state.code === activeRoomCode && state.turnSeat === mySeat,
  onWaiting: waiting => {
    const buttons = document.getElementById('action-buttons');
    buttons.classList.toggle('is-waiting', waiting);
    if (waiting) buttons.setAttribute('aria-busy', 'true');
    else buttons.removeAttribute('aria-busy');
  },
  onError: flashTip,
  onSuccess: () => sfx.bet(),
});
document.getElementById('btn-reconnect').addEventListener('click', () => {
  roomRecovery.start();
});
document.getElementById('btn-conn-lobby').addEventListener('click', () => {
  clearLastRoom();
  location.replace(location.pathname);
});

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  }
  // 非安全上下文（http 局域网/隧道地址）降级：弹出选择方便手动复制
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Promise.resolve(ok);
  } catch { return Promise.resolve(false); }
}
const copyFlashTimers = new WeakMap();
function flashCopied(btn, ok) {
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  clearTimeout(copyFlashTimers.get(btn));
  btn.textContent = ok ? '已复制' : '请手动复制';
  copyFlashTimers.set(btn, setTimeout(() => {
    btn.textContent = btn.dataset.label;
    copyFlashTimers.delete(btn);
  }, 1200));
}
document.getElementById('btn-copy-code').onclick = () => {
  const code = state?.code || '';
  copyText(code).then((ok) => flashCopied(document.getElementById('btn-copy-code'), ok));
};
document.getElementById('btn-copy-link').onclick = () => {
  const code = state?.code || '';
  const url = location.origin + location.pathname + '?room=' + code;
  copyText(url).then((ok) => flashCopied(document.getElementById('btn-copy-link'), ok));
};
document.getElementById('btn-invite').onclick = async () => {
  const code = state?.code || '';
  const url = location.origin + location.pathname + '?room=' + code;
  const share = { title: '德州扑克好友局', text: `加入我的德州扑克房间 ${code}`, url };
  if (navigator.share) {
    try { await navigator.share(share); return; } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  const ok = await copyText(url);
  showToast(ok ? '邀请链接已复制，发给朋友即可' : '复制失败，请从左上角菜单复制');
};
const leaveBtn = document.getElementById('btn-leave');
let leavingRoom = false;
leaveBtn.onclick = () => {
  if (leavingRoom) return;
  const participant=state?.tournament?.members.find(m=>m.name===state.players[mySeat]?.name);
  if(state?.tournament?.status==='running'&&participant?.status==='active'&&!confirm('退出将作为退赛，已投入筹码留在底池，剩余筹码退出赛事，不能重新参赛。确定退出？'))return;
  leavingRoom = true;
  leaveBtn.disabled = true;
  leaveBtn.textContent = '退出中…';
  closeMenu();
  clearLastRoom(); // 先断开自动恢复资格，退出期间即使 socket 抖动也不会回座
  roomRecovery.cancel();
  actionDelivery.cancel();
  roomConnectionReady = false;
  activeRoomCode = '';
  hideRaisePanel();
  connOverlay.classList.add('hidden');
  let finished = false;
  let fallbackTimer;
  const finishLeave = () => {
    if (finished) return;
    finished = true;
    clearTimeout(fallbackTimer);
    location.replace(location.pathname);
  };
  if (!socket.connected) { finishLeave(); return; }
  fallbackTimer = setTimeout(finishLeave, 1500);
  socket.emit('leave_room', null, finishLeave);
};

// 开始游戏（仅房主在等待阶段且人数 >= 2 时显示）
const pendingRoomCommands = new Set();
function emitRoomCommand(event, payload, onDone, { key = event, timeoutMs = 8000, onError = flashTip, requireReady = true } = {}) {
  if (pendingRoomCommands.has(key)) return false;
  if (roomClosed || !socket.connected || (requireReady && (!roomConnectionReady || !activeRoomCode))) {
    onError('连接尚未恢复，本次操作未发送');
    return false;
  }
  pendingRoomCommands.add(key);
  let settled = false;
  const finish = (res, timedOut = false) => {
    if (settled) return;
    settled = true;
    pendingRoomCommands.delete(key);
    if (timedOut || !res || typeof res.ok !== 'boolean') {
      onError('操作结果未确认，请核对最新牌局后再试');
      return;
    }
    onDone(res);
  };
  try {
    const timed = typeof socket.timeout === 'function' ? socket.timeout(timeoutMs) : null;
    if (timed && timed.volatile && typeof timed.volatile.emit === 'function') {
      timed.volatile.emit(event, payload, (err, res) => finish(res, !!err));
    } else {
      socket.emit(event, payload, (res) => finish(res, false));
    }
  } catch (_) {
    finish(null, true);
  }
  return true;
}

function cleanupRoomSession() {
  clearLastRoom();
  roomRecovery.cancel();
  actionDelivery.cancel();
  pendingRoomCommands.clear();
  roomConnectionReady = false;
  activeRoomCode = '';
  hideRaisePanel();
  resetFoldBtn();
  stopTurnTimer();
  stopNextHandCountdown();
  clearInterval(tournamentClockTimer);
  tournamentClockTimer = null;
  closeMenu();
  if (typeof closeRoomInfo === 'function') closeRoomInfo();
  if (typeof closeSeatPopover === 'function') closeSeatPopover();
  sessionOverlay.classList.add('hidden');
  settingsOverlay.classList.add('hidden');
  resultOverlay.classList.add('hidden');
  resultDetailOpen = false;
  tournamentOverlay.classList.add('hidden');
}

document.getElementById('btn-start').onclick = () => {
  emitRoomCommand('start_game', null, (res) => {
    if (!res.ok) flashTip(res.err);
  });
};

// 重买（筹码输光后在两手之间补充）
document.getElementById('btn-rebuy').onclick = () => {
  emitRoomCommand('rebuy', null, (res) => {
    if (!res.ok) flashTip(res.err);
  });
};

// 暂离 / 坐回（暂离入口在 Header 汉堡菜单内，点击后收起菜单）
document.getElementById('btn-sit-out').onclick = () => {
  closeMenu();
  emitRoomCommand('sit_out', null, (res) => {
    if (!res.ok) flashTip(res.err);
  });
};
document.getElementById('btn-sit-back').onclick = () => {
  emitRoomCommand('sit_back', null, (res) => {
    if (!res.ok) flashTip(res.err);
  });
};

// 被踢出
socket.on('kicked', (payload) => {
  roomClosed = true;
  cleanupRoomSession();
  alert((payload && payload.reason) || '你已被移出房间');
  location.replace(location.pathname);
});

// 房间空闲回收关闭
socket.on('room_closed', (payload) => {
  const closedCode = String((payload && payload.code) || '').trim().toUpperCase();
  if (!activeRoomCode || (closedCode && closedCode !== activeRoomCode)) return;
  roomClosed = true;
  cleanupRoomSession();
  setConnState('房间已关闭', '该房间因长时间无操作已自动回收，可返回大厅创建或加入新房间。', true, false);
  connOverlay.classList.remove('hidden');
  const lobbyBtn = document.getElementById('btn-conn-lobby');
  if (lobbyBtn) lobbyBtn.focus();
});

// ---------------- 房管设置 ----------------
const settingsOverlay = document.getElementById('settings-overlay');
const settingsBtn = document.getElementById('btn-settings');
const settingsFirstControl = document.getElementById('set-start-chips');
let settingsReturnFocus = null;

settingsBtn.onclick = () => {
  const activeModal = getTopOpenModal();
  settingsReturnFocus = activeModal && activeModal.contains(document.activeElement)
    ? document.activeElement : settingsBtn;
  document.getElementById('set-start-chips').value = state.settings.startChips;
  document.getElementById('set-sb').value = state.settings.smallBlind;
  document.getElementById('set-bb').value = state.settings.bigBlind;
  // 兼容旧服务端：新字段缺失时按默认值回显
  document.getElementById('set-action-time').value = String(state.settings.actionTime || 45);
  document.getElementById('set-next-hand').value = String(state.settings.nextHandDelay || 20);
  document.getElementById('set-rebuy').value = String(state.settings.rebuyAllowed !== false);
  document.getElementById('set-rebuy-row').classList.toggle('hidden',state.mode==='tournament');
  document.getElementById('set-blind-interval-row').classList.toggle('hidden',state.mode!=='tournament');
  if(state.tournament)document.getElementById('set-blind-interval').value=String(state.tournament.intervalMinutes);
  document.getElementById('set-locked').value = String(!!state.settings.locked);
  document.getElementById('settings-error').textContent = '';
  settingsOverlay.classList.remove('hidden');
  settingsFirstControl.focus();
};
function closeSettings() {
  if (settingsOverlay.classList.contains('hidden')) return;
  settingsOverlay.classList.add('hidden');
  const returnFocus = settingsReturnFocus;
  settingsReturnFocus = null;
  restoreModalFocus(returnFocus, [settingsBtn, menuBtn]);
}
document.getElementById('btn-settings-close').onclick = closeSettings;
settingsOverlay.addEventListener('click', (event) => { if (event.target === settingsOverlay) closeSettings(); });
document.getElementById('btn-settings-save').onclick = saveSettings;
function saveSettings() {
  const chipsValue=id=>state.mode==='tournament'?Number(document.getElementById(id).value):parseInt(document.getElementById(id).value,10);
  const payload = {
    startChips: chipsValue('set-start-chips'),
    smallBlind: chipsValue('set-sb'),
    bigBlind: chipsValue('set-bb'),
    actionTime: parseInt(document.getElementById('set-action-time').value, 10),
    nextHandDelay: parseInt(document.getElementById('set-next-hand').value, 10),
    rebuyAllowed: state.mode!=='tournament' && document.getElementById('set-rebuy').value === 'true',
    locked: document.getElementById('set-locked').value === 'true',
  };
  if(state.mode==='tournament')payload.blindIntervalMinutes=Number(document.getElementById('set-blind-interval').value);
  emitRoomCommand('update_settings', payload, (res) => {
    if (res.ok) {
      closeSettings();
    } else {
      document.getElementById('settings-error').textContent = res.err;
    }
  }, { onError: (msg) => { document.getElementById('settings-error').textContent = msg; } });
}

// ---------------- 状态渲染 ----------------
socket.on('state', (s) => {
  if (typeof roomClosed !== 'undefined' && roomClosed) return;
  const incomingCode = String((s && s.code) || '').trim().toUpperCase();
  // 一个 socket 若因历史重复请求残留在多个房间，只接收当前明确进入的房间状态。
  if (activeRoomCode && incomingCode && incomingCode !== activeRoomCode) return;
  if (!activeRoomCode && lobbyExpectedRoom && incomingCode && incomingCode !== lobbyExpectedRoom) return;
  // 自动开出下一手时收起上一局弹窗，避免遮挡当前行动；之后仍可主动回看。
  const autoClosedResult = !!(state && state.stage === 'handover' && s.stage !== 'handover' && resultDetailOpen);
  if (state && state.stage === 'handover' && s.stage !== 'handover') resultDetailOpen = false;
  state = s;
  mySeat = s.youSeat;
  // 恢复入房会清空旧基线，随后渲染的首帧建立新基线。
  roomRecovery.acceptState(s);
  render();
  if (autoClosedResult) {
    const returnFocus = resultReturnFocus;
    resultReturnFocus = null;
    restoreModalFocus(returnFocus, [resultDetailBtn, menuBtn]);
  }
});

// 断线感知：掉线全屏提示；socket 自动重连成功后用 token 恢复座位
let everConnected = false;
socket.on('connect', () => {
  if (!everConnected) { everConnected = true; return; } // 首次连接不算断线恢复
  if (roomClosed) return;
  // 只恢复本页已经进入的牌局；大厅里的旧 last-room 不能因网络抖动自行把页面带走。
  if (!activeRoomCode || document.getElementById('game').classList.contains('hidden')) {
    connOverlay.classList.add('hidden');
    return;
  }
  connOverlay.classList.remove('hidden');
  setConnState('连接恢复，正在回到牌局…', '');
  roomRecovery.start();
});
socket.on('disconnect', () => {
  roomConnectionReady = false;
  if (typeof pendingRoomCommands !== 'undefined') pendingRoomCommands.clear();
  resetTableToastBaseline();
  roomRecovery.cancel();
  actionDelivery.cancel();
  if (roomClosed || !activeRoomCode || document.getElementById('game').classList.contains('hidden')) {
    return;
  }
  sessionOverlay.classList.add('hidden');
  hideRaisePanel();
  resetFoldBtn();
  connOverlay.classList.remove('hidden');
  setConnState('连接断开，正在重连…', '座位会暂时保留；超过保护时间可能自动过牌或弃牌。', true);
});
socket.on('connect_error', () => {
  if (roomClosed || !activeRoomCode) return;
  roomConnectionReady = false;
  roomRecovery.cancel();
  setConnState('暂时连接不上服务器', '正在自动重试，你也可以立即重连或返回大厅。', true);
  connOverlay.classList.remove('hidden');
});

function render() {
  if (!state) return;
  try {
    syncNextHandDeadline();
    renderForfeitShowcase();
    updateSquidMarks();
    updateWinnerSeats();
    renderTableInfo();
    renderSeats();
    renderCommunity();
    renderMyArea();
    renderLogs();
    renderChats();
    renderWinnerShowControls();
    renderIdentityControls();
    renderNextHandStatus();
    renderResults();
    renderTournament();
    if (!sessionOverlay.classList.contains('hidden')) renderSession();
    renderSquid();
    const gameEl = document.getElementById('game');
    if (gameEl && gameEl.dataset) {
      const me = state.players && state.players[mySeat];
      const activeDecision = !!(me && !me.folded && !me.allIn && state.turnSeat === mySeat &&
        ['preflop', 'flop', 'turn', 'river'].includes(state.stage));
      gameEl.dataset.phase = state.stage || 'waiting';
      gameEl.dataset.decision = activeDecision ? 'mine' : 'idle';
      gameEl.dataset.host = state.isHost ? 'true' : 'false';
      gameEl.dataset.mode = state.mode || 'classic';
    }
    if (typeof syncSeatPopover === 'function') syncSeatPopover();
    // 手牌、操作区和冻结提示都会影响桌面高度；全部更新后再量下注坐标。
    renderBets();
    if (raiseOpen && typeof positionRaisePanel === 'function') positionRaisePanel();
  } catch (e) {
    // 渲染异常不应白屏：把错误显示在提示区，座位区保留上次内容
    console.error(e);
    const tip = document.getElementById('waiting-tip');
    if (tip) tip.textContent = '显示出错，请刷新页面重试';
  }
}

/** 房间配置：兼容旧服务端（settings 字段缺失时回退到顶层字段/默认值） */
function cfg() {
  if (state.settings) return state.settings;
  return {
    startChips: state.startChips || 2000,
    smallBlind: state.smallBlind || 10,
    bigBlind: state.bigBlind || 20,
  };
}

let lastTurnKey = '';
let lastResultKey = '';
let prevPot = null;
let prevCurrentBet = null;
let prevHandNumber = null;
let prevStage = null;
let prevRoomCode = '';

function resetTableToastBaseline() {
  prevRoomCode = '';
  prevHandNumber = null;
  prevStage = null;
  prevCurrentBet = null;
  prevPot = null;
}

let turnCountdownTimer = null;
let turnCountdownDeadline = 0;
const monoNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now() : Date.now());

/** 将服务端剩余时间换算为本地单调截止时间，旧状态用房间行动时长。 */
function startTurnTimer(remainingMs) {
  turnCountdownDeadline = monoNow() + (remainingMs ?? (cfg().actionTime || 45) * 1000);
  if (paintTurnTimer() && turnCountdownTimer === null) {
    turnCountdownTimer = setInterval(paintTurnTimer, 250);
  }
}
function paintTurnTimer() {
  const left = Math.max(0, Math.ceil((turnCountdownDeadline - monoNow()) / 1000));
  if (left === 0) {
    stopTurnTimer();
    return false;
  }
  const el = document.getElementById('turn-timer');
  const total = cfg().actionTime || 45;
  const pct = Math.max(0, Math.min(100, (left / total) * 100));
  el.innerHTML = `<div class="timer-ring${left <= 10 ? ' urgent' : ''}" style="--p:${pct}" role="timer" aria-label="剩余思考时间 ${left} 秒"><b>${left}</b></div>`;
  el.classList.remove('hidden');
  return true;
}
function stopTurnTimer() {
  if (turnCountdownTimer) { clearInterval(turnCountdownTimer); turnCountdownTimer = null; }
  const el = document.getElementById('turn-timer');
  if (el) { el.classList.add('hidden'); el.innerHTML = ''; }
}

function renderTableInfo() {
  const stageText = {
    waiting: '等待中', preflop: '翻牌前', flop: '翻牌圈',
    turn: '转牌圈', river: '河牌圈', showdown: '摊牌', handover: '本局结束',
  }[state.stage] || '';
  document.getElementById('hand-info').textContent =
    state.handNumber > 0 ? `第 ${state.handNumber} 局 · ${stageText}` : '';
  const c = cfg();
  const blindsEl = document.getElementById('blinds-info');
  if (blindsEl) blindsEl.textContent = `盲注 ${c.smallBlind}/${c.bigBlind}`;
  // 底池变化：数字轻量跳动提示
  const potEl = document.getElementById('pot-value');
  if (prevPot !== null && state.pot > prevPot) {
    const disp = document.getElementById('pot-display');
    disp.classList.remove('bump');
    void disp.offsetWidth; // 重置动画
    disp.classList.add('bump');
    setTimeout(() => disp.classList.remove('bump'), 400);
  }
  potEl.textContent = state.pot;
  prevPot = state.pot;
  document.getElementById('stage-label').textContent = stageText;
  // 只在同房、同一手、同一条街内提示下注或加注。
  if (prevRoomCode === state.code && prevHandNumber === state.handNumber && prevStage === state.stage &&
      prevCurrentBet !== null && state.currentBet > prevCurrentBet &&
      ['preflop', 'flop', 'turn', 'river'].includes(state.stage)) {
    const raiser = state.players.find((p) => p.roundBet === state.currentBet);
    const action = prevCurrentBet === 0 ? '下注' : '加注到';
    showToast(raiser ? `${raiser.name} ${action} ${state.currentBet}` : `当前下注 ${state.currentBet}`);
  }
  prevCurrentBet = state.currentBet;
  prevHandNumber = state.handNumber;
  prevStage = state.stage;
  prevRoomCode = state.code;
  // 房管设置入口：仅房主且在等待阶段可见（旧服务端无 isHost，自动隐藏）
  const settingsBtn = document.getElementById('btn-settings');
  if (settingsBtn) {
    settingsBtn.classList.toggle(
      'hidden', !(state.stage === 'waiting' && state.isHost && (!state.tournament || state.tournament.status==='waiting')));
  }
  const inviteBtn = document.getElementById('btn-invite');
  if (inviteBtn) inviteBtn.classList.toggle('hidden', state.stage !== 'waiting');
}

let toastTimer = null;
function showToast(msg) {
  let t = document.getElementById('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    document.getElementById('play-stage').appendChild(t);
  }
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 1800);
}

const avatarPng = (seat) => avatarPngFor(state, seat);

/** 座位围绕椭圆分布，自己固定在底部（Hero Dock），其余席位在桌沿顺时针排布：
 *  1=左下 2=左上 3=顶部 4=右上 5=右下（6 人时与 A1 效果图一致）。
 *  手机（≤900）侧翼席位纵向避开桌心中央区，避免卡片压牌；≤420 桌与 375
 *  统一 1:1，但窗口矮、中央区占比更大，下侧翼再压到 y82（真机 320 校准：
 *  社区带底约 66%，卡片顶需 ≥ 66%+8px 余量）。
 *  注意：本函数参数与 betPosition 的 BET_BAND 保守带耦合，改动必须
 *  连带复跑全断点 × 人数 × 席位的落点穷举（见提交 ff4ae98 说明）。
 *  注意：传入的 index 已是"相对自己的序号"，自己=0 恒在正下方。 */
function seatPosition(index, total) {
  const angleDeg = 90 + (index / total) * 360;
  const rad = (angleDeg * Math.PI) / 180;
  const view = typeof mobileView !== 'undefined' ? mobileView.size() : null;
  const w = view ? view.width : typeof window !== 'undefined' ? window.innerWidth : 1280;
  const h = view ? view.height : typeof window !== 'undefined' ? window.innerHeight : 800;
  const narrow = w <= 900;
  const veryNarrow = narrow && w <= 420;
  const landscape = w > h;
  const rx = narrow ? 44 : 47.5;
  const ry = narrow ? (landscape ? 40 : 46) : 45; // 桌面贴桌沿跨坐，竖屏沿竖椭圆长轴
  let x = Math.max(narrow ? 14 : 7.5, Math.min(narrow ? 86 : 92.5, 50 + Math.cos(rad) * rx));
  let y = Math.max(narrow ? (landscape ? 11 : 8) : 7.5,
                   Math.min(narrow ? (landscape ? 80 : 86) : 74, 50 + Math.sin(rad) * ry));
  // 手机侧翼席位：收在中央区同一侧之外（竖桌纵向余量足，嵌放即可）
  if (narrow && index !== 0 && (x <= 30 || x >= 70)) {
    if (landscape) {
      y = y < 50 ? Math.min(y, 24) : Math.max(y, 88);
    } else {
      y = y < 50 ? Math.min(y, veryNarrow ? 24 : 26) : Math.max(y, veryNarrow ? 79 : 78);
    }
  }
  return { x, y };
}

/** 席位状态徽标（互斥，按优先级取一个） */
function seatStateBadge(p) {
  if (p.allIn && ['preflop', 'flop', 'turn', 'river', 'showdown'].includes(state.stage)) return '全押';
  if (p.folded && state.stage !== 'waiting' && state.stage !== 'handover') return '已弃牌';
  if (!p.connected) return '离线';
  if (p.sittingOut) return '暂离';
  return '';
}

function seatCardHtml(p, isMe) {
  const isTurn = p.seat === state.turnSeat && !p.folded &&
    ['preflop', 'flop', 'turn', 'river'].includes(state.stage);
  const stateBadge = seatStateBadge(p);
  const dealer = p.isDealer && state.stage !== 'waiting'
    ? '<span class="dealer-badge" title="庄家">D</span>' : '';
  return `
    ${dealer}
    <img class="avatar-img" src="${avatarPng(p.seat)}" alt="${escapeHtml(p.name)} 的头像" />${squidMarkHtml(p)}
    <div class="seat-copy">
      <strong>${escapeHtml(p.name)}</strong>
      <span class="seat-chips">${p.chips}${p.frozen ? `<small class="frozen-chips"> 冻${p.frozen}</small>` : ''}</span>

    </div>
    ${stateBadge ? `<span class="state-badge" data-state="${stateBadge}">${stateBadge}</span>` : ''}
    ${isTurn ? '<span class="turn-dot" aria-label="正在行动"></span>' : ''}
  `;
}

/** 摊牌赢家座位集合：牌桌直显的席位高亮（第一层结算） */
let winnerSeats = new Set();
function updateWinnerSeats() {
  winnerSeats = new Set();
  if (state.stage === 'handover' && state.results) {
    state.results.pots.forEach((pot) => pot.winners.forEach((w) => winnerSeats.add(w.seat)));
  }
}

function renderSeats() {
  const wrap = document.getElementById('seats');
  const existingBySeat = new Map();
  wrap.querySelectorAll(':scope > .seat').forEach((el) => {
    if (el.dataset.seat !== undefined) existingBySeat.set(Number(el.dataset.seat), el);
  });
  const players = state.players;
  const activeSeats = new Set();
  players.forEach((p) => {
    if (p.seat === mySeat) return; // 自己固定渲染在 Hero Dock
    activeSeats.add(p.seat);
    const choosing = state.stage === 'waiting' && state.handNumber === 0;
    const total = choosing ? 6 : players.length;
    const mine = players.find(x => x.seat === mySeat);
    const relIdx = choosing ? (p.lobbySeat - (mine ? mine.lobbySeat : 0) + 6) % 6 : (p.seat - (mySeat >= 0 ? mySeat : 0) + total) % total;
    const pos = seatPosition(relIdx, total);

    let div = existingBySeat.get(p.seat);
    if (!div) {
      div = document.createElement('div');
      div.dataset.seat = String(p.seat);
      div.innerHTML = '<div class="hole-cards"></div><div class="seat-card is-interactive" role="button" tabindex="0" aria-haspopup="dialog"></div>';
      const cardBtn = div.querySelector('.seat-card');
      const seatNum = p.seat;
      const openInfo = (event) => {
        event.stopPropagation();
        openSeatPopover(seatNum, cardBtn);
      };
      cardBtn.addEventListener('click', openInfo);
      cardBtn.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openInfo(event);
        }
      });
      wrap.appendChild(div);
    }

    div.className = 'seat' + (p.folded ? ' folded-seat' : '') +
      (p.seat === state.turnSeat && !p.folded ? ' active-turn' : '') +
      (winnerSeats.has(p.seat) ? ' winner-seat' : '') +
      (p.connected ? '' : ' offline') +
      (pos.y > 70 ? ' lower-wing' : '') +
      (pos.y < 20 && pos.x > 30 && pos.x < 70 ? ' top-seat' : '');
    div.style.left = pos.x + '%';
    div.style.top = pos.y + '%';

    // 复用席位节点与已解码头像，仅在卡片内容实际变化时更新，避免每帧重绘闪烁。
    const cardBtn = div.querySelector('.seat-card');
    const cardHtml = seatCardHtml(p, false);
    if (cardBtn._cardHtml !== cardHtml) {
      cardBtn._cardHtml = cardHtml;
      const prevImg = cardBtn.querySelector('.avatar-img');
      const prevSrc = prevImg ? prevImg.getAttribute('src') : '';
      const nextSrc = avatarPng(p.seat);
      cardBtn.innerHTML = cardHtml;
      if (prevImg && prevSrc === nextSrc) {
        const nextImg = cardBtn.querySelector('.avatar-img');
        if (nextImg) nextImg.replaceWith(prevImg);
      }
    }
    cardBtn.setAttribute('aria-label', `${p.name}，筹码 ${p.chips}，点击查看详情`);

    // 仅用服务端公开的 holeCount 画牌背；牌面仍只在 revealed 后读取 p.hole，绝不推测底牌。
    const holeDiv = div.querySelector('.hole-cards');
    let nextHoleSig = 'none';
    if (p.shownCards && p.shownCards.length) {
      nextHoleSig = 'voluntary';
    } else if (p.hole && p.hole.length && state.revealed) {
      nextHoleSig = 'open:' + p.hole.map((c) => `${c.r}_${c.s}`).join(',');
    } else if (!state.revealed && p.inHand && !p.folded && p.holeCount > 0 &&
        ['preflop', 'flop', 'turn', 'river', 'showdown'].includes(state.stage)) {
      nextHoleSig = 'back:' + Math.min(2, Math.max(0, Number(p.holeCount) || 0));
    }
    if (holeDiv._holeSig !== nextHoleSig) {
      holeDiv._holeSig = nextHoleSig;
      holeDiv.innerHTML = '';
      holeDiv.classList.remove('is-facedown');
      holeDiv.removeAttribute('aria-label');
      if (nextHoleSig.startsWith('open:')) {
        p.hole.forEach((c) => holeDiv.appendChild(cardEl(c, false)));
      } else if (nextHoleSig.startsWith('back:')) {
        const count = Number(nextHoleSig.slice(5)) || 0;
        holeDiv.classList.add('is-facedown');
        holeDiv.setAttribute('aria-label', `${count} 张未公开底牌`);
        for (let i = 0; i < count; i++) {
          const back = document.createElement('img');
          back.className = 'card-back';
          back.src = 'assets/a1/card-back.png';
          back.alt = '';
          back.setAttribute('aria-hidden', 'true');
          holeDiv.appendChild(back);
        }
      }
    }
  });
  existingBySeat.forEach((el, seatNum) => {
    if (!activeSeats.has(seatNum)) el.remove();
  });

  // 坐回按钮（暂离对手座位上的快捷入口）
  wrap.querySelectorAll('.sit-back-btn').forEach((btn) => {
    btn.onclick = () => {
      emitRoomCommand('sit_back', null, (res) => {
        if (!res.ok) flashTip(res.err);
      });
    };
  });
}

// ---------------- 对手席位轻量浮层（替代牌桌常驻红色踢出按钮） ----------------
let seatPopoverSeat = null;
const seatPopoverEl = document.getElementById('seat-action-popover');
function closeSeatPopover() {
  seatPopoverSeat = null;
  if (!seatPopoverEl) return;
  seatPopoverEl.classList.add('hidden');
  seatPopoverEl.innerHTML = '';
  seatPopoverEl.style.left = '';
  seatPopoverEl.style.top = '';
}
function renderSeatPopoverContent(p) {
  if (!seatPopoverEl || !p) return;
  const badge = seatStateBadge(p) || (p.isDealer && state.stage !== 'waiting' ? '庄家' : '在座');
  const canKick = !!(state.isHost && p.seat !== mySeat && !p.left && (!state.tournament || state.tournament.status === 'waiting'));
  const balanceText = p.frozen ? `可用 ${PokerExplanations.number(p.chips)} · 冻结 ${PokerExplanations.number(p.frozen)}` : `筹码 ${PokerExplanations.number(p.chips)}`;
  seatPopoverEl.innerHTML = `
    <div class="seat-popover-head">
      <img class="seat-popover-avatar" src="${avatarPng(p.seat)}" alt="" />
      <div class="seat-popover-meta">
        <strong>${escapeHtml(p.name)}</strong>
        <span>${p.seat + 1}号位 · ${badge}</span>
      </div>
      <button type="button" class="seat-popover-close" aria-label="关闭玩家信息">×</button>
    </div>
    <div class="seat-popover-stats">${balanceText}${p.roundBet > 0 ? ` · 本街已投 ${PokerExplanations.number(p.roundBet)}` : ''}</div>
    ${canKick ? '<div class="seat-popover-actions"><button type="button" class="btn btn-danger btn-small seat-popover-kick">移出房间</button></div>' : ''}
  `;
  const closeBtn = seatPopoverEl.querySelector('.seat-popover-close');
  if (closeBtn) closeBtn.onclick = closeSeatPopover;
  const kickBtn = seatPopoverEl.querySelector('.seat-popover-kick');
  if (kickBtn) {
    kickBtn.onclick = () => {
      if (confirm('确定将 ' + p.name + ' 移出房间？')) {
        closeSeatPopover();
        emitRoomCommand('kick_player', { seat: p.seat }, (res) => {
          if (!res.ok) flashTip(res.err);
        }, { key: `kick_player:${p.seat}` });
      }
    };
  }
}
function positionSeatPopover(anchorEl) {
  if (!seatPopoverEl || typeof window === 'undefined') return;
  const compact = document.getElementById('app-surface')?.classList.contains('compact-game');
  if (window.innerWidth <= 900 || compact || !anchorEl) {
    seatPopoverEl.style.left = '';
    seatPopoverEl.style.top = '';
    return;
  }
  const stageEl = document.getElementById('play-stage');
  if (!stageEl) return;
  const stageRect = stageEl.getBoundingClientRect();
  const cardRect = anchorEl.getBoundingClientRect();
  const popW = seatPopoverEl.offsetWidth || 236;
  const popH = seatPopoverEl.offsetHeight || 110;
  let left = (cardRect.left + cardRect.width / 2) - stageRect.left - popW / 2;
  left = Math.max(10, Math.min(stageRect.width - popW - 10, left));
  let top = cardRect.bottom - stageRect.top + 10;
  if (top + popH > stageRect.height - 10) {
    top = Math.max(10, cardRect.top - stageRect.top - popH - 10);
  }
  seatPopoverEl.style.left = `${Math.round(left)}px`;
  seatPopoverEl.style.top = `${Math.round(top)}px`;
}
function openSeatPopover(seat, anchorEl) {
  if (!state || !seatPopoverEl) return;
  if (seatPopoverSeat === seat && !seatPopoverEl.classList.contains('hidden')) {
    closeSeatPopover();
    return;
  }
  const p = state.players.find((item) => item.seat === seat);
  if (!p) { closeSeatPopover(); return; }
  if (typeof closeMenu === 'function') closeMenu();
  if (typeof closeRoomInfo === 'function') closeRoomInfo();
  seatPopoverSeat = seat;
  renderSeatPopoverContent(p);
  seatPopoverEl.classList.remove('hidden');
  positionSeatPopover(anchorEl);
}
function syncSeatPopover() {
  if (seatPopoverSeat === null || !seatPopoverEl || seatPopoverEl.classList.contains('hidden')) return;
  const p = state?.players?.find((item) => item.seat === seatPopoverSeat && !item.left);
  if (!p) { closeSeatPopover(); return; }
  renderSeatPopoverContent(p);
  const anchorEl = document.querySelector(`#seats .seat[data-seat="${seatPopoverSeat}"] .seat-card`);
  positionSeatPopover(anchorEl);
}
if (seatPopoverEl) {
  document.addEventListener('click', (event) => {
    if (seatPopoverEl.classList.contains('hidden')) return;
    if (!seatPopoverEl.contains(event.target) && !event.target.closest('#seats .seat-card')) closeSeatPopover();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !seatPopoverEl.classList.contains('hidden')) closeSeatPopover();
  });
}

/** Hero 席位：与手牌、操作区同属一个视觉结构锚点 */
function renderHeroSeat(me) {
  const box = document.getElementById('hero-seat');
  if (!me) {
    box.innerHTML = '<div class="seat-card me-seat seat-empty">未入座</div>';
    return;
  }
  const isTurn = me.seat === state.turnSeat && !me.folded &&
    ['preflop', 'flop', 'turn', 'river'].includes(state.stage);
  const stateBadge = seatStateBadge(me);
  const canEditIdentity = state.stage === 'waiting' && state.handNumber === 0;
  box.innerHTML = `
    <div class="seat-card me-seat${isTurn ? ' is-current' : ''}${me.folded ? ' folded-seat' : ''}${winnerSeats.has(me.seat) ? ' winner-seat' : ''}${canEditIdentity ? ' can-edit-identity' : ''}"${canEditIdentity ? ' role="button" tabindex="0" title="点击更换头像或座位"' : ''}>
      ${me.isDealer && state.stage !== 'waiting' ? '<span class="dealer-badge" title="庄家">D</span>' : ''}
      <img class="avatar-img" src="${avatarPng(me.seat)}" alt="我的头像" />${squidMarkHtml(me)}
      <div class="seat-copy">
        <strong title="${escapeHtml(me.name)}">${escapeHtml(me.name)}</strong>
        ${me.frozen ? `<span class="seat-chips hero-balances"><span>可用 ${me.chips}</span><span class="hero-frozen">冻结 ${me.frozen}</span></span>` : `<span class="seat-chips">${me.chips}</span>`}
      </div>
      ${stateBadge ? `<span class="state-badge" data-state="${stateBadge}">${stateBadge}</span>` : ''}
    </div>
  `;
  if (canEditIdentity) {
    const heroCard = box.querySelector('.me-seat');
    const toggleIdentity = () => {
      const panel = document.getElementById('identity-controls');
      if (panel && !panel.classList.contains('hidden')) panel.open = !panel.open;
    };
    if (heroCard) {
      heroCard.addEventListener('click', toggleIdentity);
      heroCard.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleIdentity(); }
      });
    }
  }
}

/** 下注筹码定位（归属优先，运行时 DOM 实测，任何断点自适应）：
 *  1. 锚点 = 自家席位卡边缘，沿"席位→桌心"方向短距离伸出（归属第一线索）；
 *  2. 沿该轴优先避开中央区、席位、踢出按钮和已摆放的圆片；
 *  3. 轴上放不下则沿自家卡四边寻找空位；
 *  4. 圆片带席位色描边（--a1-seat-N，a1-foundation.css 追加 tokens）作为
 *     与位置无关的第二归属线索。
 *  几何参数的模型级回归见 test/geometry-check.js（校准基准见其头注释）。 */
function renderBets() {
  const wrap = document.getElementById('bets');
  wrap.innerHTML = '';
  if (state.stage === 'waiting') return;
  const tableEl = document.getElementById('table');
  const readRect = el => typeof mobileView !== 'undefined' ? mobileView.rect(el) : el.getBoundingClientRect();
  const tableRect = readRect(tableEl);
  const wrapRect = readRect(wrap);
  if (!tableRect.width) return;

  // 中央区允许轻擦，踢出按钮周围保留点击空间。
  const obstacles = [];
  for (const [id, penalty] of [['stage-label', 3], ['pot-display', 6], ['community', 10]]) {
    const el = document.getElementById(id);
    if (el && !el.classList.contains('hidden')) obstacles.push({ rect: readRect(el), margin: 2, penalty });
  }
  const seatRects = new Map();
  document.querySelectorAll('#seats .seat').forEach((el) => {
    const card = el.querySelector('.seat-card');
    if (card && el.dataset.seat) seatRects.set(Number(el.dataset.seat), readRect(card));
    if (typeof Element !== 'undefined' && el instanceof Element) {
      const kick = el.querySelector('.kick-btn');
      if (kick && getComputedStyle(kick).visibility === 'visible') {
        const rect = readRect(kick);
        if (rect.width && rect.height) obstacles.push({ rect, margin: -3, penalty: 36 });
      }
    }
  });
  const heroCard = document.querySelector('#hero-seat .seat-card');
  if (heroCard && mySeat >= 0) seatRects.set(mySeat, readRect(heroCard));

  const overlaps = (r, o, m) => r.right > o.left + m && r.left < o.right - m && r.bottom > o.top + m && r.top < o.bottom - m;
  const placedChips = [];

  state.players.forEach((p) => {
    if (!(p.roundBet > 0)) return;
    const selfRect = seatRects.get(p.seat);
    if (!selfRect) return;

    const chip = document.createElement('div');
    chip.className = 'bet-chip';
    chip.style.visibility = 'hidden'; // 先挂载测实际尺寸，再定位显示
    chip.style.setProperty('--chip-c', `var(--a1-seat-${((p.seat % 6) + 6) % 6 + 1})`);
    chip.innerHTML = `<i class="chip-dot" aria-hidden="true"></i><b>${p.roundBet}</b>`;
    wrap.appendChild(chip);
    if (!selfRect.width) return;

    const halfW = chip.offsetWidth / 2;
    const halfH = chip.offsetHeight / 2;
    const cx = selfRect.left + selfRect.width / 2;
    const cy = selfRect.top + selfRect.height / 2;
    let vx = tableRect.left + tableRect.width / 2 - cx;
    let vy = tableRect.top + tableRect.height / 2 - cy;
    const vlen = Math.hypot(vx, vy) || 1;
    vx /= vlen; vy /= vlen;

    const chipRect = (px, py) => ({ left: px - halfW, right: px + halfW, top: py - halfH, bottom: py + halfH });
    // 其他席位和已放好的圆片保留 3px 间距，自家卡允许贴沿 4px。
    const blocked = (px, py) => {
      const r = chipRect(px, py);
      if (r.left < tableRect.left + 3 || r.right > tableRect.right - 3 ||
          r.top < tableRect.top + 3 || r.bottom > tableRect.bottom - 3) return true;
      for (const { rect, margin } of obstacles) if (overlaps(r, rect, margin)) return true;
      for (const o of placedChips) if (overlaps(r, o, -3)) return true;
      for (const [seat, o] of seatRects) {
        if (seat === p.seat) continue;
        if (overlaps(r, o, -3)) return true; // 不压其他席位卡（避免归属混淆）
      }
      return overlaps(r, selfRect, 4);
    };
    const place = (px, py) => {
      // 搜索点是视口中的中心；样式是 #bets 内的左上角（不含牌桌边框）。
      chip.style.left = (px - wrapRect.left - halfW) + 'px';
      chip.style.top = (py - wrapRect.top - halfH) + 'px';
      chip.style.visibility = '';
      placedChips.push(chipRect(px, py));
    };

    // 自己的席位在牌桌外的 Hero Dock。不能从 Hero 卡中心做有限距离搜索，
    // 否则在手机竖屏的大间距布局中搜索不到桌内点，最终会回退到手牌附近。
    // 固定优先放在桌面下沿内侧，既表达“来自自己”，也与底牌保持明显间隔。
    const heroX = tableRect.left + tableRect.width / 2;
    const heroY = tableRect.top + tableRect.height * 0.82;
    const isHero = p.seat === mySeat;
    // 轴上无解时贴自家卡四沿，Hero 优先桌面下沿。
    const offY = selfRect.height / 2 + halfH + 4;
    const offX = selfRect.width / 2 + halfW + 4;
    const candidates = isHero
      ? [0.82, 0.78, 0.86, 0.74].map(ratio => [heroX, tableRect.top + tableRect.height * ratio])
      : [
        [cx, cy + Math.sign(vy || 1) * offY],
        [cx, cy - Math.sign(vy || 1) * offY],
        [cx + offX, cy],
        [cx - offX, cy],
      ];
    if (!isHero) {
      // 从席位边缘沿桌心方向寻找最近的可行点。
      const dMin = Math.abs(vx) * (selfRect.width / 2) + Math.abs(vy) * (selfRect.height / 2) + 2;
      const dMax = Math.min(tableRect.width, tableRect.height) * 0.26;
      for (let d = dMin; d <= dMax; d += 3) {
        const px = cx + vx * d;
        const py = cy + vy * d;
        if (!blocked(px, py)) { place(px, py); return; }
      }
    }
    for (const [px, py] of candidates) {
      if (!blocked(px, py)) { place(px, py); return; }
    }
    // 沿同一边缘小幅平移，给长标签和相邻圆片腾出空间。
    const shifted = candidates.flatMap(([x, y], index) => {
      const alongX = isHero || index < 2;
      const span = alongX ? selfRect.width : selfRect.height;
      return [-0.25, 0.25, -0.5, 0.5].map(ratio => alongX ? [x + span * ratio, y] : [x, y + span * ratio]);
    });
    for (const [px, py] of shifted) {
      if (!blocked(px, py)) { place(px, py); return; }
    }
    // 极度拥挤时，按压盖代价在候选点里选，优先保住按钮和已经放好的圆片。
    let best = null;
    let bestScore = Infinity;
    for (const [px, py] of [...candidates, ...shifted]) {
      const r = chipRect(px, py);
      if (r.left < tableRect.left || r.right > tableRect.right ||
          r.top < tableRect.top || r.bottom > tableRect.bottom) continue;
      let s = 0;
      for (const { rect, penalty } of obstacles) if (overlaps(r, rect, 0)) s += penalty;
      for (const o of placedChips) if (overlaps(r, o, -3)) s += 30;
      for (const [seat, o] of seatRects) {
        if (seat !== p.seat && overlaps(r, o, 0)) s += 8;
      }
      if (s < bestScore) { bestScore = s; best = [px, py]; }
    }
    place(...(best || (isHero ? [heroX, heroY] : [cx, cy])));
  });
}

// 视口变化后按新布局重新定位（同步支持 ResizeObserver 即时重排，避免跨断点缩放残留旧坐标）
let betResizeTimer = null;
function scheduleTableLayoutSync() {
  if (!state) return;
  renderSeats();
  renderBets();
  if (raiseOpen && typeof positionRaisePanel === 'function') positionRaisePanel();
  if (typeof syncSeatPopover === 'function') syncSeatPopover();
}
window.addEventListener('resize', () => {
  clearTimeout(betResizeTimer);
  betResizeTimer = setTimeout(scheduleTableLayoutSync, 60);
});
if (typeof ResizeObserver === 'function') {
  const tableObsEl = document.getElementById('table');
  if (tableObsEl) {
    let layoutRaf = 0;
    new ResizeObserver(() => {
      if (!state || layoutRaf) return;
      layoutRaf = requestAnimationFrame(() => {
        layoutRaf = 0;
        scheduleTableLayoutSync();
      });
    }).observe(tableObsEl);
  }
}

const renderCommunityCards = createCommunityRenderer({ onDeal: () => sfx.deal() });
function renderCommunity() { renderCommunityCards(state); }

// ---------------- Hero 区 & 操作 ----------------
function renderMyArea() {
  const me = state.players[mySeat];
  const myCards = document.getElementById('my-cards');
  const bar = document.getElementById('action-bar');
  const hint = document.getElementById('action-hint');
  const tip = document.getElementById('waiting-tip');

  renderHeroSeat(me);

  if (me && me.hole && me.hole.length && state.stage !== 'waiting') {
    myCards.classList.remove('hidden');
    const nextHoleKey = `${state.code || ''}|${state.handNumber || 0}|${me.hole.map((c) => `${c.r}_${c.s}`).join(',')}`;
    if (myCards._holeKey !== nextHoleKey) {
      const animateDeal = myCards._holeKey !== undefined && myCards._holeKey !== '';
      myCards._holeKey = nextHoleKey;
      myCards.innerHTML = '';
      me.hole.forEach((c) => myCards.appendChild(cardEl(c, animateDeal)));
    }
  } else {
    myCards._holeKey = '';
    myCards.classList.add('hidden');
  }

  const startBtn = document.getElementById('btn-start');
  const rebuyBtn = document.getElementById('btn-rebuy');
  const sitOutBtn = document.getElementById('btn-sit-out');
  const sitBackBtn = document.getElementById('btn-sit-back');
  const showStart = state.stage === 'waiting' && state.isHost
    && !state.gameOver && state.players.filter(p=>!p.left&&p.connected&&!p.sittingOut).length >= (state.mode==='squid'?3:2);
  startBtn.classList.toggle('hidden', !showStart);
  const showRebuy = !state.gameOver && ['waiting', 'handover'].includes(state.stage)
    && me && cfg().rebuyAllowed !== false && (me.chips === 0 || (state.squid?.enabled && !state.squid.current && state.squid.waitingReason && me.chips <= (state.players.filter(p=>p.connected&&!p.sittingOut&&!p.left).length-1)*state.squid.payment));
  rebuyBtn.classList.toggle('hidden', !showRebuy);
  rebuyBtn.textContent = `重新买入（补充 ${cfg().startChips} 筹码）`;
  // 暂离/坐回按钮：对局中或局间都可以暂离；暂离状态显示坐回按钮
  const showSitOut = !state.tournament && me && !me.sittingOut && ['waiting', 'handover', 'preflop', 'flop', 'turn', 'river'].includes(state.stage) && !state.gameOver;
  const showSitBack = me && me.sittingOut;
  sitOutBtn.classList.toggle('hidden', !showSitOut);
  sitBackBtn.classList.toggle('hidden', !showSitBack);
  // 表情栏：开局后显示，等待阶段隐藏；手机端为弹层（#emoji-toggle 是入口）
  const ebar = document.getElementById('emoji-bar');
  const etoggle = document.getElementById('emoji-toggle');
  const emojiVisible = state.stage !== 'waiting' && mySeat >= 0;
  if (ebar) ebar.classList.toggle('hidden', !emojiVisible);
  if (etoggle) etoggle.classList.toggle('hidden', !emojiVisible);
  if (state.stage === 'waiting') {
    // 回到等待阶段时收起表情弹层，避免残留
    if (ebar) ebar.classList.remove('open');
    if (etoggle) etoggle.setAttribute('aria-expanded', 'false');
    tip.textContent = waitingTipText();
  }

  const inHandActive = me && !me.folded && !me.allIn &&
    ['preflop', 'flop', 'turn', 'river'].includes(state.stage);
  if (inHandActive && state.turnSeat === mySeat) {
    const currentContext = raiseContextKey(me);
    if (raiseOpen && raiseContext !== currentContext) hideRaisePanel();
    bar.classList.remove('hidden');
    hint.classList.remove('hidden');
    tip.textContent = '';
    if (foldContext && foldContext !== currentContext) resetFoldBtn();
    updateActionBar(me);
    // 轮到自己：提示音 + 振动 + 思考倒计时（每次行动只触发一次）
    const turnKey = state.turnSeq
      ? `${state.code}_${state.handNumber}_${state.turnSeq}`
      : `${state.code}_${state.handNumber}_${state.stage}_${state.turnSeat}`;
    const remainingMs = Number.isFinite(state.turnDeadline) && state.turnDeadline > 0 &&
      Number.isFinite(state.serverNow) && state.serverNow > 0
      ? Math.max(0, state.turnDeadline - state.serverNow) : undefined;
    if (lastTurnKey !== turnKey) {
      lastTurnKey = turnKey;
      sfx.turn();
      if (navigator.vibrate) navigator.vibrate(120);
      startTurnTimer(remainingMs);
    } else if (remainingMs !== undefined) {
      startTurnTimer(remainingMs);
    }
  } else {
    resetFoldBtn();
    bar.classList.add('hidden');
    hint.classList.add('hidden');
    hideRaisePanel();
    stopTurnTimer();
    lastTurnKey = '';
    const tournamentMember=state.tournament?.members.find(m=>m.name===me?.name);
    if(tournamentMember?.status==='eliminated')tip.textContent='你已淘汰，可查看比赛进度和名次。';
    else if (inHandActive) tip.textContent = '等待其他玩家行动…';
    else if (me && (me.folded || me.allIn) && state.stage !== 'handover') {
      tip.textContent = me.folded ? '你已弃牌，观战中' : '你已全押，等待摊牌';
    } else if (state.stage !== 'waiting') tip.textContent = '';
  }
}

function waitingTipText() {
  if (state.gameOver) return '游戏已结束';
  const count = state.players.length;
  if(state.mode==='squid'){const ready=state.players.filter(p=>p.connected&&!p.sittingOut&&!p.left).length;return ready<3?`当前有效${ready}人，等待至少3人开局`:state.isHost?`${ready}名玩家已就绪，可开始鱿鱼德州`:`${ready}名玩家已就绪，等待房主开始鱿鱼德州`;}
  if (count < 2) return `把房号 ${state.code} 发给朋友，凑齐 2 人即可开局`;
  return state.isHost ? `${count} 名玩家已就绪，可以开始游戏`
    : `${count} 名玩家已就绪，等待房主开始`;
}

function updateActionBar(me) {
  const toCall = state.currentBet - me.roundBet;
  const amounts = PokerExplanations.actionAmounts(state, me);
  const raiseAllowed = me.raiseAllowed !== false; // 兼容旧服务端：字段缺失时仍按可加注处理
  // "轮到你 · 跟注 335"式提示：金额数据全部来自服务端状态
  const hint = document.getElementById('action-hint');
  hint.innerHTML = toCall <= 0 ? '轮到你 · <b>可以过牌，无需投入</b>'
    : `轮到你 · <b>再投 ${PokerExplanations.number(amounts.call)} 跟注</b> · 余 ${PokerExplanations.number(amounts.afterCall)}`;
  const callBtn = document.getElementById('btn-check-call');
  callBtn.textContent = toCall <= 0 ? '过牌'
    : toCall >= me.chips ? `跟注全押 (${me.chips})` : `跟注 ${toCall}`;
  callBtn.onclick = () => toCall > 0 && toCall >= me.chips
    ? openAllInConfirmation('call') : sendAction(toCall <= 0 ? 'check' : 'call');

  const allInBtn = document.getElementById('btn-allin');
  allInBtn.textContent = `全押 ${PokerExplanations.number(me.chips)}`;
  allInBtn.onclick = () => openAllInConfirmation('allin');

  // 加注面板范围：最小加注到 ~ 全部筹码。
  // 筹码不足以最小加注时（rawMin > max）合法动作只剩全押：把下限钳到全部筹码，
  // 避免 slider 出现 min>max 的非法区间、确认金额超过"最大"标签。
  const maxRaiseTo = me.roundBet + me.chips;
  allInBtn.disabled = !raiseAllowed && maxRaiseTo > state.currentBet;
  const rawMinRaiseTo = Math.max(state.currentBet + state.minRaise,
    Math.min(state.currentBet + 1, maxRaiseTo));
  const minRaiseTo = Math.min(rawMinRaiseTo, maxRaiseTo);
  const allInOnly = rawMinRaiseTo > maxRaiseTo || maxRaiseTo <= state.currentBet;
  const slider = document.getElementById('raise-slider');
  slider.min = minRaiseTo;
  slider.max = maxRaiseTo;
  slider.step = 1; // 允许精确到整数筹码；全押上限不一定是大盲的整数倍。
  // 面板打开期间不重置用户已调的金额（state 广播如对手表情/结算不丢失输入）
  if (!raiseOpen) {
    slider.value = minRaiseTo;
  }
  slider.disabled = maxRaiseTo <= minRaiseTo;
  const input = document.getElementById('raise-input');
  if (!raiseOpen) {
    input.value = minRaiseTo;
  }
  input.min = minRaiseTo;
  input.max = maxRaiseTo;
  document.getElementById('raise-min-label').textContent = !raiseAllowed
    ? '不足额全押未重新开放加注权'
    : allInOnly ? '筹码不足以最小加注，仅全押'
      : `最小 ${minRaiseTo.toLocaleString('zh-CN')}`;
  document.getElementById('raise-max-label').textContent = `最大 ${maxRaiseTo.toLocaleString('zh-CN')}`;
  const isBet = state.currentBet === 0 || state.currentBet <= me.roundBet;
  document.getElementById('raise-label').textContent = isBet ? '下注到' : '加注到';

  /** 滑条/步进/快捷共用：同步数字输入与确认按钮金额 */
  const syncRaiseViews = () => {
    input.value = slider.value;
    renderRaiseExplanation();
  };
  slider.oninput = syncRaiseViews;
  input.oninput = () => {
    const v = Number(input.value);
    if (!Number.isSafeInteger(v) || input.value === '') return renderRaiseExplanation();
    const clamped = Math.max(+slider.min, Math.min(+slider.max, v));
    slider.value = clamped;
    renderRaiseExplanation();
  };
  // P2-5：失焦时把显示值回写为钳制后的合法值（输入中不打断，确认金额始终一致）
  input.onblur = () => {
    const v = Number(input.value);
    if (!Number.isSafeInteger(v) || input.value === '') return renderRaiseExplanation();
    const clamped = Math.max(+slider.min, Math.min(+slider.max, v));
    input.value = clamped;
    slider.value = clamped;
    renderRaiseExplanation();
  };
  document.getElementById('raise-dec').onclick = () => {
    slider.value = Number(slider.value) - cfg().bigBlind;
    syncRaiseViews();
  };
  document.getElementById('raise-inc').onclick = () => {
    slider.value = Number(slider.value) + cfg().bigBlind;
    syncRaiseViews();
  };

  // 快捷下注：基于服务端权威的 pot / currentBet 计算"跟注后的底池"比例，
  // 低于最小合法加注自动抬到最小值，超出最大金额自动封顶（全押）
  const PRESET_FRAC = { third: 1 / 3, half: 1 / 2, twothird: 2 / 3, pot: 1 };
  const PRESET_BLINDS = { third: 2, half: 2.5, twothird: 3 };
  const opening = state.stage === 'preflop' && state.currentBet === state.bigBlind;
  document.querySelectorAll('.preset').forEach((btn) => {
    const preset = btn.dataset.preset;
    btn.hidden = opening && preset === 'pot';
    let openingTarget, openingValue, adjustment = '';
    if (opening && PRESET_BLINDS[preset]) {
      const multiple = PRESET_BLINDS[preset];
      openingTarget = Math.ceil(state.bigBlind * multiple);
      openingValue = Math.max(minRaiseTo, Math.min(maxRaiseTo, openingTarget));
      adjustment = openingValue > openingTarget ? '已提高到最小加注' : openingValue < openingTarget ? '已按筹码上限调整为全押' : '';
      btn.textContent = `${multiple}倍 ${PokerExplanations.number(openingValue)}${adjustment ? openingValue > openingTarget ? '最低' : '全押' : ''}`;
      btn.title = adjustment || `加注到 ${PokerExplanations.number(openingValue)}`;
      btn.setAttribute('aria-label', `${multiple}倍大盲，加注到 ${PokerExplanations.number(openingValue)}${adjustment ? `，${adjustment}` : ''}`);
    } else {
      const labels = { third: '1/3池', half: '1/2池', twothird: '2/3池', pot: '满池', allin: '全押' };
      btn.textContent = labels[preset];
      btn.title = '';
      btn.setAttribute('aria-label', labels[preset]);
    }
    let targetValue = maxRaiseTo;
    if (preset === 'allin') {
      targetValue = maxRaiseTo;
    } else if (opening && PRESET_BLINDS[preset]) {
      targetValue = openingValue;
    } else if (PRESET_FRAC[preset]) {
      const potAfterCall = state.pot + toCall;
      const target = state.currentBet + Math.ceil(potAfterCall * PRESET_FRAC[preset]);
      targetValue = Math.max(minRaiseTo, Math.min(maxRaiseTo, target));
    }
    btn.dataset.presetValue = String(targetValue);
    btn.onclick = () => {
      if (preset !== 'allin' && !(opening && PRESET_BLINDS[preset]) && !PRESET_FRAC[preset]) return;
      slider.value = targetValue; input.value = targetValue;
      renderRaiseExplanation();
      if (adjustment) document.getElementById('raise-explanation').textContent += ` ${adjustment}。`;
    };
  });

  const raiseBtn = document.getElementById('btn-toggle-raise');
  raiseBtn.textContent = isBet ? '下注' : '加注';
  raiseBtn.disabled = maxRaiseTo <= state.currentBet || !raiseAllowed;
  raiseBtn.onclick = onRaiseToggleClick;
  document.getElementById('btn-raise-confirm').onclick = confirmRaise;
  document.getElementById('btn-raise-cancel').onclick = cancelRaisePanel;
  input.disabled = !!allInIntent;
  if (allInIntent) slider.value = input.value = maxRaiseTo;
  document.getElementById('raise-panel').classList.toggle('allin-confirm', !!allInIntent);
  renderRaiseExplanation();
}

function renderRaiseExplanation() {
  const me = state?.players[mySeat];
  if (!me) return;
  const input = document.getElementById('raise-input');
  const confirm = document.getElementById('btn-raise-confirm');
  const invalid = !allInIntent && (input.value === '' || !Number.isSafeInteger(Number(input.value)));
  confirm.disabled = invalid;
  input.setAttribute('aria-invalid', String(invalid));
  if (invalid) {
    if (typeof document.querySelectorAll === 'function') {
      document.querySelectorAll('.preset').forEach((btn) => {
        if (btn && btn.classList) btn.classList.remove('is-selected');
      });
    }
    document.getElementById('raise-explanation').textContent = '请填写整数筹码，再确认下注。';
    return;
  }
  const amounts = PokerExplanations.actionAmounts(state, me, allInIntent
    ? me.roundBet + me.chips : document.getElementById('raise-slider').value);
  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('.preset').forEach((btn) => {
      if (!btn || !btn.classList || !btn.dataset) return;
      btn.classList.toggle('is-selected', !allInIntent && btn.dataset.presetValue === String(amounts.total));
    });
  }
  const isAllIn = amounts.extra === me.chips;
  if (confirm.firstChild?.nodeType === Node.TEXT_NODE) {
    confirm.firstChild.textContent = isAllIn ? '确认全押 ' : state.currentBet === 0 ? '确认下注到 ' : '确认加注到 ';
  }
  document.getElementById('raise-confirm-value').textContent = PokerExplanations.number(isAllIn ? amounts.extra : amounts.total);
  document.getElementById('raise-label').textContent = allInIntent ? '全押后，本轮合计下注' : state.currentBet === 0 ? '本轮下注到' : '本轮加注到';
  document.getElementById('raise-explanation').textContent =
    `本轮已投 ${PokerExplanations.number(me.roundBet)}；再投入 ${PokerExplanations.number(amounts.extra)}，可用余 ${PokerExplanations.number(amounts.remaining)}。` +
    (amounts.frozen ? `另有冻结 ${PokerExplanations.number(amounts.frozen)}，不参与本次下注。` : '');
}

function openAllInConfirmation(type) {
  const me = state?.players[mySeat], context = raiseContextKey(me);
  if (!context || !roomConnectionReady || !socket.connected || me.chips <= 0) return;
  const max = me.roundBet + me.chips;
  if (type === 'allin' && me.raiseAllowed === false && max > state.currentBet) return;
  if (type === 'call' && state.currentBet - me.roundBet < me.chips) return;
  resetFoldBtn();
  allInIntent = { type, context };
  raiseOpen = true;
  raiseContext = context;
  updateActionBar(me);
  document.getElementById('raise-panel').classList.remove('hidden');
  document.getElementById('action-bar').classList.add('raising');
  const heroDock = document.getElementById('hero-dock');
  if (heroDock && heroDock.classList) heroDock.classList.add('is-raising');
  if (typeof positionRaisePanel === 'function') positionRaisePanel();
  document.getElementById('btn-raise-confirm').focus();
}

/** 加注按钮：点击展开 Raise Controller 面板，面板内取消或确认。
 *  .raising 同时挂到 action-bar 上，.is-raising 挂到 hero-dock 以便隐藏同级提示语；
 *  桌面端锚定在操作栏上方右侧（避开底牌与右侧日志栏），手机端底部抽屉弹出。 */
function onRaiseToggleClick() {
  const me = state && state.players ? state.players[mySeat] : null;
  const currentContext = raiseContextKey(me);
  const raiseBtn = document.getElementById('btn-toggle-raise');
  // 防止旧 DOM 点击、轮次切换或失效状态把抽屉带开；开启必须对应当前可行动轮次。
  if (!currentContext || raiseBtn.disabled || document.getElementById('action-bar').classList.contains('hidden')) {
    hideRaisePanel();
    return;
  }
  raiseOpen = true;
  raiseContext = currentContext;
  allInIntent = null;
  updateActionBar(me);
  document.getElementById('raise-panel').classList.remove('hidden');
  document.getElementById('action-bar').classList.add('raising');
  const heroDock = document.getElementById('hero-dock');
  if (heroDock && heroDock.classList) heroDock.classList.add('is-raising');
  document.getElementById('btn-toggle-raise').classList.add('is-active');
  if (typeof positionRaisePanel === 'function') positionRaisePanel();
}
function hideRaisePanel() {
  const wasAllIn = !!allInIntent;
  raiseOpen = false;
  raiseContext = '';
  allInIntent = null;
  document.getElementById('raise-panel').classList.remove('allin-confirm');
  document.getElementById('raise-input').disabled = false;
  if (wasAllIn) {
    const slider = document.getElementById('raise-slider');
    slider.value = slider.min;
    document.getElementById('raise-input').value = slider.value;
  }
  document.getElementById('raise-panel').classList.add('hidden');
  document.getElementById('action-bar').classList.remove('raising');
  const heroDock = document.getElementById('hero-dock');
  if (heroDock && heroDock.classList) heroDock.classList.remove('is-raising');
  document.getElementById('raise-panel').style.bottom = ''; // 清键盘兜底偏移
  const toggle = document.getElementById('btn-toggle-raise');
  if (toggle) toggle.classList.remove('is-active');
}
function positionRaisePanel() {
  if (typeof window === 'undefined') return;
  const panel = document.getElementById('raise-panel');
  const bar = document.getElementById('action-bar');
  const stage = document.getElementById('play-stage');
  if (!panel || !bar || !stage || panel.classList.contains('hidden')) return;
  if (typeof bar.getBoundingClientRect !== 'function') return;
  const compact = document.getElementById('app-surface')?.classList.contains('compact-game');
  if (window.innerWidth <= 900 || compact) {
    panel.style.removeProperty('--raise-anchor-left');
    panel.style.removeProperty('--raise-anchor-bottom');
    panel.style.removeProperty('--raise-arrow-x');
    return;
  }
  const barRect = bar.getBoundingClientRect();
  const stageRect = stage.getBoundingClientRect();
  if (!barRect.width || !stageRect.width) return;
  const triggerId = allInIntent ? (allInIntent.type === 'call' ? 'btn-check-call' : 'btn-allin') : 'btn-toggle-raise';
  const trigger = document.getElementById(triggerId);
  const triggerRect = trigger && typeof trigger.getBoundingClientRect === 'function' ? trigger.getBoundingClientRect() : barRect;
  const panelW = panel.offsetWidth || 312;
  const cardsEl = document.getElementById('my-cards');
  const cardsVisible = cardsEl && !cardsEl.classList.contains('hidden');
  const cardsRect = cardsVisible && typeof cardsEl.getBoundingClientRect === 'function' ? cardsEl.getBoundingClientRect() : null;

  const minInStage = stageRect.left - barRect.left + 8;
  const maxInStage = stageRect.right - barRect.left - panelW - 6;
  let left = (triggerRect.left + triggerRect.width / 2) - barRect.left - panelW / 2;
  let bottomOffset = 12;
  if (cardsRect && cardsRect.width > 0) {
    const preferredGap = (cardsRect.right - barRect.left + 28) <= maxInStage ? 28 : 12;
    const rightOfCards = cardsRect.right - barRect.left + preferredGap;
    if (rightOfCards <= maxInStage) {
      left = Math.max(left, rightOfCards);
    } else {
      // 极窄桌面窗口（901–960px）：若底牌右侧放不下，优先贴右侧边避免压盖中路公共牌
      const stageAvailableRight = stageRect.right - cardsRect.right - 12;
      if (stageAvailableRight >= 280) {
        left = maxInStage;
      } else {
        bottomOffset = Math.max(12, Math.round(barRect.top - cardsRect.top + 10));
      }
    }
  }
  left = Math.max(minInStage, Math.min(maxInStage, left));
  const triggerCenterInPanel = (triggerRect.left + triggerRect.width / 2) - (barRect.left + left);
  const arrowX = Math.max(24, Math.min(panelW - 24, triggerCenterInPanel));
  panel.style.setProperty('--raise-anchor-left', `${Math.round(left)}px`);
  panel.style.setProperty('--raise-anchor-bottom', `calc(100% + ${bottomOffset}px)`);
  panel.style.setProperty('--raise-arrow-x', `${Math.round(arrowX)}px`);
}
function cancelRaisePanel() {
  const trigger = allInIntent ? allInIntent.type === 'call' ? 'btn-check-call' : 'btn-allin' : 'btn-toggle-raise';
  hideRaisePanel();
  document.getElementById(trigger).focus();
}
function raiseContextKey(me) {
  if (!state || !me || me.folded || me.allIn || state.turnSeat !== mySeat ||
      !['preflop', 'flop', 'turn', 'river'].includes(state.stage)) return '';
  return [state.code, state.handNumber, state.stage, state.turnSeat,
    state.currentBet, me.roundBet, me.chips].join('|');
}
// 手机抽屉遮罩：点击等同取消
document.getElementById('raise-scrim').addEventListener('click', cancelRaisePanel);
document.getElementById('raise-panel').addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  cancelRaisePanel();
});
// 键盘弹起兜底（仅手机）：软键盘把抽屉盖住时，用 visualViewport 实测
// 键盘高度把抽屉抬到键盘上方；键盘收起自动归位。主路径（快捷/滑条/步进）不依赖键盘。
let wasCompactView = false;
const mobileView = createMobileView({
  root: document.getElementById('app-surface'), game: document.getElementById('game'),
  onNotice: showToast,
  onChange: view => {
    if (view.compact && !wasCompactView) setLogCollapsed(true);
    wasCompactView = view.compact;
    document.getElementById('btn-page-landscape').textContent = view.manual ? '恢复自动布局' : '横向牌桌';
    document.getElementById('btn-fullscreen').textContent = view.fullscreen ? '退出全屏' : '全屏游戏';
    if (state) requestAnimationFrame(() => { renderSeats(); renderBets(); });
  },
});
mobileView.refresh();
document.getElementById('btn-page-landscape').onclick = () => { closeMenu(); mobileView.toggleLandscape(); };
document.getElementById('btn-fullscreen').onclick = () => { closeMenu(); mobileView.toggleFullscreen(); };

document.getElementById('raise-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') confirmRaise();
});
/** 弃牌防误触：第一次点击进入确认态，2.5 秒内再点一次才真正弃牌。
 *  （此前用长按方案：普通单击不足 600ms 被当作取消，按钮看起来"没用"） */
const foldBtn = document.getElementById('btn-fold');
let foldArmed = false;
let foldContext = '';
let foldDisarmTimer = null;
foldBtn.addEventListener('click', () => {
  if (foldBtn.disabled) return;
  const context = raiseContextKey(state?.players[mySeat]);
  if (!context || !roomConnectionReady || !socket.connected) return;
  if (foldArmed && foldContext !== context) resetFoldBtn();
  if (!foldArmed) {
    foldArmed = true;
    foldContext = context;
    foldBtn.classList.add('holding');
    foldBtn.textContent = '再点一次确认弃牌';
    clearTimeout(foldDisarmTimer);
    foldDisarmTimer = setTimeout(resetFoldBtn, 2500);
    return;
  }
  resetFoldBtn();
  sendAction('fold');
});
function resetFoldBtn() {
  foldArmed = false;
  foldContext = '';
  clearTimeout(foldDisarmTimer);
  foldDisarmTimer = null;
  foldBtn.classList.remove('holding');
  foldBtn.textContent = '弃牌';
}

function confirmRaise() {
  const context = raiseContextKey(state?.players[mySeat]);
  if (!raiseOpen || !context || context !== raiseContext || !roomConnectionReady || !socket.connected) {
    hideRaisePanel();
    return;
  }
  if (allInIntent) {
    const type = allInIntent.type;
    if (allInIntent.context === context) sendAction(type);
    hideRaisePanel();
    return;
  }
  const slider = document.getElementById('raise-slider');
  let v = Number(document.getElementById('raise-input').value);
  if (!Number.isSafeInteger(v) || v <= 0) return;
  // 发送前钳制到合法范围，避免超限才被服务端打回
  v = Math.max(+slider.min, Math.min(+slider.max, v));
  sendAction('raise', v);
  hideRaisePanel();
}

function sendAction(type, amount) {
  actionDelivery.send({ type, amount });
}
let flashTipTimer = null;
function flashTip(msg) {
  const tip = document.getElementById('waiting-tip');
  if (!tip) return;
  tip.textContent = msg;
  clearTimeout(flashTipTimer);
  flashTipTimer = setTimeout(() => {
    flashTipTimer = null;
    if (state) renderMyArea();
  }, 1500);
}

// ---------------- 日志 ----------------
function renderLogs() {
  renderLogsList(state);
}

function renderChats() {
  const chats = (state && Array.isArray(state.chatMessages)) ? state.chatMessages : [];
  const ul = document.getElementById('chat-list');
  const latestId = chats.length ? chats[chats.length - 1].id : 0;
  const nextKey = `${state?.code || ''}|${mySeat}|${chats.length}|${latestId}`;
  if (ul._chatsKey !== nextKey) {
    const mineLatest = chats.length > 0 && chats[chats.length - 1].seat === mySeat;
    const nearBottom = !ul._chatsKey || mineLatest || (ul.scrollHeight - ul.scrollTop - ul.clientHeight < 36);
    ul._chatsKey = nextKey;
    ul.innerHTML = chats.length ? chats.map((message) => `
    <li class="${message.seat === mySeat ? 'mine' : ''}">
      <span>${escapeHtml(message.name)}</span>
      <p>${escapeHtml(message.text)}</p>
    </li>`).join('') : '<li class="chat-empty">还没有消息，先打个招呼吧</li>';
    if (nearBottom) ul.scrollTop = ul.scrollHeight;
  }

  syncChatUnread(latestId);
  chatDelivery.setReadyRoom(state?.code, mySeat >= 0 && !!state?.players[mySeat]?.connected && socket.connected);
}

const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const chatSendBtn = document.getElementById('btn-chat-send');
const chatError = document.getElementById('chat-error');
let chatDraftVersion = 0;
chatInput.addEventListener('input', () => { chatDraftVersion++; });
const chatDelivery = createChatDelivery({
  socket,
  getRoom:() => activeRoomCode,
  getDraft:() => ({value:chatInput.value,version:chatDraftVersion}),
  clearDraft:() => {chatInput.value='';chatDraftVersion++;},
  onChange:renderChatDelivery,
});
function renderChatDelivery(delivery) {
  chatSendBtn.disabled = delivery.pending || !delivery.ready;
  chatSendBtn.textContent = delivery.pending ? '发送中…' : '发送';
  chatError.textContent = delivery.status;
  chatError.dataset.kind = delivery.kind;
  const details = document.getElementById('chat-delivery-records');
  details.classList.toggle('hidden', !delivery.records.length);
  details.querySelector('summary').textContent = `发送记录 · ${delivery.records.length}条待处理`;
  const list = details.querySelector('ul');
  list.replaceChildren();
  delivery.records.forEach(record => {
    const li=document.createElement('li'),text=document.createElement('p'),note=document.createElement('small');
    text.textContent=record.raw; note.textContent=record.message;
    li.append(text,note);
    if (record.kind !== 'pending') {
      const retry=document.createElement('button');
      retry.type='button';retry.textContent=record.kind==='unconfirmed'?'核对记录后重发':'手动重发';
      retry.disabled=delivery.pending || !delivery.ready;
      retry.onclick=()=>chatDelivery.send(record.id);
      li.appendChild(retry);
    }
    list.appendChild(li);
  });
}
chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  chatDelivery.send();
});

// ---------------- 结算（两层，§17） ----------------
// 第一层：牌桌直显——winner 横幅 + 席位高亮 + 摊牌亮牌（renderSeats 的 revealed 逻辑）；
// 第二层：查看本局详情——主池边池/每人结果/最佳五张/战绩（result-overlay，手动打开）。
// 大 Modal 不再自动弹出作为唯一结算方式。
let resultDetailOpen = false;
const resultOverlay = document.getElementById('result-overlay');
const winnerBanner = document.getElementById('winner-banner');
const resultDetailBtn = document.getElementById('btn-result-detail');
const resultCloseTopBtn = document.getElementById('btn-result-close-top');
let resultReturnFocus = null;
resultDetailBtn.addEventListener('click', (event) => {
  resultReturnFocus = event.currentTarget;
  resultDetailOpen = true;
  renderResults();
  if (!resultOverlay.classList.contains('hidden')) resultCloseTopBtn.focus();
  else restoreModalFocus(resultReturnFocus, [menuBtn]);
});
function closeResultDetail() {
  if (!resultDetailOpen) return;
  resultDetailOpen = false;
  renderResults();
  const returnFocus = resultReturnFocus;
  resultReturnFocus = null;
  restoreModalFocus(returnFocus, [resultDetailBtn, menuBtn]);
}
resultCloseTopBtn.addEventListener('click', closeResultDetail);
document.getElementById('btn-result-close').addEventListener('click', closeResultDetail);
resultOverlay.addEventListener('click', (event) => { if (event.target === resultOverlay) closeResultDetail(); });

let nextHandMonoDeadline = 0;
function syncNextHandDeadline() {
  if (!state || !state.nextHandDeadline) {
    nextHandMonoDeadline = 0;
    return;
  }
  const remaining = Number.isFinite(state.serverNow) && state.serverNow > 0
    ? Math.max(0, state.nextHandDeadline - state.serverNow)
    : Math.max(0, state.nextHandDeadline - Date.now());
  nextHandMonoDeadline = monoNow() + remaining;
}
function nextHandRemainingSeconds() {
  if (!state || !state.nextHandDeadline) return 0;
  if (nextHandMonoDeadline > 0) {
    return Math.max(0, Math.ceil((nextHandMonoDeadline - monoNow()) / 1000));
  }
  return Math.max(0, Math.ceil((state.nextHandDeadline - Date.now()) / 1000));
}
function stopNextHandCountdown() {
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  nextHandMonoDeadline = 0;
}
function updateNextHandCountdownText() {
  const nextTip = document.getElementById('next-tip');
  if (!state || !nextTip) return;
  if (state.gameOver) {
    nextTip.textContent = state.tournament ? '锦标赛已结束，可查看比赛名次。' : '游戏结束！刷新页面可开新房间。';
    return;
  }
  if (state.nextHandPaused) {
    nextTip.textContent = '下一局已暂停，等待房主恢复';
    return;
  }
  countdown = nextHandRemainingSeconds();
  if (countdown <= 0) {
    nextTip.textContent = state.nextHandDeadline ? '正在开始下一局…' : '等待可参与玩家或重买后继续';
  } else {
    nextTip.textContent = `${countdown} 秒后自动开始下一局…`;
  }
}

function renderResults() {
  const isCurrentResult = state.stage === 'handover' && !!state.results;
  const r = isCurrentResult ? state.results : state.lastResult;
  const tableEl = document.getElementById('table');
  if (tableEl) tableEl.classList.toggle('showdown-handover', !!(isCurrentResult && !r.forfeit));
  if (!r) {
    stopNextHandCountdown();
    const wasOpen = resultDetailOpen;
    resultDetailOpen = false;
    resultOverlay.classList.add('hidden');
    resultDetailBtn.classList.add('hidden');
    winnerBanner.classList.add('hidden');
    if (wasOpen) {
      const returnFocus = resultReturnFocus;
      resultReturnFocus = null;
      restoreModalFocus(returnFocus, [resultDetailBtn, menuBtn]);
    }
    return;
  }
  document.getElementById('result-title').textContent =
    `${isCurrentResult ? '' : `第 ${r.handNumber} 局 · `}${r.noWinner?'本手无赢家':r.forfeit ? '其余玩家全部弃牌' : '摊牌结算'}`;

  // 第一层：牌桌直显横幅（主池赢家 + 赢取金额 + 牌型）
  const mainPot = r.pots[0];
  const winnerNames = mainPot.winners.map((w) => escapeHtml(w.name)).join('、');
  const winnerHand = mainPot.winners[0]?.handName
    ? escapeHtml(mainPot.winners[0].handName) : '对手全部弃牌';
  const mainPotWinnerAmount = Number.isFinite(mainPot.winners[0]?.amountWon)
    ? mainPot.winners[0].amountWon : mainPot.amount;
  const potName = r.pots.length > 1 ? '主池' : '底池';
  const mainPotAmountLabel = mainPot.winners.length > 1 ? `${potName}合计分得` : `分得${potName}`;
  if (isCurrentResult) {
    winnerBanner.innerHTML = r.noWinner?'本手无赢家，投入已退回':`<b>${winnerNames}</b><span class="winner-amount">${mainPotAmountLabel} <em>+${mainPot.winners.length > 1 ? mainPot.amount : mainPotWinnerAmount}</em></span>` +
      `<span class="winner-hand">${winnerHand}${r.pots.length > 1 ? ` · 另有 ${r.pots.length - 1} 个边池分别结算` : ''}</span>`;
    winnerBanner.classList.remove('hidden');
  } else {
    winnerBanner.classList.add('hidden');
  }
  resultDetailBtn.textContent = isCurrentResult ? '查看本局详情' : `回看第 ${r.handNumber} 局`;
  resultDetailBtn.classList.remove('hidden');
  resultOverlay.classList.toggle('hidden', !resultDetailOpen); // 第二层仅在主动查看时显示
  document.getElementById('result-overview').textContent =
    `本局底池合计 ${PokerExplanations.number(r.pots.reduce((sum, pot) => sum + pot.amount, 0))} 筹码。` +
    (r.noWinner ? '本手无人有资格获胜，各人投入已退回。' : r.forfeit ? '其他玩家全部弃牌，无需亮牌即可获胜。' : r.pots.length > 1
      ? '主池、边池各自比较有资格玩家的牌力，赢家可以不同。' : '摊牌按最佳五张比较，同牌力时平分。') +
    '底池分得含本人投入，实际输赢看净盈亏。';

  const changesDiv = document.getElementById('hand-changes');
  const changes = Array.isArray(r.changes)
    ? [...r.changes].sort((a, b) => b.delta - a.delta)
    : [];
  if (changes.length) {
    changesDiv.innerHTML = `
      <div class="hand-change-title">本局净盈亏</div>
      <div class="hand-change-list">
        ${changes.map((entry) => {
          const delta = Number(entry.delta) || 0;
          const tone = delta > 0 ? 'gain' : (delta < 0 ? 'loss' : 'flat');
          const label = PokerExplanations.signed(delta);
          const breakdown = PokerExplanations.resultBreakdown(r, entry);
          const mine = entry.name === state.players[mySeat]?.name;
          const hasPayment = r.squidEvents?.some(event => event.type === 'payment');
          return `<div class="hand-change ${tone}${hasPayment ? ' has-payment' : ''}">
            <div class="hand-change-info"><span>${escapeHtml(entry.name)}${mine ? '（你）' : ''}</span>
              <small>${breakdown.returned === null ? '底池分配未记录' : `底池分得 ${PokerExplanations.number(breakdown.returned)}`}${hasPayment ? `<br>德州 ${PokerExplanations.signed(breakdown.pokerNet)} · 鱿鱼 ${PokerExplanations.signed(breakdown.squidNet)}` : ''}</small></div>
            <div class="hand-change-net"><small>${delta > 0 ? '净赢' : delta < 0 ? '净输' : '持平'}</small><b>${label}</b></div>
          </div>`;
        }).join('')}
      </div>`;
    changesDiv.classList.remove('hidden');
  } else {
    changesDiv.innerHTML = '';
    changesDiv.classList.add('hidden');
  }

  const potsDiv = document.getElementById('result-pots');
  potsDiv.innerHTML = '';
  r.pots.forEach((pot, i) => {
    const row = document.createElement('div');
    row.className = 'result-pot-row';
    const label = r.pots.length > 1 ? (i === 0 ? '主池' : `边池 ${i}`) : '底池';
    const winnerAmountLabel = (winner) => {
      if (Number.isFinite(winner.amountWon)) return `分得 ${PokerExplanations.number(winner.amountWon)} 筹码`;
      if (pot.winners.length === 1) return `分得底池 ${PokerExplanations.number(pot.amount)} 筹码`;
      return `与 ${pot.winners.length - 1} 位赢家共享底池（个人分配未记录）`;
    };
    row.innerHTML = `
      <div class="pot-label">${label} · ${PokerExplanations.number(pot.amount)} 筹码${pot.winners.length > 1 ? ' · 平分' : ''}</div>
      ${r.noWinner ? `<p class="pot-explanation">无人获胜；${(r.refunds||[]).map(e=>`${escapeHtml(e.name)} 退回 ${PokerExplanations.number(e.amount)}`).join('、')}。</p>` : ''}
      ${i > 0 ? '<p class="pot-explanation">较多投入形成的独立底池，只在有资格参与本池的玩家间结算。</p>' : ''}
      ${pot.winners.length > 1 ? '<p class="pot-explanation">下方为各人实分金额；零头筹码从庄家左侧赢家起分配。</p>' : ''}
      ${pot.winners.map((w) => `
        <div class="winners">
          <img class="winner-avatar" src="${avatarPng(w.seat)}" alt="" />
          <div class="winner-info">
            <div class="winner-name"><b>${escapeHtml(w.name)}</b> ${winnerAmountLabel(w)}</div>
            ${w.handName ? `<div class="hand-name">牌型: ${escapeHtml(w.handName)}</div>` : '<div class="hand-name">对手全部弃牌</div>'}
            ${winnerCardsHtml(w, r.community || state.community)}
          </div>
        </div>`).join('')}
    `;
    potsDiv.appendChild(row);
  });

  renderShowdownReview(r);
  renderActionTimeline(r);

  renderSession();

  // 我赢钱了：播放胜利音效只在结算变化时触发一次；
  // 局间倒计时使用服务端 serverNow + 本地单调时钟，离开 handover 或 gameOver 立即清理定时器。
  const nextTip = document.getElementById('next-tip');
  const nextBtn = document.getElementById('btn-next-hand');
  const resultKey = `${r.handNumber}_${r.pots.map((p) => p.winners.map((w) => w.seat).join(',')).join('|')}`;
  if (isCurrentResult && lastResultKey !== resultKey) {
    lastResultKey = resultKey;
    const meWon = r.pots.some((p) => p.winners.some((w) => w.seat === mySeat));
    if (meWon) sfx.win();
  }

  nextTip.classList.toggle('hidden', !isCurrentResult);
  if (!isCurrentResult) {
    stopNextHandCountdown();
    nextBtn.classList.add('hidden');
  } else if (state.gameOver) {
    stopNextHandCountdown();
    updateNextHandCountdownText();
    nextBtn.classList.add('hidden');
  } else if (state.nextHandPaused) {
    stopNextHandCountdown();
    updateNextHandCountdownText();
    nextBtn.classList.add('hidden');
  } else {
    if (!countdownTimer) {
      countdownTimer = setInterval(updateNextHandCountdownText, 1000);
    }
    updateNextHandCountdownText();
    nextBtn.classList.toggle('hidden', !state.isHost);
  }
}

let tournamentClockTimer=null, tournamentNextMonoDeadline=0, tournamentFinishShown='';
function updateTournamentClock(){
  const t=state?.tournament,el=document.getElementById('tournament-clock'),compact=document.getElementById('tournament-clock-compact');
  if(!t)return;
  const show=(full,short=full)=>{el.textContent=full;compact.textContent=short;};
  if(t.status==='waiting'){show(`锦标赛 · ${t.intervalMinutes}分钟升盲 · 禁止补买`);return;}
  if(t.status==='finished'){const winner=t.members.find(m=>m.status==='champion');show(winner?`锦标赛结束 · 冠军 ${winner.name}`:'锦标赛结束 · 无冠军');return;}
  const current=`第${t.level}级 ${t.smallBlind}/${t.bigBlind}`;
  const seconds=t.nextAt?Math.max(0,Math.ceil((tournamentNextMonoDeadline-monoNow())/1000)):0;
  const remaining=`${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;
  if(t.pendingLevel>t.level){show(`${current} · 下手第${t.pendingLevel}级 ${t.pendingBlinds.smallBlind}/${t.pendingBlinds.bigBlind}${t.nextAt?` · 再过${remaining}升盲`:''}`,`${current}\n下手${t.pendingLevel}级 ${t.pendingBlinds.smallBlind}/${t.pendingBlinds.bigBlind}${t.nextAt?` · ${remaining}再升`:''}`);return;}
  if(!t.nextAt){show(`${current} · 盲注已封顶`);return;}
  show(`${current} · 下档 ${t.upcoming.smallBlind}/${t.upcoming.bigBlind} · ${remaining} 后升盲，下手生效`,`${current} · 下档 ${t.upcoming.smallBlind}/${t.upcoming.bigBlind}\n${remaining} 后升盲 · 下手生效`);
}
function openTournament(){
  tournamentOverlay.classList.remove('hidden');
  document.getElementById('btn-tournament-close').focus();
}
function closeTournament(){
  if(tournamentOverlay.classList.contains('hidden'))return;
  tournamentOverlay.classList.add('hidden');
  restoreModalFocus(document.getElementById('btn-tournament-open'),[menuBtn]);
}
document.getElementById('btn-tournament-open').addEventListener('click',openTournament);
document.getElementById('btn-tournament-close').addEventListener('click',closeTournament);
tournamentOverlay.addEventListener('click',event=>{if(event.target===tournamentOverlay)closeTournament();});
function renderTournament(){
  const t=state.tournament,bar=document.getElementById('tournament-bar');
  bar.classList.toggle('hidden',!t);
  if(!t){clearInterval(tournamentClockTimer);tournamentClockTimer=null;tournamentNextMonoDeadline=0;tournamentOverlay.classList.add('hidden');return;}
  tournamentNextMonoDeadline=t.nextAt?monoNow()+Math.max(0,t.nextAt-(Number.isFinite(t.serverNow)?t.serverNow:Date.now())):0;
  updateTournamentClock();
  if(t.status==='running'&&!tournamentClockTimer)tournamentClockTimer=setInterval(updateTournamentClock,1000);
  if(t.status!=='running'){clearInterval(tournamentClockTimer);tournamentClockTimer=null;}
  const winner=t.members.find(m=>m.status==='champion');
  document.getElementById('tournament-result-note').textContent=t.status==='finished'?(winner?`比赛结束，冠军：${winner.name}`:'比赛结束，所有参赛者退赛，无冠军。'):'比赛中；开赛后禁止补买和新入座。暂停下一手不暂停升盲时钟。';
  const members=[...t.members].sort((a,b)=>(a.rank??0)-(b.rank??0));
  document.getElementById('tournament-rankings').innerHTML=members.length?members.map(m=>{
    const rank=m.rank?`第${m.rank}名`:'比赛中';
    const status=m.status==='champion'?'冠军':m.status==='eliminated'?'已淘汰':m.status==='withdrawn'?`退赛 · 剩余 ${PokerExplanations.number(m.withdrawnChips)} 筹码退出赛事`:'';
    return `<div class="tournament-rank"><b>${escapeHtml(m.name)}</b><span>${rank}${status?` · ${status}`:''}</span></div>`;
  }).join(''):'尚未开赛。';
  const finishKey=`${state.code}:${state.handNumber}`;
  if(t.status==='finished'&&tournamentFinishShown!==finishKey){tournamentFinishShown=finishKey;openTournament();}
}

function openSession() {
  closeMenu();
  renderSession();
  sessionOverlay.classList.remove('hidden');
  document.getElementById('btn-session-close').focus();
}
function closeSession() {
  if (sessionOverlay.classList.contains('hidden')) return;
  sessionOverlay.classList.add('hidden');
  restoreModalFocus(menuBtn);
}
document.getElementById('btn-session').addEventListener('click', openSession);
document.getElementById('btn-session-close').addEventListener('click', closeSession);
sessionOverlay.addEventListener('click', event => { if (event.target === sessionOverlay) closeSession(); });

/** 使用服务端战绩；已归档离场记录的资产为买入加盈亏，与 CSV 一致。 */
function renderSession() {
  const box = document.getElementById('session-box');
  const list = state.session || [];
  const settled = ['waiting', 'handover'].includes(state.stage);
  const names = new Map(), seen = new Map();
  list.forEach(e => names.set(e.name, (names.get(e.name) || 0) + 1));
  const totals = e => e.estate ?? (e.left ? e.buyIn + e.pl : e.chips);
  document.getElementById('session-status').textContent = settled
    ? '已结算战绩，可在局间下载。'
    : '本手尚未结算，总资产含本手已投入，盈亏待结算更新；请在局间下载战绩。';
  document.getElementById('session-list').innerHTML = list.length ? list.map(e => {
    const index = (seen.get(e.name) || 0) + 1;
    seen.set(e.name, index);
    const suffix = names.get(e.name) > 1 ? ` · 同名记录 ${index}` : '';
    const status = e.left ? (e.estate != null && !settled ? '已离场，本手待结算' : '已离场') : '在场';
    const frozen = e.frozen ? `<small class="session-frozen">含冻结 ${PokerExplanations.number(e.frozen)}</small>` : '';
    const plCls = e.pl > 0 ? 'pl-pos' : e.pl < 0 ? 'pl-neg' : '';
    return `<section class="session-entry"><div class="session-player"><b>${escapeHtml(e.name)}</b><span>${status}${suffix}</span></div>
      <dl><div><dt>买入</dt><dd>${PokerExplanations.number(e.buyIn)}</dd></div>
      <div><dt>总资产</dt><dd>${PokerExplanations.number(totals(e))}${frozen}</dd></div>
      <div><dt>净盈亏</dt><dd class="${plCls}">${PokerExplanations.signed(e.pl)}</dd></div>
      <div><dt>手数</dt><dd>${PokerExplanations.number(e.hands)}</dd></div>
      <div><dt>胜场</dt><dd>${PokerExplanations.number(e.wins)}</dd></div></dl></section>`;
  }).join('') : '<p class="session-note">暂无战绩。</p>';
  box.classList.toggle('hidden', !list.length);
  box.querySelector('tbody').innerHTML = list.map((e) => {
    const chips = `${PokerExplanations.number(totals(e))}${e.frozen ? `（冻${PokerExplanations.number(e.frozen)}）` : ''}`;
    const plCls = e.pl > 0 ? 'pl-pos' : e.pl < 0 ? 'pl-neg' : '';
    const plText = (e.pl > 0 ? '+' : '') + e.pl;
    return `<tr>
      <td>${escapeHtml(e.name)}${e.left ? '（离场）' : ''}</td>
      <td>${e.buyIn}</td>
      <td>${chips}</td>
      <td class="${plCls}">${plText}</td>
      <td>${e.hands}</td>
      <td>${e.wins}</td>
    </tr>`;
  }).join('');
}

function renderShowdownReview(r) {
  const box = document.getElementById('result-showdown');
  const players = Array.isArray(r.showdown) ? r.showdown : [];
  if (!players.length) {
    box.innerHTML = '';
    box.classList.add('hidden');
    return;
  }
  box.innerHTML = `<h3>摊牌结果</h3>${players.map((p) => `
    <div class="showdown-row">
      <div class="showdown-player"><b>${escapeHtml(p.name)}</b><span>${escapeHtml(p.handName)}</span></div>
      <div class="showdown-best" aria-label="最佳五张">${miniCardsHtml(p.bestCards)}</div>
    </div>`).join('')}`;
  box.classList.remove('hidden');
}

function renderActionTimeline(r) {
  const box = document.getElementById('result-timeline');
  const actions = Array.isArray(r.actions) ? r.actions : [];
  if (!actions.length) {
    box.innerHTML = '';
    box.classList.add('hidden');
    return;
  }
  const streetNames = { preflop: '翻牌前', flop: '翻牌', turn: '转牌', river: '河牌' };
  box.innerHTML = `<h3>本局过程</h3><div class="timeline-list">${actions.map((entry) => {
    if (entry.type === 'street') {
      const cards = miniCardsHtml(entry.cards || []);
      return `<div class="timeline-street"><b>${streetNames[entry.street] || escapeHtml(entry.street)}</b>${cards ? `<span class="timeline-cards">${cards}</span>` : ''}</div>`;
    }
    return `<div class="timeline-action"><span>${escapeHtml(entry.name)}</span><b>${escapeHtml(entry.label)}</b></div>`;
  }).join('')}</div>`;
  box.classList.remove('hidden');
}
let countdown = 8;
let countdownTimer = null;
document.getElementById('btn-next-hand').onclick = () => {
  emitRoomCommand('next_hand', null, (res) => {
    if (!res.ok) flashTip(res.err);
  });
};

// ---------------- 表情快捷互动（详见 emoji-ui.js） ----------------
initEmojiUI({ socket, getState: () => state, getMySeat: () => mySeat, tone });

function renderNextHandStatus() {
  const paused = !!state.nextHandPaused;
  const btn = document.getElementById('btn-pause-next');
  btn.classList.toggle('hidden', !state.isHost || state.tournament?.status==='finished');
  btn.textContent = paused ? '恢复下一局' : '暂停下一局';
  btn.setAttribute('aria-pressed', String(paused));
  const roomInfoBtn = document.getElementById('btn-room-info');
  if (roomInfoBtn && roomInfoBtn.classList) roomInfoBtn.classList.toggle('is-paused', paused);
  document.getElementById('next-hand-status').textContent = state.tournament?.status==='finished'?'锦标赛已结束':isForfeitIntermission() ? forfeitStatus() : (paused ? `下一局已暂停，当前手照常进行${state.tournament?'；升盲时钟继续':''}` : '');
  const settled = ['waiting', 'handover'].includes(state.stage);
  document.getElementById('btn-export-session').disabled = !settled;
  document.getElementById('btn-session-export').disabled = !settled;
  document.getElementById('export-session-tip').textContent = settled
    ? '导出已结算战绩，包含已离场记录；离场筹码按离场时记录。'
    : '本手尚未结算，请在局间下载战绩。';
}
document.getElementById('btn-pause-next').onclick = () => {
  emitRoomCommand('set_next_hand_paused', { paused: !state.nextHandPaused }, (res) => {
    if (!res.ok) flashTip(res.err || '操作失败');
  });
};
function exportSession() {
  emitRoomCommand('export_session', null, (res) => {
    if (!res.ok) return alert(res.err || '导出失败');
    const url = URL.createObjectURL(new Blob([res.csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url; link.download = res.filename; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, { onError: (msg) => alert(msg) });
}
document.getElementById('btn-export-session').onclick = exportSession;
document.getElementById('btn-session-export').onclick = exportSession;

function isForfeitIntermission() { return state && state.stage === 'handover' && state.results && state.results.forfeit; }
function forfeitStatus() {
  if(state.tournament?.status==='finished')return '锦标赛已结束';
  if (state.nextHandPaused) return '下一局已暂停';
  if (state.nextHandDeadline) return `下一局 ${nextHandRemainingSeconds()} 秒`;
  return '等待玩家就绪';
}
// 动画去重只用内存；身份与弃牌展示逻辑详见 identity-ui.js
const {
  renderIdentityControls, renderWinnerShowControls, renderForfeitShowcase,
} = createIdentityUI({
  getState: () => state,
  getMySeat: () => mySeat,
  isForfeitIntermission,
  emitRoomCommand,
  flashTip,
  AVATAR_PNGS,
  AVATAR_NAMES,
  avatarPng,
  escapeHtml,
  cardEl,
});
setInterval(()=>{if(isForfeitIntermission()) document.getElementById('next-hand-status').textContent=forfeitStatus();},1000);

// 鱿鱼展示与房主控制（详见 squid-ui.js）
const { updateSquidMarks, squidMarkHtml, renderSquid } = createSquidUI({
  getState: () => state,
  getCfg: cfg,
  emitRoomCommand,
  flashTip,
  escapeHtml,
  PokerExplanations,
});
