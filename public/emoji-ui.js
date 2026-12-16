// 表情快捷互动：手机端底部弹层、PC 端轻量浮层与席位冒泡动画
function initEmojiUI({ socket, getState, getMySeat, tone, doc = document }) {
  const EMOJI_LIST = ['😀', '😂', '😭', '👍', '🎉', '🤔', '😈', '🔥'];
  const emojiBar = doc.getElementById('emoji-bar');
  const emojiToggle = doc.getElementById('emoji-toggle');

  function setEmojiOpen(open) {
    emojiBar.classList.toggle('open', open);
    emojiToggle.setAttribute('aria-expanded', String(open));
  }

  emojiToggle.addEventListener('click', () => {
    setEmojiOpen(!emojiBar.classList.contains('open'));
  });
  doc.addEventListener('click', (e) => {
    const wrap = doc.getElementById('emoji-wrap');
    if (emojiBar.classList.contains('open') && wrap && !wrap.contains(e.target)) setEmojiOpen(false);
  });
  doc.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setEmojiOpen(false);
  });

  function showEmojiBubble(seat, emoji) {
    const state = getState();
    const mySeat = getMySeat();
    const seatEl = seat === mySeat
      ? doc.querySelector('#hero-seat .seat-card')
      : doc.querySelector(`.seat[data-seat="${seat}"]`);
    if (!seatEl || !state || state.stage === 'waiting') return;
    // 同一座位连发时先清掉上一个，避免堆叠
    const prev = seatEl.querySelector('.emoji-bubble');
    if (prev) prev.remove();
    const b = doc.createElement('div');
    b.className = 'emoji-bubble';
    b.textContent = emoji;
    seatEl.appendChild(b);
    setTimeout(() => b.remove(), 1600);
    tone(880, 0.08, 0, 'sine', 0.05);
  }

  EMOJI_LIST.forEach((e) => {
    const b = doc.createElement('button');
    b.className = 'emoji-btn';
    b.textContent = e;
    b.onclick = () => {
      setEmojiOpen(false);
      if (!socket.connected) return;
      socket.emit('emoji', { emoji: e }, () => {});
      const mySeat = getMySeat();
      if (mySeat >= 0) showEmojiBubble(mySeat, e);
    };
    emojiBar.appendChild(b);
  });

  socket.on('emoji', ({ seat, emoji }) => {
    if (seat !== getMySeat()) showEmojiBubble(seat, emoji);
  });

  return { setEmojiOpen, showEmojiBubble };
}

if (typeof module !== 'undefined') module.exports = { initEmojiUI };
