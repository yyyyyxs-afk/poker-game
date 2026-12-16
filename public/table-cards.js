// 牌面、头像与牌局日志渲染工具（纯展示层，无规则裁决）
function escapeHtml(v) {
  return String(v).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

/** 默认仍映射原六款；用户选择的头像编号绑定玩家身份。 */
const AVATAR_PNGS = [
  'assets/a1/avatars/avatar-blue-headphones.png',
  'assets/a1/avatars/avatar-magenta-asym.png',
  'assets/a1/avatars/avatar-red-cap.png',
  'assets/a1/avatars/avatar-teal-ponytail.png',
  'assets/a1/avatars/avatar-amber-beanie.png',
  'assets/a1/avatars/avatar-violet-bangs.png',
  'assets/a1/avatars/hk/gao-jin.png',
  'assets/a1/avatars/hk/chan-siuto.png',
  'assets/a1/avatars/hk/sing.png',
  'assets/a1/avatars/hk/lung-five.png',
  'assets/a1/avatars/hk/lung-nine.png',
  'assets/a1/avatars/hk/hoi-tong.png',
];
const AVATAR_NAMES = ['像素头像1', '像素头像2', '像素头像3', '像素头像4', '像素头像5', '像素头像6', '高进', '陈小刀', '阿星', '龙五', '龙九', '海棠'];

function avatarPngFor(state, seat) {
  const player = state && state.players && state.players.find((p) => p.seat === seat);
  const id = player && Number.isInteger(player.avatarId) && AVATAR_PNGS[player.avatarId]
    ? player.avatarId : ((seat % 6) + 6) % 6;
  return AVATAR_PNGS[id];
}

const RANK_LABEL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const SUIT_CHAR = { s: '♠', h: '♥', d: '♦', c: '♣' };
const cardKey = (c) => c.r + '_' + c.s;
const COMMUNITY_SLOTS = 5;

/** deal=true 时带发牌入场动画（仅新增的公共牌或新一手底牌使用，避免全量重绘闪烁） */
function cardEl(c, deal, doc = document) {
  const el = doc.createElement('div');
  el.className = 'card' + (deal ? ' deal' : '') + (c.s === 'h' || c.s === 'd' ? ' red' : '');
  const r = RANK_LABEL[c.r] || c.r;
  const s = SUIT_CHAR[c.s];
  el.innerHTML = `<span class="idx"><b>${r}</b><i>${s}</i></span><span class="pip">${s}</span><span class="idx flip"><b>${r}</b><i>${s}</i></span>`;
  return el;
}

function createCommunityRenderer({ doc = document, onDeal = () => {} } = {}) {
  let communityKeys = [];
  /** 公共牌固定 5 个槽位：已发的填白底真牌，未发的留暗色空位 */
  return function renderCommunity(state) {
    const box = doc.getElementById('community');
    const keys = state.community.map(cardKey);
    let prevKeys = communityKeys;
    const isPrefix = keys.length >= prevKeys.length &&
      prevKeys.every((k, i) => keys[i] === k);
    if (!isPrefix) prevKeys = [];

    while (box.children.length < COMMUNITY_SLOTS) {
      const slot = doc.createElement('div');
      slot.className = 'card-slot empty';
      box.appendChild(slot);
    }
    while (box.children.length > COMMUNITY_SLOTS) {
      box.removeChild(box.lastChild);
    }

    for (let i = 0; i < COMMUNITY_SLOTS; i++) {
      const slot = box.children[i];
      const want = i < keys.length ? keys[i] : null;
      if ((slot.dataset.key || null) === want) continue;
      if (!want) {
        slot.dataset.key = '';
        slot.className = 'card-slot empty';
        slot.innerHTML = '';
      } else {
        slot.dataset.key = want;
        slot.className = 'card-slot filled';
        slot.innerHTML = '';
        slot.appendChild(cardEl(state.community[i], i >= prevKeys.length, doc));
      }
    }
    if (keys.length > prevKeys.length) onDeal();
    communityKeys = keys;
  };
}

function miniCardsHtml(cards, highlighted = cards, doc = document) {
  if (!Array.isArray(cards) || !cards.length) return '';
  const keys = new Set((highlighted || []).map((c) => c.r + '_' + c.s));
  return cards.map((c) => {
    const el = cardEl(c, false, doc);
    el.classList.add('mini');
    if (keys.has(c.r + '_' + c.s)) el.classList.add('hl');
    return el.outerHTML;
  }).join('');
}

/** 赢家的 7 张牌（底牌+公共牌），高亮实际获胜的 5 张 */
function winnerCardsHtml(w, community, doc = document) {
  if (w.voluntaryCards && w.voluntaryCards.length) {
    return '<div class="hand-name">自愿亮牌</div><div class="win-cards">' +
      w.voluntaryCards.map((e) => `<span>${e.index === 0 ? '左' : '右'}张${miniCardsHtml([e.card], [], doc)}</span>`).join('') +
      '</div>';
  }
  if (!w.hole || !w.hole.length || !community || !community.length || !w.bestCards) return '';
  const bestKeys = new Set(w.bestCards.map((c) => c.r + '_' + c.s));
  const all = [...w.hole, ...community];
  return '<div class="win-cards">' + all.map((c) => {
    const el = cardEl(c, false, doc);
    if (bestKeys.has(c.r + '_' + c.s)) el.classList.add('hl');
    el.classList.add('mini');
    return el.outerHTML;
  }).join('') + '</div>';
}

function renderLogsList(state, doc = document) {
  const ul = doc.getElementById('log-list');
  const logs = (state && state.logs) || [];
  const nextKey = `${(state && state.code) || ''}\n${logs.join('\n')}`;
  if (ul._logsKey === nextKey) return;
  const nearBottom = !ul._logsKey || (ul.scrollHeight - ul.scrollTop - ul.clientHeight < 36);
  ul._logsKey = nextKey;
  ul.innerHTML = '';
  logs.forEach((line) => {
    const li = doc.createElement('li');
    li.textContent = line;
    ul.appendChild(li);
  });
  if (nearBottom) ul.scrollTop = ul.scrollHeight;
}

if (typeof module !== 'undefined') {
  module.exports = {
    escapeHtml, AVATAR_PNGS, AVATAR_NAMES, avatarPngFor,
    RANK_LABEL, SUIT_CHAR, cardEl, cardKey, COMMUNITY_SLOTS,
    createCommunityRenderer, miniCardsHtml, winnerCardsHtml, renderLogsList,
  };
}
