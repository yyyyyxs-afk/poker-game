// 通用无障碍弹窗焦点管理（Esc 关闭、Tab 循环、关闭后归还焦点）与顶栏菜单 / 侧边抽屉控制
function createModalManager({ getOverlays, doc = document, win = window }) {
  const MODAL_FOCUSABLE_SELECTOR = [
    'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])', 'textarea:not([disabled])', '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  function isVisibleAndEnabled(element) {
    if (!element || !element.isConnected || element.disabled || element.closest('.hidden')) return false;
    const style = win.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
  }

  function getModalFocusableElements(overlay) {
    return [...overlay.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)].filter(isVisibleAndEnabled);
  }

  function getTopOpenModal() {
    const entries = getOverlays().filter((entry) => entry && entry.el && isVisibleAndEnabled(entry.el));
    const topEntry = entries.reduce((top, candidate) => {
      if (!top) return candidate;
      const topZ = Number.parseInt(win.getComputedStyle(top.el).zIndex, 10) || 0;
      const candidateZ = Number.parseInt(win.getComputedStyle(candidate.el).zIndex, 10) || 0;
      if (candidateZ !== topZ) return candidateZ > topZ ? candidate : top;
      return top.el.compareDocumentPosition(candidate.el) & Node.DOCUMENT_POSITION_FOLLOWING
        ? candidate : top;
    }, null);
    return topEntry ? topEntry.el : null;
  }

  function focusFirstModalControl(overlay) {
    const first = getModalFocusableElements(overlay)[0];
    const fallback = overlay.querySelector('[tabindex="-1"]');
    (first || fallback)?.focus();
  }

  function restoreModalFocus(preferred, fallbacks = []) {
    const activeModal = getTopOpenModal();
    if (activeModal) {
      if (activeModal.contains(preferred) && isVisibleAndEnabled(preferred)) preferred.focus();
      else focusFirstModalControl(activeModal);
      return;
    }
    const candidates = [
      preferred, ...fallbacks,
      doc.getElementById('btn-menu'), doc.getElementById('btn-rules-lobby'),
      doc.getElementById('btn-create'),
    ];
    candidates.find(isVisibleAndEnabled)?.focus();
  }

  function handleModalKeyboard(event) {
    const activeModal = getTopOpenModal();
    if (!activeModal) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      const entry = getOverlays().find((item) => item && item.el === activeModal);
      if (entry && typeof entry.close === 'function') entry.close();
      return;
    }

    if (event.key !== 'Tab') return;
    const focusable = getModalFocusableElements(activeModal);
    if (!focusable.length) {
      event.preventDefault();
      focusFirstModalControl(activeModal);
      return;
    }

    const currentIndex = focusable.indexOf(doc.activeElement);
    if (event.shiftKey && currentIndex <= 0) {
      event.preventDefault();
      focusable[focusable.length - 1].focus();
    } else if (!event.shiftKey && (currentIndex < 0 || currentIndex === focusable.length - 1)) {
      event.preventDefault();
      focusable[0].focus();
    }
  }

  // 只在当前最上层对话框打开时接管 Tab 与 Esc，其余按键继续交给原有交互。
  doc.addEventListener('keydown', handleModalKeyboard, true);

  return { getTopOpenModal, restoreModalFocus, focusFirstModalControl, isVisibleAndEnabled };
}

function initHeaderAndPanels({ getState, onRenderChats, onLayoutChange, doc = document, win = window }) {
  const menuBtn = doc.getElementById('btn-menu');
  const menuDropdown = doc.getElementById('menu-dropdown');
  const roomInfoBtn = doc.getElementById('btn-room-info');
  const roomInfoPopover = doc.getElementById('room-info-popover');
  function closeMenu() {
    menuDropdown.classList.add('hidden');
    menuBtn.setAttribute('aria-expanded', 'false');
  }
  function closeRoomInfo() {
    if (!roomInfoPopover || !roomInfoBtn) return;
    roomInfoPopover.classList.add('hidden');
    roomInfoBtn.setAttribute('aria-expanded', 'false');
  }
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    closeRoomInfo();
    const willOpen = menuDropdown.classList.contains('hidden');
    menuDropdown.classList.toggle('hidden', !willOpen);
    menuBtn.setAttribute('aria-expanded', String(willOpen));
  });
  if (roomInfoBtn && roomInfoPopover) {
    roomInfoBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMenu();
      const willOpen = roomInfoPopover.classList.contains('hidden');
      roomInfoPopover.classList.toggle('hidden', !willOpen);
      roomInfoBtn.setAttribute('aria-expanded', String(willOpen));
    });
  }
  doc.addEventListener('click', (e) => {
    if (!menuDropdown.classList.contains('hidden') && !menuDropdown.contains(e.target)) closeMenu();
    if (roomInfoPopover && !roomInfoPopover.classList.contains('hidden') &&
        !roomInfoPopover.contains(e.target) && e.target !== roomInfoBtn && !roomInfoBtn.contains(e.target)) {
      closeRoomInfo();
    }
  });
  doc.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeMenu();
      closeRoomInfo();
    }
  });

  // 牌局记录 / 好友聊天共用右侧面板，手机端也沿用同一底部抽屉。
  const logPanel = doc.getElementById('log-panel');
  const logToggleBtn = doc.getElementById('btn-log-toggle');
  const panelLogTab = doc.getElementById('panel-tab-log');
  const panelChatTab = doc.getElementById('panel-tab-chat');
  const chatUnread = doc.getElementById('chat-unread');
  let panelMode = 'log';
  let seenChatId = 0;

  function markChatsSeen() {
    const state = getState();
    const chats = (state && state.chatMessages) || [];
    seenChatId = chats.length ? chats[chats.length - 1].id : seenChatId;
    chatUnread.classList.add('hidden');
    logToggleBtn.classList.remove('has-unread');
  }

  function setLogCollapsed(collapsed) {
    logPanel.classList.toggle('collapsed', collapsed);
    logToggleBtn.setAttribute('aria-pressed', String(!collapsed));
    logToggleBtn.setAttribute('aria-label', collapsed ? '展开牌局记录' : '收起牌局记录');
    if (!collapsed && panelMode === 'chat') {
      markChatsSeen();
      onRenderChats();
    }
    if (typeof onLayoutChange === 'function') onLayoutChange();
  }

  logToggleBtn.addEventListener('click', () => {
    setLogCollapsed(!logPanel.classList.contains('collapsed'));
  });
  logPanel.querySelector('.log-head').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    setLogCollapsed(!logPanel.classList.contains('collapsed'));
  });
  doc.getElementById('btn-log-collapse').addEventListener('click', () => setLogCollapsed(true));
  if (win.matchMedia) {
    const mobileQuery = win.matchMedia('(max-width: 900px)');
    if (mobileQuery.matches) setLogCollapsed(true);
    if (typeof mobileQuery.addEventListener === 'function') {
      mobileQuery.addEventListener('change', (event) => {
        if (event.matches) setLogCollapsed(true);
      });
    }
  }

  function setPanelMode(mode) {
    panelMode = mode === 'chat' ? 'chat' : 'log';
    doc.getElementById('log-view').classList.toggle('hidden', panelMode !== 'log');
    doc.getElementById('chat-view').classList.toggle('hidden', panelMode !== 'chat');
    panelLogTab.classList.toggle('active', panelMode === 'log');
    panelChatTab.classList.toggle('active', panelMode === 'chat');
    panelLogTab.setAttribute('aria-selected', String(panelMode === 'log'));
    panelChatTab.setAttribute('aria-selected', String(panelMode === 'chat'));
    if (panelMode === 'chat') {
      markChatsSeen();
      onRenderChats();
    }
  }
  panelLogTab.addEventListener('click', () => setPanelMode('log'));
  panelChatTab.addEventListener('click', () => setPanelMode('chat'));

  function syncChatUnread(latestId) {
    if (panelMode === 'chat' && !logPanel.classList.contains('collapsed')) {
      seenChatId = latestId;
      chatUnread.classList.add('hidden');
      logToggleBtn.classList.remove('has-unread');
    } else if (latestId > seenChatId) {
      chatUnread.classList.remove('hidden');
      logToggleBtn.classList.add('has-unread');
    }
  }

  return { menuBtn, closeMenu, closeRoomInfo, setLogCollapsed, setPanelMode, syncChatUnread };
}

if (typeof module !== 'undefined') module.exports = { createModalManager, initHeaderAndPanels };
