'use strict';
const nicknameSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

function isPayloadObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasFields(value, fields) {
  return isPayloadObject(value) && fields.every((field) => Object.prototype.hasOwnProperty.call(value, field));
}

/**
 * 昵称以 NFKC 统一兼容等价写法，并按字素簇（用户看到的字符）计数。
 * 控制字符、双向/零宽格式字符、孤立代理项直接拒绝，避免日志和同名判断被混淆。
 */
function normalizeNickname(input) {
  if (typeof input !== 'string') return { err: '昵称必须是 1-8 个可见字符' };
  if (input.length > 128) return { err: '昵称最多 8 个可见字符' };
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(input)) return { err: '昵称不能包含控制字符或零宽字符' };

  const name = input.normalize('NFKC').trim();
  if (!name) return { err: '昵称不能为空或只含空格' };
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) return { err: '昵称不能包含控制字符或零宽字符' };
  // 只有空白/组合附加符号不构成可辨认昵称；常见中文、字母、数字、标点和 emoji 均保留。
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(name)) return { err: '昵称必须包含可见字符' };

  const length = nicknameSegmenter
    ? [...nicknameSegmenter.segment(name)].length
    : Array.from(name).length;
  if (length < 1 || length > 8) return { err: '昵称必须是 1-8 个可见字符' };
  return { name };
}

function requireObjectPayload(payload, reply, fields) {
  if (!hasFields(payload, fields)) {
    reply({ ok: false, err: '请求参数格式错误' });
    return null;
  }
  return payload;
}

function requireEmptyPayload(payload, reply) {
  const isEmptyObject = isPayloadObject(payload) && Object.keys(payload).length === 0;
  if (payload !== undefined && payload !== null && !isEmptyObject) {
    reply({ ok: false, err: '该请求不接受额外参数' });
    return false;
  }
  return true;
}

/**
 * 统一处理 Socket 请求参数和异常：无 payload、非对象或处理器内部异常都给出回执，
 * 不让外部输入落到 process 的 uncaughtException 兜底。
 */
function onSocketRequest(socket, event, handler) {
  socket.on(event, (...args) => {
    const ack = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const payload = args.length ? args[0] : undefined;
    let answered = false;
    const reply = (body) => {
      if (!answered && ack) {
        answered = true;
        ack(body);
      }
    };
    try {
      handler(payload, reply);
    } catch (err) {
      console.error(`[socket:${event}]`, err && err.stack ? err.stack : err);
      reply({ ok: false, err: '请求处理失败，请重试' });
    }
  });
}

function allowRequestRate(limiter, key, reply, message) {
  const result = limiter.take(key);
  if (result.ok) return true;
  reply({ ok: false, err: message, retryAfterMs: result.retryAfterMs });
  return false;
}

module.exports = { normalizeNickname, requireObjectPayload, requireEmptyPayload, onSocketRequest, allowRequestRate };
