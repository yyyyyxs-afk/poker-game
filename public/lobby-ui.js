// 大厅入口：创建房间、邀请码解析与加入前预览、表单校验和凭证存取
function extractRoomCode(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const urlMatch = text.match(/[?&]room=([A-Za-z0-9]{6})(?:[^A-Za-z0-9]|$)/i);
  if (urlMatch) return urlMatch[1].toUpperCase();
  const compact = text.replace(/\s+/g, '');
  if (/^[A-Za-z0-9]{6}$/.test(compact)) return compact.toUpperCase();
  const tokenMatch = text.match(/(?:^|[^A-Za-z0-9])([A-Za-z0-9]{6})(?:[^A-Za-z0-9]|$)/);
  return tokenMatch ? tokenMatch[1].toUpperCase() : '';
}

function initLobbyUI({
  socket,
  createLobbyRequests,
  onEnterRoom,
  onPendingRoomChange = () => {},
  doc = document,
  loc = location,
  storage = localStorage,
}) {
  // 记住昵称：进页自动预填；URL 带 ?room=XXXXXX 时自动填邀请码（邀请链接直达）
  const savedName = storage.getItem('poker-nickname');
  if (savedName) doc.getElementById('nickname').value = savedName;
  const roomParam = new URLSearchParams(loc.search).get('room');
  if (roomParam && /^[A-Za-z0-9]{6}$/.test(roomParam)) {
    doc.getElementById('room-code').value = roomParam.toUpperCase();
    doc.getElementById('nickname').focus();
  }

  function storedToken() {
    try { return JSON.parse(storage.getItem('poker-auth') || '{}'); }
    catch { return {}; }
  }
  function saveAuth(code, name, token) {
    const auth = storedToken();
    auth[`${code}_${name}`] = token;
    storage.setItem('poker-auth', JSON.stringify(auth));
  }

  const createRoomBtn = doc.getElementById('btn-create');
  const joinRoomBtn = doc.getElementById('btn-join');
  let lobbySubmission = '';
  const lobbyCard = doc.querySelector('.lobby-card');
  const fieldErrorIds = {
    nickname: 'nickname-error',
    'room-code': 'room-code-error',
    'create-chips': 'create-chips-error',
    'create-sb': 'create-stakes-error',
    'create-bb': 'create-stakes-error',
    'create-payment': 'create-payment-error',
  };

  function clearFieldError(id) {
    const el = doc.getElementById(id);
    el.removeAttribute('aria-invalid');
    doc.getElementById(fieldErrorIds[id]).textContent = '';
  }
  function clearLobbyErrors() {
    Object.keys(fieldErrorIds).forEach(clearFieldError);
    for (const id of ['lobby-error', 'create-form-error', 'join-form-error']) {
      doc.getElementById(id).textContent = '';
    }
  }
  function fieldError(id, message) {
    const el = doc.getElementById(id);
    el.setAttribute('aria-invalid', 'true');
    doc.getElementById(fieldErrorIds[id]).textContent = message;
    el.focus();
    el.scrollIntoView({ block: 'center' });
    return false;
  }
  function selectedCreateMode() {
    return doc.querySelector('[name="create-mode"]:checked').value;
  }
  function validateCreateFields() {
    const sc = Number(doc.getElementById('create-chips').value);
    const sb = Number(doc.getElementById('create-sb').value);
    const bb = Number(doc.getElementById('create-bb').value);
    if (!Number.isSafeInteger(sc) || sc < 100 || sc > 1000000) return fieldError('create-chips', '起始筹码请填100–1,000,000的整数。');
    if (!Number.isSafeInteger(sb) || sb < 1) return fieldError('create-sb', '小盲注请填正整数。');
    if (!Number.isSafeInteger(bb) || bb < sb) return fieldError('create-bb', '大盲注须为整数，且不低于小盲注。');
    if (bb > Math.floor(sc / 20)) return fieldError('create-bb', '起始筹码至少为大盲的20倍，请调整盲注或筹码。');
    const payment = Number(doc.getElementById('create-payment').value);
    if (selectedCreateMode() === 'squid' && (!Number.isSafeInteger(payment) || payment < 1 || payment > 1000000)) {
      return fieldError('create-payment', '每人支付额请填1–1,000,000的整数筹码。');
    }
    return true;
  }

  function renderLobbyRequestState(s) {
    lobbySubmission = s.pendingKind;
    onPendingRoomChange(s.pendingCode || s.unknown?.code || '');
    const mutationBusy = !!s.pendingKind && s.pendingKind !== 'preview';
    for (const el of doc.querySelectorAll('#create-options input,#create-options select,#create-mode button,#create-squid-settings button,#nickname,#room-code')) {
      el.disabled = mutationBusy;
    }
    const createConfirm = doc.getElementById('btn-create-confirm');
    const joinConfirm = doc.getElementById('btn-join-confirm');
    createConfirm.disabled = !!s.pendingKind || !!s.unknown;
    joinConfirm.disabled = !!s.pendingKind || !!s.unknown || s.replacement;
    joinRoomBtn.disabled = !!s.pendingKind || !!s.unknown || s.replacement;
    joinRoomBtn.textContent = s.pendingKind === 'preview' ? '查询中…' : s.unknown || s.replacement ? '待核对' : '加入';
    createConfirm.textContent = s.pendingKind === 'create' ? '正在创建…' : s.unknown ? '结果待核对' : s.replacement ? '创建新房间' : '创建房间';
    joinConfirm.textContent = s.pendingKind === 'join' ? '正在加入…' : s.unknown ? '结果待核对' : '确认加入';
    for (const [button, kind] of [[createConfirm, 'create'], [joinConfirm, 'join'], [joinRoomBtn, 'preview']]) {
      if (s.pendingKind === kind) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
    }
    const connectionText = {
      connecting: '正在连接牌局服务；可先填写资料。',
      failed: '连接未成功，正在重试；资料已保留。',
      offline: '连接已断开，正在重连；资料已保留。',
      ready: '已连接牌局服务。',
      recovered: '连接已恢复；请主动提交，不会自动执行之前操作。',
    };
    const connectionLabel = doc.getElementById('lobby-connection');
    if (connectionLabel.textContent !== connectionText[s.connection]) {
      connectionLabel.textContent = connectionText[s.connection];
    }
    doc.getElementById('lobby-request-message').textContent = s.message;
    const details = doc.getElementById('lobby-unknown');
    details.classList.toggle('hidden', !s.unknown);
    doc.getElementById('btn-lobby-unknown-open').classList.toggle('hidden', !s.unknown);
    if (s.unknown) {
      doc.getElementById('lobby-unknown-original').textContent =
        `原操作：${s.unknown.kind === 'create' ? '创建房间' : '加入房间'} · ${s.unknown.name}${s.unknown.code ? ' · ' + s.unknown.code : ''}`;
    } else {
      details.open = false;
      doc.getElementById('lobby-abandon-confirm').checked = false;
    }
    doc.getElementById('btn-lobby-abandon').disabled = !doc.getElementById('lobby-abandon-confirm').checked;
  }

  const lobbyRequests = createLobbyRequests({ socket, onChange: renderLobbyRequestState });

  function moveLobbyFeedback(view) {
    doc.getElementById(view === 'create' ? 'create-feedback-slot' : view === 'join' ? 'join-feedback-slot' : 'lobby-feedback-slot')
      .appendChild(doc.getElementById('lobby-feedback'));
    doc.getElementById(view === 'create' ? 'create-unknown-slot' : view === 'join' ? 'join-unknown-slot' : 'lobby-unknown-slot')
      .appendChild(doc.getElementById('lobby-unknown'));
  }

  doc.getElementById('btn-lobby-unknown-open').onclick = () => {
    const details = doc.getElementById('lobby-unknown');
    details.open = true;
    details.querySelector('summary').focus();
    details.scrollIntoView({ block: 'nearest' });
  };
  doc.getElementById('lobby-abandon-confirm').onchange = () => lobbyRequests.refresh();
  doc.getElementById('btn-lobby-abandon').onclick = () => {
    if (lobbyRequests.abandonForNewRoom(doc.getElementById('lobby-abandon-confirm').checked)) showCreateOptions(true);
  };
  lobbyRequests.refresh();

  function sendLobbyRequest(kind, payload, callbacks) {
    const sent = lobbyRequests.send(kind, payload, callbacks);
    const feedback = doc.getElementById('lobby-feedback');
    feedback.focus({ preventScroll: true });
    feedback.scrollIntoView({ block: 'nearest' });
    return sent;
  }

  function getName() {
    const n = doc.getElementById('nickname').value.trim();
    if (!n) { fieldError('nickname', '请先填写昵称。'); return null; }
    const normalized = n.normalize('NFKC');
    const count = typeof Intl.Segmenter === 'function'
      ? [...new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(normalized)].length
      : Array.from(normalized).length;
    if (count > 8 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(normalized) || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(normalized)) {
      fieldError('nickname', '昵称须为1–8个可见字符，不能含控制或零宽字符。');
      return null;
    }
    return n;
  }

  function showLobbyError(msg) {
    if (!msg) { clearLobbyErrors(); return; }
    if (/昵称/.test(msg)) { fieldError('nickname', msg); return; }
    if (lobbyCard.classList.contains('creating')) {
      const field = /支付/.test(msg) ? 'create-payment' : /盲注/.test(msg) ? 'create-bb' : /起始筹码/.test(msg) ? 'create-chips' : null;
      if (field) { fieldError(field, msg); return; }
    } else if (!lobbyCard.classList.contains('joining')) {
      fieldError('room-code', msg);
      return;
    }
    const el = doc.getElementById(lobbyCard.classList.contains('creating') ? 'create-form-error' : 'join-form-error');
    el.textContent = msg;
    el.focus();
  }

  doc.getElementById('create-options').onsubmit = (event) => {
    event.preventDefault();
    if (lobbySubmission) return;
    clearLobbyErrors();
    const name = getName();
    if (!name) return;
    if (!validateCreateFields()) return;
    const mode = selectedCreateMode();
    const settings = {
      startChips: Number(doc.getElementById('create-chips').value),
      smallBlind: Number(doc.getElementById('create-sb').value),
      bigBlind: Number(doc.getElementById('create-bb').value),
      actionTime: Number(doc.getElementById('create-action').value),
      nextHandDelay: Number(doc.getElementById('create-delay').value),
      rebuyAllowed: mode !== 'tournament' && doc.getElementById('create-rebuy').value === 'true',
    };
    sendLobbyRequest('create', {
      name, mode, settings,
      ...(mode === 'squid' ? { squidPayment: Number(doc.getElementById('create-payment').value) } : {}),
      ...(mode === 'tournament' ? { blindIntervalMinutes: Number(doc.getElementById('create-blind-interval').value) } : {}),
    }, {
      success: (res) => {
        saveAuth(res.code, name, res.token);
        onEnterRoom(res.code);
      },
      rejected: (res) => showLobbyError(res.err || '创建被拒绝，请检查资料。'),
    });
  };

  function submitJoin() {
    const name = getName();
    const code = doc.getElementById('room-code').value.trim().toUpperCase();
    if (!name) return;
    if (!/^[A-Z0-9]{6}$/.test(code)) return showLobbyError('请输入 6 位邀请码');
    sendLobbyRequest('join', { code, name, token: storedToken()[`${code}_${name}`] }, {
      success: (res) => {
        saveAuth(res.code, name, res.token);
        onEnterRoom(res.code);
      },
      rejected: (res) => showLobbyError(res.err || '加入被拒绝，请检查资料。'),
    });
  }

  let previewCode = '';
  joinRoomBtn.onclick = () => {
    const name = getName();
    const code = doc.getElementById('room-code').value.trim().toUpperCase();
    if (!name) return;
    if (!/^[A-Z0-9]{6}$/.test(code)) return showLobbyError('请输入6位邀请码');
    if (storedToken()[`${code}_${name}`]) return submitJoin();
    doc.getElementById('join-preview').classList.add('hidden');
    sendLobbyRequest('preview', { code }, {
      success: (res) => {
        if (doc.getElementById('room-code').value.trim().toUpperCase() !== code) return;
        previewCode = code;
        const info = res.info;
        const c = info.settings;
        const isSquid = info.mode === 'squid';
        const isTournament = info.mode === 'tournament';
        const isShort = info.mode === 'short';
        doc.getElementById('preview-room-code').textContent = code;
        doc.getElementById('join-preview-title').textContent = isShort ? '加入短牌德州' : isSquid ? '加入鱿鱼德州' : isTournament ? '加入单桌锦标赛' : '加入经典德州';
        doc.getElementById('join-mode-meta').textContent = isShort
          ? '36张（去 2–5）· 同花＞葫芦、三条＞顺子 · 2–6人'
          : isSquid ? '普通52张德州＋经典鱿鱼 · 3–6人'
            : isTournament ? '定时升盲、淘汰争冠 · 2–6人' : '普通52张无限注德州 · 2–6人';
        doc.getElementById('join-tournament-note').classList.toggle('hidden', !isTournament);
        doc.getElementById('join-tournament-note').textContent = isTournament
          ? `每${info.blindIntervalMinutes}分钟升盲；禁止补买，开赛后不接受新入座，服务器重启不保留赛事。` : '';
        doc.getElementById('join-start-chips').textContent = c.startChips.toLocaleString('zh-CN');
        doc.getElementById('join-blinds').textContent = `${c.smallBlind} / ${c.bigBlind}`;
        doc.getElementById('join-tempo').textContent = `${c.actionTime}秒行动 · ${c.nextHandDelay}秒局间 · ${c.rebuyAllowed ? '允许' : '禁止'}重买`;
        doc.getElementById('join-squid-summary').classList.toggle('hidden', !isSquid);
        doc.getElementById('join-payment').textContent = isSquid ? info.squidPayment.toLocaleString('zh-CN') : '';
        lobbyCard.classList.add('joining');
        for (const id of ['btn-create', 'join-divider', 'join-entry']) doc.getElementById(id).classList.add('hidden');
        doc.getElementById('join-name-slot').appendChild(doc.getElementById('nickname-field'));
        doc.getElementById('join-preview').classList.remove('hidden');
        moveLobbyFeedback('join');
        doc.getElementById('join-preview-title').focus();
      },
      rejected: (res) => showLobbyError(res.err || '查询失败，请核对房号。'),
    });
  };

  doc.getElementById('btn-join-confirm').onclick = () => {
    if (previewCode !== doc.getElementById('room-code').value.trim().toUpperCase()) {
      return showLobbyError('邀请码已变化，请重新查询房间说明');
    }
    submitJoin();
  };

  function closeJoinPreview() {
    lobbyRequests.leaveView();
    lobbyCard.classList.remove('joining');
    doc.getElementById('join-preview').classList.add('hidden');
    doc.getElementById('nickname-home-slot').appendChild(doc.getElementById('nickname-field'));
    for (const id of ['btn-create', 'join-divider', 'join-entry']) doc.getElementById(id).classList.remove('hidden');
    moveLobbyFeedback('home');
    previewCode = '';
    clearLobbyErrors();
    doc.getElementById('room-code').focus();
  }
  doc.getElementById('btn-join-back').onclick = closeJoinPreview;

  const roomCodeInput = doc.getElementById('room-code');
  roomCodeInput.addEventListener('paste', (event) => {
    const pasted = event.clipboardData?.getData('text');
    const extracted = extractRoomCode(pasted);
    if (!extracted) return;
    event.preventDefault();
    roomCodeInput.value = extracted;
    roomCodeInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  roomCodeInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || joinRoomBtn.disabled) return;
    event.preventDefault();
    joinRoomBtn.click();
  });
  roomCodeInput.addEventListener('input', () => {
    lobbyRequests.cancelQuery();
    previewCode = '';
    doc.getElementById('join-preview').classList.add('hidden');
  });
  doc.getElementById('nickname').addEventListener('input', () => lobbyRequests.cancelQuery());

  function showCreateOptions(open) {
    lobbyRequests.leaveView();
    lobbyCard.classList.toggle('creating', open);
    lobbyCard.classList.remove('joining');
    doc.getElementById(open ? 'create-name-slot' : 'nickname-home-slot').appendChild(doc.getElementById('nickname-field'));
    doc.getElementById('create-options').classList.toggle('hidden', !open);
    doc.getElementById('create-heading').classList.toggle('hidden', !open);
    for (const id of ['btn-create', 'join-divider', 'join-entry']) doc.getElementById(id).classList.toggle('hidden', open);
    doc.querySelector('.lobby-facts').classList.toggle('hidden', open);
    doc.getElementById('join-preview').classList.add('hidden');
    moveLobbyFeedback(open ? 'create' : 'home');
    clearLobbyErrors();
    if (open) {
      renderCreateOptions();
      doc.querySelector('[name="create-mode"]:checked').focus();
    } else {
      createRoomBtn.focus();
    }
  }
  createRoomBtn.onclick = () => showCreateOptions(true);
  doc.getElementById('btn-create-back').onclick = () => showCreateOptions(false);
  doc.getElementById('btn-create-cancel').onclick = () => showCreateOptions(false);

  let createPaymentTouched = false;
  function renderCreateOptions() {
    const mode = selectedCreateMode();
    const isSquid = mode === 'squid';
    const isTournament = mode === 'tournament';
    const isShort = mode === 'short';
    lobbyCard.classList.toggle('classic', !isSquid);
    doc.getElementById('create-squid-settings').classList.toggle('hidden', !isSquid);
    doc.getElementById('create-tournament-settings').classList.toggle('hidden', !isTournament);
    doc.getElementById('create-short-note').classList.toggle('hidden', !isShort);
    doc.getElementById('create-rebuy-row').classList.toggle('hidden', isTournament);
    doc.getElementById('create-mode-tip').textContent = isShort
      ? '短牌德州 36 张，牌型顺序与经典不同；玩法创建后固定，入房后不能切换。'
      : '玩法创建后固定，入房后不能切换。';
    const p = Number(doc.getElementById('create-payment').value);
    const total = Number.isSafeInteger(p) && p >= 1 && p <= 1000000 ? (3 * p).toLocaleString('zh-CN') : '—';
    doc.getElementById('preview-total').textContent = total;
    doc.getElementById('preview-frozen').textContent = total;
    doc.querySelectorAll('[data-payment]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.payment) === p)));
    doc.getElementById('advanced-summary').textContent =
      `${doc.getElementById('create-action').value}秒行动 · ${doc.getElementById('create-delay').value}秒局间 · ${isTournament ? '禁止' : doc.getElementById('create-rebuy').value === 'true' ? '允许' : '禁止'}重买`;
  }

  doc.getElementById('create-mode').onchange = renderCreateOptions;
  doc.getElementById('create-bb').oninput = () => {
    if (!createPaymentTouched) doc.getElementById('create-payment').value = doc.getElementById('create-bb').value;
    renderCreateOptions();
  };
  doc.getElementById('create-payment').oninput = () => { createPaymentTouched = true; renderCreateOptions(); };
  doc.querySelectorAll('[data-payment]').forEach((b) => {
    b.onclick = () => {
      createPaymentTouched = true;
      doc.getElementById('create-payment').value = b.dataset.payment;
      clearFieldError('create-payment');
      renderCreateOptions();
    };
  });
  for (const id of ['create-action', 'create-delay', 'create-rebuy']) {
    doc.getElementById(id).onchange = renderCreateOptions;
  }
  Object.keys(fieldErrorIds).forEach((id) => {
    doc.getElementById(id).addEventListener('input', () => {
      clearFieldError(id);
      doc.getElementById('create-form-error').textContent = '';
      doc.getElementById('join-form-error').textContent = '';
    });
  });
  renderCreateOptions();

  return { storedToken, saveAuth };
}

if (typeof module !== 'undefined') module.exports = { extractRoomCode, initLobbyUI };
