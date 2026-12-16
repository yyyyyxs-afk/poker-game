// 身份与座位选择、弃牌单赢自愿亮牌按钮及桌心亮牌展示
function createIdentityUI({
  getState, getMySeat, isForfeitIntermission, emitRoomCommand, flashTip,
  AVATAR_PNGS, AVATAR_NAMES, avatarPng, escapeHtml, cardEl, doc = document,
}) {
  function renderIdentityControls() {
    const state = getState();
    const mySeat = getMySeat();
    const me = state.players.find((p) => p.seat === mySeat);
    const panel = doc.getElementById('identity-controls');
    panel.classList.toggle('hidden', !me || state.stage !== 'waiting' || state.handNumber !== 0);
    if (!me) return;
    const canMove = state.stage === 'waiting' && state.handNumber === 0;
    const select = doc.getElementById('identity-seat');
    select.disabled = !canMove;
    select.innerHTML = Array.from({ length: 6 }, (_, i) => {
      const occupant = state.players.find((p) => !p.left && p.lobbySeat === i);
      return `<option value="${i}" ${i === me.lobbySeat ? 'selected' : ''} ${occupant && occupant !== me ? 'disabled' : ''}>${i + 1}号座位${occupant ? (occupant === me ? '（我）' : '（有人）') : '（空位）'}</option>`;
    }).join('');
    doc.getElementById('identity-seat-tip').textContent = canMove ? '座号按顺时针排列，首次开局后固定。' : '已开局，座位固定。';
    doc.querySelectorAll('[data-avatar-id]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.avatarId) === me.avatarId)));
  }

  const avatarChoices = doc.getElementById('identity-avatars');
  avatarChoices.innerHTML = [
    { label: '原像素头像', start: 0, end: 6 },
    { label: '港片人物', start: 6, end: 12 },
  ].map((group) => `<fieldset class="avatar-group"><legend>${group.label}</legend><div class="avatar-options ${group.start ? 'hk-options' : ''}">${AVATAR_PNGS.slice(group.start, group.end).map((src, idx) => {
    const i = idx + group.start;
    return `<button type="button" data-avatar-id="${i}" aria-label="${AVATAR_NAMES[i]}" title="${AVATAR_NAMES[i]}"><img loading="lazy" decoding="async" src="${src}" width="38" height="38" alt="" />${group.start ? `<span>${AVATAR_NAMES[i]}</span>` : ''}</button>`;
  }).join('')}</div></fieldset>`).join('');

  avatarChoices.onclick = (e) => {
    const b = e.target.closest('[data-avatar-id]');
    if (b) emitRoomCommand('choose_avatar', { avatarId: Number(b.dataset.avatarId) }, (r) => { if (!r.ok) flashTip(r.err); });
  };

  doc.getElementById('identity-seat').onchange = (e) => {
    emitRoomCommand('choose_seat', { seat: Number(e.target.value) }, (r) => {
      if (!r.ok) { alert(r.err); renderIdentityControls(); }
    }, { onError: (msg) => { alert(msg); renderIdentityControls(); } });
  };

  function renderWinnerShowControls() {
    const state = getState();
    const mySeat = getMySeat();
    const box = doc.getElementById('winner-show-controls');
    const winner = state.results && state.results.forfeit && state.results.pots[0].winners[0];
    const allowed = state.stage === 'handover' && winner && winner.seat === mySeat;
    box.classList.toggle('hidden', !allowed);
    if (!allowed) { box.innerHTML = ''; return; }
    const shown = (winner.voluntaryCards || []).map((e) => e.index);
    box.innerHTML = '<span>自愿亮牌</span>' + [[0, '左张'], [1, '右张'], [2, '两张']].map(([i, label]) =>
      `<button type="button" class="btn btn-ghost btn-small" data-show-index="${i}" data-show-hand="${state.handNumber}" ${i === 2 ? (shown.length === 2 ? 'disabled' : '') : (shown.includes(i) ? 'disabled' : '')}>${label}${shown.includes(i) ? '已亮' : ''}</button>`,
    ).join('');
  }

  doc.getElementById('winner-show-controls').onclick = (e) => {
    const b = e.target.closest('[data-show-index]');
    if (!b) return;
    const i = Number(b.dataset.showIndex);
    emitRoomCommand('show_winner_cards', {
      handNumber: Number(b.dataset.showHand),
      indices: i === 2 ? [0, 1] : [i],
    }, (r) => { if (!r.ok) flashTip(r.err); }, { key: `show_winner_cards:${i}` });
  };

  // 动画去重只用内存；首次当前手快照作为基线，刷新/重连不重播已亮牌。
  const revealSeen = new Set();
  const revealHands = new Set();
  function renderForfeitShowcase() {
    const state = getState();
    const active = isForfeitIntermission();
    doc.getElementById('table').classList.toggle('forfeit-intermission', !!active);
    doc.getElementById('play-stage').classList.toggle('forfeit-summary', !!active);
    const panel = doc.getElementById('forfeit-showcase');
    panel.classList.toggle('hidden', !active);
    if (!active) { panel.innerHTML = ''; delete panel.dataset.key; return; }
    const winner = state.results.pots[0].winners[0];
    const shown = winner.voluntaryCards || [];
    const handKey = `${state.code}:${state.handNumber}`;
    const firstSnapshot = !revealHands.has(handKey);
    revealHands.add(handKey);
    const key = handKey + JSON.stringify(shown);
    if (panel.dataset.key === key) return;
    panel.dataset.key = key;
    const amount = Number.isFinite(winner.amountWon) ? winner.amountWon : state.results.pots[0].amount;
    panel.innerHTML = `<div class="showcase-owner"><img src="${avatarPng(winner.seat)}" alt="" /><b>${escapeHtml(winner.name)}</b><span>分得 ${amount}</span></div><div class="showcase-cards"></div>`;
    const slots = panel.querySelector('.showcase-cards');
    for (let index = 0; index < 2; index++) {
      const entry = shown.find((e) => e.index === index);
      const slot = doc.createElement('div');
      slot.className = 'showcase-slot';
      slot.setAttribute('aria-label', `${index === 0 ? '左' : '右'}张${entry ? '已公开' : '未公开'}`);
      if (entry) {
        slot.appendChild(cardEl(entry.card, false));
        const seenKey = handKey + ':' + index;
        if (!firstSnapshot && !revealSeen.has(seenKey)) slot.classList.add('reveal-flip');
        revealSeen.add(seenKey);
      } else {
        const back = doc.createElement('img');
        back.src = 'assets/a1/card-back.png';
        back.alt = '未公开';
        back.className = 'showcase-back';
        slot.appendChild(back);
      }
      slots.appendChild(slot);
    }
  }

  return { renderIdentityControls, renderWinnerShowControls, renderForfeitShowcase };
}

if (typeof module !== 'undefined') module.exports = { createIdentityUI };
