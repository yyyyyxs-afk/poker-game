// 鱿鱼德州展示与房主控制（仅读取服务端公开的标记与资产，不推测底牌）
function createSquidUI({ getState, getCfg, emitRoomCommand, flashTip, escapeHtml, PokerExplanations, doc = document }) {
  let squidSeenRoom = '';
  let squidSeenSeq = null;
  const squidGlow = new Map();

  function updateSquidMarks() {
    const state = getState();
    const s = state && state.squid;
    if (!s) return;
    if (squidSeenRoom !== state.code) {
      squidSeenRoom = state.code;
      squidSeenSeq = null;
      squidGlow.clear();
    }
    const history = s.history || [];
    const seq = history.at(-1)?.seq || 0;
    if (squidSeenSeq !== null) {
      for (const e of history) {
        if (e.seq > squidSeenSeq && e.type === 'mark') squidGlow.set(e.name, Date.now());
      }
    }
    squidSeenSeq = seq;
  }

  function squidMarkHtml(p) {
    const state = getState();
    const s = state && state.squid;
    if (!s?.enabled) return '';
    let marked = s.current?.members.some((m) => m.name === p.name && m.marked);
    if (!s.current && state.stage === 'handover' &&
        state.results?.squidEvents?.some((e) => e.type === 'payment' && e.round === s.round)) {
      marked = (s.history || []).some((e) => e.round === s.round && e.type === 'mark' && e.name === p.name);
    }
    if (!marked) return '';
    const elapsed = Date.now() - (squidGlow.get(p.name) || 0);
    const glow = elapsed < 650;
    return `<span class="squid-mark${glow ? ' squid-glow' : ''}" ${glow ? `style="animation-delay:-${elapsed}ms"` : ''} title="本轮已得鱿鱼标记" aria-label="本轮已得鱿鱼标记">◆</span>`;
  }

  function squidEventText(e) {
    if (e.type === 'round') {
      return `第${e.round}轮开始：${e.names.join('、')}；末位需向其余每人支付 ${PokerExplanations.number(e.payment ?? e.bb)} 筹码，开轮每人先冻结 ${PokerExplanations.number((e.names.length - 1) * (e.payment ?? e.bb))}。冻结仍属本人资产。`;
    }
    if (e.type === 'mark') return `${e.name} 主池独赢，获得标记，本轮冻结筹码退回可用余额。解冻不是额外获利。`;
    if (e.type === 'payment') {
      return `${e.from} 为本轮末位，从冻结筹码支付 ${PokerExplanations.number(e.total)}；${e.to.join('、')}各收 ${PokerExplanations.number(e.payment ?? e.bb)}（${e.to.length} 人 × ${PokerExplanations.number(e.payment ?? e.bb)}）。`;
    }
    return `第${e.round}轮取消并解冻：${e.reason}`;
  }

  function renderSquid() {
    const state = getState();
    const s = state.squid || { enabled: false };
    const safe = ['waiting', 'handover'].includes(state.stage);
    const progress = doc.getElementById('squid-progress');
    progress.classList.toggle('hidden', !s.enabled);
    progress.textContent = s.current
      ? `鱿鱼第${s.current.round}轮 · 已发${s.current.members.filter((m) => m.marked).length}/${s.current.members.length - 1}`
      : `鱿鱼 · ${s.round ? `第${s.round}轮已结束` : '等待开轮'}`;
    const controls = doc.getElementById('squid-controls');
    controls.classList.toggle('hidden', !s.enabled || !state.isHost || !safe);
    doc.getElementById('btn-squid-cancel').classList.toggle('hidden', !s.current);
    const roomPayment = doc.getElementById('room-payment');
    if (roomPayment.dataset.saved !== String(s.payment)) {
      if (doc.activeElement !== roomPayment) roomPayment.value = s.payment;
      roomPayment.dataset.saved = String(s.payment);
    }
    doc.getElementById('squid-current-setting').textContent = s.current
      ? `本轮向每人支付${s.current.payment}；下轮向每人支付${s.payment}。保存只改变下轮，本轮冻结和标记不变。`
      : `下轮向每人支付${s.payment}筹码。`;
    doc.querySelector('#room-setup summary').textContent =
      state.mode === 'squid' ? '鱿鱼德州 · 房间设置'
        : state.tournament ? '单桌锦标赛 · 房间设置'
          : state.mode === 'short' ? '短牌德州 · 房间设置' : '经典德州 · 房间设置';
    const modeBadge = doc.getElementById('room-mode-badge');
    if (modeBadge) {
      modeBadge.textContent = state.mode === 'squid' ? '鱿鱼'
        : state.tournament ? '锦标赛'
          : state.mode === 'short' ? '短牌' : '经典';
    }
    doc.getElementById('room-mode-info').textContent =
      state.mode === 'squid' ? '普通52张德州＋经典鱿鱼，3–6人。主池独赢得标记；一轮最多发人数−1个，最后未得标记者支付。玩法固定。'
        : state.tournament ? '单桌锦标赛，禁止补买和开赛后新入座。暂停下一手时升盲时钟继续；服务器重启不保留赛事。'
          : state.mode === 'short' ? '短牌德州 36 张（去掉 2–5），2–6人。同花＞葫芦、三条＞顺子；A 的小顺子为 A-6-7-8-9。玩法固定，不能切换。'
            : '普通52张德州扑克，2–6人。玩法固定。';
    const c = getCfg();
    doc.getElementById('room-settings-info').textContent =
      `起始${c.startChips} · 盲注${c.smallBlind}/${c.bigBlind} · 行动${c.actionTime}秒 · 局间${c.nextHandDelay}秒 · ${c.rebuyAllowed === false ? '禁止' : '允许'}重买`;
    const preview = doc.getElementById('room-payment-preview');
    const n = state.players.filter((p) => p.connected && !p.sittingOut && !p.left).length;
    preview.classList.toggle('hidden', !s.enabled);
    preview.textContent = s.current
      ? `本轮${s.current.members.length}人，向每人支付${s.current.payment}，每人初始冻结${(s.current.members.length - 1) * s.current.payment}；下轮向每人支付${s.payment}。新玩家下轮参加。`
      : n < 3 ? `当前有效${n}人，不足3人，等待开轮。向每人支付${s.payment}。`
        : `当前有效${n}人：下轮末位总付${(n - 1) * s.payment}，每人开轮冻结${(n - 1) * s.payment}。实际以开轮人数为准。`;
    const events = state.stage === 'handover' ? (state.results?.squidEvents || []) : [];
    const payment = events.findLast((e) => e.type === 'payment');
    const last = (s.history || []).at(-1);
    const summary = doc.getElementById('squid-summary');
    summary.textContent = s.waitingReason || (payment
      ? `鱿鱼：${payment.from} 付${payment.total} · 其余${payment.to.length}人各收${payment.payment ?? payment.bb}`
      : (safe && last?.type === 'cancel' ? squidEventText(last) : ''));
    summary.classList.toggle('hidden', !summary.textContent);
    const r = state.stage === 'handover' ? state.results : state.lastResult;
    const detail = doc.getElementById('squid-result');
    const detailEvents = r?.squidEvents || [];
    detail.classList.toggle('hidden', !detailEvents.length);
    detail.innerHTML = detailEvents.length
      ? `<h3>鱿鱼记录</h3>${detailEvents.map((e) => `<p>${escapeHtml(squidEventText(e))}</p>`).join('')}<p>本局净盈亏已含鱿鱼收付；底池分得金额仅为德州结算。冻结、解冻不计盈亏。</p>`
      : '';
  }

  doc.getElementById('btn-squid-payment-save').onclick = () => {
    emitRoomCommand('set_squid_payment', { payment: Number(doc.getElementById('room-payment').value) }, (r) => {
      if (!r.ok) flashTip(r.err || '保存失败');
      else flashTip('已保存，仅下一轮生效');
    });
  };
  doc.getElementById('btn-squid-cancel').onclick = () => {
    emitRoomCommand('cancel_squid_round', null, (r) => {
      if (!r.ok) flashTip(r.err || '操作失败');
    });
  };

  return { updateSquidMarks, squidMarkHtml, squidEventText, renderSquid };
}

if (typeof module !== 'undefined') module.exports = { createSquidUI };
