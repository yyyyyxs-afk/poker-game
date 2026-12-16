// Web Audio 合成音效与静音切换（无外部音频资源依赖）
function createPokerAudio({ doc = document, win = window, storage = localStorage,
  soundBtn = doc.getElementById('btn-sound') } = {}) {
  let audioCtx = null;
  let soundOn = storage.getItem('poker-sound') !== 'off';

  function ac() {
    if (!audioCtx) {
      const AC = win.AudioContext || win.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  doc.addEventListener('pointerdown', () => ac(), { once: true });

  function tone(freq, dur, delay = 0, type = 'sine', vol = 0.12) {
    if (!soundOn) return;
    const ctx = ac();
    if (!ctx) return;
    const t = ctx.currentTime + delay;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g);
    g.connect(ctx.destination);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  const sfx = {
    deal() { tone(920, 0.06, 0, 'triangle', 0.06); },
    bet() { tone(340, 0.05, 0, 'square', 0.05); tone(430, 0.05, 0.06, 'square', 0.05); },
    turn() { tone(700, 0.1); tone(950, 0.12, 0.12); },
    win() { [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.16, i * 0.11, 'triangle', 0.09)); },
  };

  function renderSoundBtn() {
    if (!soundBtn) return;
    soundBtn.classList.toggle('off', !soundOn);
    soundBtn.setAttribute('aria-label', soundOn ? '关闭音效' : '开启音效');
  }

  if (soundBtn) {
    soundBtn.onclick = () => {
      soundOn = !soundOn;
      storage.setItem('poker-sound', soundOn ? 'on' : 'off');
      renderSoundBtn();
    };
    renderSoundBtn();
  }

  return { tone, sfx, renderSoundBtn };
}

if (typeof module !== 'undefined') module.exports = { createPokerAudio };
