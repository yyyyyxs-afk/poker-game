const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const client = fs.readFileSync(path.join(root, 'public', 'client.js'), 'utf8');
const chat = fs.readFileSync(path.join(root, 'public', 'chat-delivery.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');

for (const id of [
  'btn-rules-lobby', 'btn-rules-game', 'rules-overlay', 'btn-rules-close',
  'hand-changes', 'result-showdown', 'result-timeline', 'panel-tab-chat',
  'chat-list', 'chat-form', 'chat-input', 'btn-chat-send',
]) {
  assert.ok(html.includes(`id="${id}"`), `缺少玩法说明入口或弹窗：${id}`);
}

const ranks = ['皇家同花顺', '同花顺', '四条', '葫芦', '同花', '顺子', '三条', '两对', '一对', '高牌'];
let previous = -1;
for (const rank of ranks) {
  const index = html.indexOf(`<b>${rank}</b>`);
  assert.ok(index > previous, `牌型顺序缺失或错误：${rank}`);
  previous = index;
}

// 短牌：新玩法卡、创建说明、按模式切换的牌型表都必须存在，且顺序不能沿用经典
for (const id of ['mode-short', 'create-short-note', 'hand-ranks-classic', 'hand-ranks-short', 'rank-mode-note']) {
  assert.ok(html.includes(`id="${id}"`), `缺少短牌界面元素：${id}`);
}
const shortRanks = html.slice(html.indexOf('id="hand-ranks-short"'));
let shortPrevious = -1;
for (const rank of ['皇家同花顺', '同花顺', '四条', '同花', '葫芦', '三条', '顺子', '两对', '一对', '高牌']) {
  const index = shortRanks.indexOf(`<b>${rank}</b>`);
  assert.ok(index > shortPrevious, `短牌牌型顺序缺失或错误：${rank}`);
  shortPrevious = index;
}
assert.ok(client.includes('renderHandRanks') && client.includes("state?.mode"), '牌型速查未按房间玩法切换');

assert.ok(client.includes("openRules('quick'"), '玩法说明入口未接入打开逻辑');
assert.ok(client.includes("event.key === 'Escape'"), '玩法说明缺少键盘关闭能力');
assert.ok(css.includes('#rules-card') && css.includes('@media (max-width: 900px)'), '玩法说明缺少桌面或手机样式');
assert.ok(html.includes('id="settings-overlay" class="overlay hidden" role="dialog" aria-modal="true" aria-labelledby="settings-title"'),
  '房管设置缺少对话框语义');
assert.ok(html.includes('本游戏仅供好友娱乐，不涉及真钱交易。'), '缺少娱乐用途提示');
assert.ok(client.includes('本局净盈亏') && client.includes('entry.delta'), '结算详情缺少单局净盈亏');
assert.ok(client.includes('摊牌结果') && client.includes('最佳五张'), '结算详情缺少摊牌牌型复盘');
assert.ok(client.includes('本局过程') && client.includes('state.lastResult'), '缺少行动时间线或跨局回看');
assert.ok(chat.includes(".emit('chat_message'") && client.includes('chatDelivery.send()') && client.includes('renderChats()'), '好友聊天未接入发送或渲染');
assert.ok(html.indexOf('src="chat-delivery.js"') >= 0 && html.indexOf('src="chat-delivery.js"') < html.indexOf('src="client.js"'), '聊天回执组件必须先加载');
assert.ok(html.indexOf('src="lobby-requests.js"') >= 0 && html.indexOf('src="lobby-requests.js"') < html.indexOf('src="client.js"'), '大厅生命周期必须先加载');
assert.ok(html.indexOf('src="room-connection.js"') >= 0 && html.indexOf('src="room-connection.js"') < html.indexOf('src="client.js"'), '房间恢复组件必须先加载');
assert.ok(html.indexOf('src="poker-explanations.js"') >= 0 && html.indexOf('src="poker-explanations.js"') < html.indexOf('src="client.js"'), '金额解释组件必须先加载');
assert.ok(html.indexOf('src="mobile-view.js"') >= 0 && html.indexOf('src="mobile-view.js"') < html.indexOf('src="client.js"'), '手机显示组件必须先加载');
for (const script of ['audio.js', 'modal-chrome.js', 'table-cards.js', 'lobby-ui.js', 'emoji-ui.js', 'squid-ui.js', 'identity-ui.js']) {
  assert.ok(html.indexOf(`src="${script}"`) >= 0 && html.indexOf(`src="${script}"`) < html.indexOf('src="client.js"'), `前端模块 ${script} 必须在 client.js 之前加载`);
}
assert.ok(html.indexOf('href="salon-theme.css"') > html.indexOf('href="style.css"') && html.indexOf('href="mobile-view.css"') > html.indexOf('href="salon-theme.css"'), '视觉主题样式必须位于基础样式之后、手机显示样式之前');
const salonCss = fs.readFileSync(path.join(root, 'public', 'salon-theme.css'), 'utf8');
assert.match(salonCss, /#topbar\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*45;/s, '顶栏开启 backdrop-filter 时必须提升层叠上下文，避免下拉菜单被牌桌遮挡');
assert.match(salonCss, /#conn-overlay\s*\{\s*z-index:\s*95;\s*\}/, '断线/房间关闭遮罩必须高于顶栏和弹窗');
for (const id of ['btn-room-info', 'room-info-popover', 'seat-action-popover', 'decision-zone']) {
  assert.ok(html.includes(`id="${id}"`), `缺少结构级交互容器：${id}`);
}
assert.equal((html.match(/class="mode-icon"/g) || []).length, 4, '建房四种玩法卡必须各自配有内联 SVG 徽标');
assert.ok(salonCss.includes('.card .idx.flip { display: none; }'), '高定单索引牌面必须隐藏倒置角标');
assert.ok(salonCss.includes('#hero-dock.is-raising #action-hint { display: none; }'), '手机加注抽屉打开时必须通过父容器类隐藏行动提示');
assert.ok(salonCss.includes('#game[data-decision="mine"] .footer-buttons'), '己方回合必须收敛非决策底栏以保证零垂直跳动');
assert.ok(salonCss.includes('grid-template-columns: minmax(0, 1fr);'), '手机竖屏牌桌舞台必须显式声明 1fr 列宽防止缩窄左偏');
assert.ok(html.indexOf('href="mobile-view.css"') > html.indexOf('href="style.css"'), '手机显示样式必须在基础样式之后加载');
assert.ok(client.includes('p.seat === mySeat') && client.includes('0.82'), '自己的下注筹码缺少桌面下沿专用锚点');
assert.ok(client.includes('me.raiseAllowed !== false') && client.includes('未重新开放加注权'),
  '客户端未按服务端加注权禁用操作');
assert.ok(client.includes("state.stage === 'waiting' && state.isHost")
  && client.includes("nextBtn.classList.toggle('hidden', !state.isHost)"),
  '开局和立即下一局入口未限制为仅房主可见');

console.log('界面内容检查通过：双入口、手机样式与牌型顺序正常 ✅');
