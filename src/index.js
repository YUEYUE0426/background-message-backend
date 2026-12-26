import { sendPushNotification } from '@mmmike/web-push/send';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...CORS
    }
  });
}

function latestTimestamp(...values) {
  return values.reduce((latest, value) => {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) ? Math.max(latest, timestamp) : latest;
  }, 0);
}

function autoReplyIntervalMs(value) {
  const minutes = Number(value || 60);
  return Math.max(5, Number.isFinite(minutes) ? minutes : 60) * 60 * 1000;
}

// 主动消息的「随机间隔」：真人不会每隔整整 N 分钟找你一次。
// 实际等待时间 = 设置的间隔 × (0.5 ~ 1.5)。随机数由「聊天 ID + 起算时间」算出来（不存状态），
// 所以排 alarm、查状态、到点判断三处算出的结果一致；起算时间一变（用户发言 / 刚发过主动消息）就会重新抽一次。
function autoReplyJitterFactor(chatId, anchor) {
  let h = 2166136261;
  const text = `${chatId}:${anchor}`;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const unit = ((h >>> 0) % 10000) / 10000;
  return 0.5 + unit;
}

// 这个聊天下一次主动消息的时间（还没考虑安静时段）。
function autoReplyDueAt(chatId, chat, now = Date.now()) {
  const ar = chat.autoReply || {};
  const anchor = latestTimestamp(ar.lastTriggerTime, chat.lastUserMessageAt) || now;
  const interval = autoReplyIntervalMs(ar.interval);
  // 随机后也不会短于 3 分钟，避免刚聊完就又来一条
  const wait = Math.max(3 * 60 * 1000, Math.round(interval * autoReplyJitterFactor(chatId, anchor)));
  return anchor + wait;
}

// ---- 主动消息的「系统通知」----
// 让角色自己判断：话题没结束就顺着往前推进（问进展），话题结束了就自己找话题或简短说一句；
// 不要换个说法重复上一句，也不要重复已经做过的动作。
function cleanChatSnippet(raw, max = 100, fromEnd = false) {
  let t = String(raw == null ? '' : raw);
  t = t.replace(/<thinking>[\s\S]*?<\/thinking>/g, ' ')
    .replace(/<\/?user_input>/g, ' ')
    .replace(/\[system:[^\]]*\]/g, ' ')
    .replace(/\[[^\[\]：:]{1,40}?的表情包[：:]\s*([^\]]*)\]/g, '（表情包：$1）')
    .replace(/\[[^\[\]：:]{1,40}?的语音[：:]\s*((?:\[[^\[\]]*\]|[^\]])*)\]/g, '（语音：$1）')
    .replace(/\[[^\[\]：:]{1,40}?发来的照片\/视频[：:]\s*([^\]]*)\]/g, '（照片：$1）')
    .replace(/\[[^\[\]：:]{1,40}?的消息[：:]\s*([\s\S]*?)\]/g, '$1 / ')
    .replace(/\s+/g, ' ')
    .replace(/(\s*\/\s*)+$/, '')
    .trim();
  if (t.length > max) t = fromEnd ? '…' + t.slice(-max) : t.slice(0, max) + '…';
  return t;
}

// App 在「发请求之前」就把请求内容同步给后台了，里面没有这次的回复。
// 回复生成后要补进去，不然主动消息 / 手机陪伴看不到角色刚说过的话，会把同一句再说一遍。
function appendReplyToBody(body, content) {
  if (!body || !Array.isArray(body.messages)) return null;
  let reply = String(content || '');
  const end = reply.toLowerCase().lastIndexOf('</thinking>');
  if (end >= 0) reply = reply.slice(end + '</thinking>'.length);
  reply = reply.trim();
  if (!reply) return null;

  // 去掉只给当次请求用的 CoT 触发器和预填
  const messages = body.messages.filter(m =>
    !/^\s*(\[incipere\]|<thinking>)\s*$/.test(messageText(m))
  );
  // 旧的 <user_input> 外框和「当前时间」已经过期，拿掉，免得 AI 以为那句话还没回
  const unwrap = text => text
    .replace(/<\/?user_input>\n?/g, '')
    .replace(/\[system: 当前时间[^\]]*\]\n?/g, '');
  const cleaned = messages.map(m => {
    if (m.role !== 'user') return m;
    if (typeof m.content === 'string') return { ...m, content: unwrap(m.content) };
    if (Array.isArray(m.content)) {
      return { ...m, content: m.content.map(p => (p && typeof p.text === 'string' ? { ...p, text: unwrap(p.text) } : p)) };
    }
    return m;
  });
  cleaned.push({ role: 'assistant', content: reply });
  return { ...body, messages: cleaned };
}

function messageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) return message.content.map(p => (p && p.text) || '').join('');
  return '';
}

function formatGap(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest >= 10 ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

function buildProactiveNotice(chat, messages, now = Date.now()) {
  const name = chat.realName || '角色';
  let lastUser = '', lastAssistant = '';
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0 && (!lastUser || !lastAssistant); i--) {
    const m = list[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const raw = messageText(m);
    if (/^\s*\[系统通知/.test(raw) || /^\s*\[incipere\]\s*$/.test(raw) || /^\s*<thinking>\s*$/.test(raw)) continue;
    if (m.role === 'user' && !lastUser) lastUser = cleanChatSnippet(raw, 100);
    else if (m.role === 'assistant' && !lastAssistant) lastAssistant = cleanChatSnippet(raw, 100, true);
  }
  // 聊天记录如果是放在 system 里的 <chat_history> 块（占位符模式），消息数组里只剩最后一条用户消息，
  // 这时 AI 上一次说的话要从这个块的末尾找。
  if (!lastAssistant) {
    const sys = messageText(list.find(m => m && m.role === 'system'));
    const block = sys.match(/<chat_history>([\s\S]*?)<\/chat_history>/);
    if (block) {
      const lines = block[1].split('\n').filter(l => l.trim() && !/^\s*\[system:/.test(l));
      // 角色最后一段连续发言：从最后一个「名字:」开头的行起，到下一个别人的发言之前
      let start = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (/^[^\[\]\n]{1,40}?[:：]/.test(lines[i]) && !lines[i].startsWith('[')) {
          if (lines[i].startsWith(`${name}:`) || lines[i].startsWith(`${name}：`)) start = i;
          break;
        }
      }
      if (start === -1) {
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith(`${name}:`) || lines[i].startsWith(`${name}：`)) { start = i; break; }
        }
      }
      if (start !== -1) {
        const joined = [lines[start].slice(name.length + 1), ...lines.slice(start + 1)].join('\n');
        lastAssistant = cleanChatSnippet(joined, 100, true);
      }
    }
  }
  const ar = chat.autoReply || {};
  const userAt = Number(chat.lastUserMessageAt) || 0;
  const triggerAt = Number(ar.lastTriggerTime) || 0;
  const userPart = lastUser
    ? `我最后一次发言${userAt ? '是 ' + formatGap(now - userAt) + '前' : ''}：“${lastUser}”。`
    : '';
  const selfPart = lastAssistant
    ? `你上一次说的最后一句是：“${lastAssistant}”${triggerAt && triggerAt > userAt ? '（那是你上次主动发的，已过去 ' + formatGap(now - triggerAt) + '）' : ''}。`
    : '';
  return `[系统通知：现在由${name}主动给我发消息，我暂时没有回复。${userPart}${selfPart}请先自己判断话题的状态再决定说什么：\n`
    + `1. 话题还没结束（有没说完的事、约定、问题，或我说过要去做某件事）：可以顺着它接着聊，但要往前推进。时间已经过去了，那件事很可能已经发生或结束，可以自然地问进展或结果，不要再去回应我那句话，也不要把你已经做过的举动（比如亲亲、道别、嘱咐）再做一遍。\n`
    + `2. 话题已经自然结束：你可以自己找个话题（符合你的人设和日常，比如分享你这会儿在做的事、想到的事），也可以只是随口简短说一两句，不必每次都硬开新话题。\n`
    + `无论哪种，都不要换个说法重复你上一次说过的话。]`;
}

// ---- 手机状态陪伴的「小抄」----
// 给角色一份「刚才聊到哪、你已经说过什么」，避免它把上一句话再说一遍（与 UwU 前台 phone_status.js 的 recapForReact 一致）。
function buildPhoneRecap(chat, messages, myName) {
  const me = (chat && chat.realName) || '你';
  const tidy = (raw) => cleanChatSnippet(raw, 60).replace(/[\[\]]/g, '');
  let lines = [], said = [];
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0 && lines.length < 6; i--) {
    const m = list[i];
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const raw = messageText(m);
    if (/^\s*\[(?:system|系统通知)/.test(raw) || /^\s*\[incipere\]\s*$/.test(raw) || /^\s*<thinking>\s*$/.test(raw)) continue;
    const txt = tidy(raw);
    if (!txt) continue;
    if (m.role === 'assistant') { lines.unshift(`${me}：${txt}`); if (said.length < 3) said.unshift(txt); }
    else lines.unshift(`${myName}：${txt}`);
  }
  // 聊天记录放在 system 里的 <chat_history> 块（占位符模式）时，消息数组里没有历史，从这个块的末尾找
  if (!said.length) {
    const sys = messageText(list.find(m => m && m.role === 'system'));
    const block = sys.match(/<chat_history>([\s\S]*?)<\/chat_history>/);
    if (block) {
      const rows = block[1].split('\n').filter(l => l.trim() && !/^\s*\[system:/.test(l)).slice(-6);
      lines = []; said = [];
      for (const row of rows) {
        const txt = tidy(row);
        if (!txt) continue;
        lines.push(txt);
        if (row.startsWith(`${me}:`) || row.startsWith(`${me}：`)) said.push(tidy(row.slice(me.length + 1)));
      }
      said = said.filter(Boolean).slice(-3);
    }
  }
  return { lines, said };
}

// 恒定时间比较：不因为前几位相同就更早返回，避免通过响应时间间接猜出 Token。
function timingSafeEqualText(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  const length = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < length; i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

function checkAuth(request, env) {
  // The API must fail closed: an unset token must never make the Worker public.
  if (typeof env.BACKEND_TOKEN !== 'string' || !env.BACKEND_TOKEN.trim()) return false;

  const auth = request.headers.get('Authorization') || '';

  return timingSafeEqualText(auth, `Bearer ${env.BACKEND_TOKEN.trim()}`);
}

// 推送通知点击后会打开 appUrl。只接受 https（或本机调试用的 http://localhost）的“站点地址”，
// 并去掉路径、参数等多余部分，防止 javascript: 之类的地址或带参数的奇怪链接被写进通知。
function safeAppUrl(value) {
  try {
    const u = new URL(String(value || ''));
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) return u.origin;
  } catch {}
  return './';
}

// ===================== 存储布局（v2）=====================
// Durable Object（SQLite 版）单个值（key + value）上限 2 MB。
// 旧版把所有东西塞进同一个 key（data），任务记录和自动回复历史越积越多，
// 超过 2 MB 后所有写入都会失败。现在拆开存，每个值都很小：
//   meta                  订阅、聊天设置、未读消息、AI 设置
//   body:<chatId>:<n>     开了自动回复的聊天的请求内容（已裁剪，按块存）
//   job:<jobId>           AI 任务的状态与回复
//   jobreq:<jobId>:<n>    AI 任务的请求内容（按块存，任务结束就删除）
// 旧版的 data 会在第一次访问时自动迁移。
const STORAGE_CHUNK_CHARS = 400000; // 每块字符数，远低于 2 MB（中文按 3 字节算也只有约 1.2 MB）
// 非聊天类的后台任务（相遇 / 番外）：生成完成后只留在任务里等 App 取回，不写入未读聊天消息，通知也不带正文。
const JOB_KINDS = ['offline', 'extra'];
const JOB_RATE_PER_MINUTE = 30; // 每分钟最多创建的 AI 任务数
const MAX_REQUEST_BYTES = 8 * 1024 * 1024; // 单个请求体上限
const MAX_JOBS = 100; // 最多保留的 AI 任务记录
const JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 任务记录保留时间
const MAX_PENDING_MESSAGES = 100; // 未读消息最多条数
const MAX_PENDING_CHARS = 600000; // 未读消息总字数上限
const AUTO_REPLY_MAX_MESSAGES = 80; // 自动回复保留的非 system 消息条数
const AUTO_REPLY_MAX_CHARS = 400000; // 自动回复请求内容总字数上限

const PHONE_POLL_MS = 60000;
const PHONE_FRESH_MS = 30 * 60000;
const PHONE_MIN_GAP = 10 * 60000;

function emptyMeta() {
  return {
    v: 2,
    subscriptions: [],
    chats: {},
    proactive: {},
    pendingMessages: [],
    aiConfig: null,
    proactiveAiConfig: null, // 主动消息专用的 AI 设置（可选；没有就用 aiConfig）
    proactiveStatus: {}, // 每个聊天最近一次主动消息的结果（排查用，不含密钥）
    jobs: {}
  };
}

function normalizeMeta(meta) {
  const base = emptyMeta();
  const result = { ...base, ...(meta || {}) };
  result.subscriptions = Array.isArray(result.subscriptions) ? result.subscriptions : [];
  result.chats = result.chats && typeof result.chats === 'object' ? result.chats : {};
  result.proactive = result.proactive && typeof result.proactive === 'object' ? result.proactive : {};
  result.pendingMessages = Array.isArray(result.pendingMessages) ? result.pendingMessages : [];
  result.jobs = result.jobs && typeof result.jobs === 'object' ? result.jobs : {};
  return result;
}

function subscriptionEndpoint(item) {
  return item?.subscription?.endpoint || item?.endpoint || '';
}

function bodyKey(chatId) {
  return `body:${String(chatId).slice(0, 300)}`;
}

function jobKey(jobId) {
  return `job:${jobId}`;
}

function jobRequestKey(jobId) {
  return `jobreq:${jobId}`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 限制未读消息的条数和总量，只丢最旧的。
function limitPendingMessages(list) {
  let messages = (Array.isArray(list) ? list : []).slice(-MAX_PENDING_MESSAGES);
  while (messages.length > 1 && JSON.stringify(messages).length > MAX_PENDING_CHARS) {
    messages = messages.slice(1);
  }
  return messages;
}

// 裁剪自动回复要保存的请求内容：
// 1. 图片只在当次对话需要，主动消息用不到，换成文字占位，避免体积暴增；
// 2. 所有 system 消息都保留（人设、世界书、CoT 指令等），其余只留最近的若干条；
// 3. 仍然太大时继续丢掉最旧的对话，至少保留最后几条。
function trimAutoReplyBody(body) {
  if (!body || !Array.isArray(body.messages)) return body;

  let messages = body.messages.map(message => {
    if (message && Array.isArray(message.content)) {
      return {
        ...message,
        content: message.content.map(part =>
          part && part.type === 'image_url' ? { type: 'text', text: '[图片已省略]' } : part
        )
      };
    }
    return message;
  });

  const keep = new Set();
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'system') {
      keep.add(i);
    } else if (kept < AUTO_REPLY_MAX_MESSAGES) {
      keep.add(i);
      kept++;
    }
  }
  messages = messages.filter((_, index) => keep.has(index));

  const conversationCount = () => messages.filter(message => message?.role !== 'system').length;
  while (JSON.stringify(messages).length > AUTO_REPLY_MAX_CHARS && conversationCount() > 4) {
    messages.splice(messages.findIndex(message => message?.role !== 'system'), 1);
  }

  // 对话部分不要以 assistant 开头（部分 API 要求第一条是 user）。
  const first = messages.findIndex(message => message?.role !== 'system');
  if (first !== -1 && messages[first]?.role === 'assistant' && conversationCount() > 1) {
    messages.splice(first, 1);
  }

  return { ...body, messages };
}

// ===== 安静时段 =====
// qh = { enabled, start:'HH:MM', end:'HH:MM', timezone:'Asia/Shanghai' }；start > end 表示跨天。
function quietMinutes(text, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || ''));
  if (!m) return fallback;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : fallback;
}

// 返回 { start, end, tz }；未启用或设置无效时返回 null（无效时区视为 UTC）。
function parseQuietHours(qh) {
  if (!qh || !qh.enabled) return null;
  const start = quietMinutes(qh.start, 0);
  const end = quietMinutes(qh.end, 480);
  if (start === end) return null;
  let tz = typeof qh.timezone === 'string' && qh.timezone ? qh.timezone : 'UTC';
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); } catch { tz = 'UTC'; }
  return { start, end, tz };
}

function localMinutes(tz, t) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(t));
  return Number(parts.find(p => p.type === 'hour').value) * 60 + Number(parts.find(p => p.type === 'minute').value);
}

function isQuietAt(qh, t) {
  const q = parseQuietHours(qh);
  if (!q) return false;
  const m = localMinutes(q.tz, t);
  return q.start < q.end ? (m >= q.start && m < q.end) : (m >= q.start || m < q.end);
}

// 若 t 落在安静时段内，返回该时段结束的时间；否则原样返回 t。
function skipQuiet(qh, t) {
  const q = parseQuietHours(qh);
  if (!q || !isQuietAt(qh, t)) return t;
  const m = localMinutes(q.tz, t);
  const remain = ((q.end - m) + 1440) % 1440 || 1440;
  return t - (t % 60000) + remain * 60000;
}

// 安静时段结束后不要整点马上发：在时段结束后再随机等 5~90 分钟（按「聊天 ID + 时段结束时间」算，不存状态，重复计算结果一致）。
function quietResumeOffsetMs(chatId, endAt) {
  const unit = autoReplyJitterFactor(`quiet:${chatId}`, endAt) - 0.5; // 0 ~ 1
  return Math.round((5 + unit * 85) * 60 * 1000);
}

// 这个聊天下一次主动消息的时间（已考虑安静时段）。
// - 到点时刻落在安静时段里，或到点了但现在还在安静时段里：顺延到时段结束 + 随机延迟。
// - 否则就是原来的到点时刻（已过期的会马上触发）。
function autoReplyNextAt(chatId, chat, now = Date.now()) {
  const qh = (chat.autoReply || {}).quietHours;
  const at = autoReplyDueAt(chatId, chat, now);
  let base;
  if (isQuietAt(qh, at)) base = at;
  else if (at <= now && isQuietAt(qh, now)) base = now;
  else return at;
  const end = skipQuiet(qh, base);
  let next = end + quietResumeOffsetMs(chatId, end);
  if (isQuietAt(qh, next)) next = skipQuiet(qh, next); // 极端情况：随机后又落进下一个安静时段
  return next;
}

// 下一次 alarm 的时间；没有需要排程的聊天时返回 null。
function computeNextAlarm(meta, now = Date.now()) {
  let next = 0;
  for (const [chatId, chat] of Object.entries(meta.chats || {})) {
    const ar = chat.autoReply;
    if (!ar || !ar.enabled || !(chat.bodyParts > 0)) continue;
    // 落在安静时段内就顺延到时段结束后再随机等一会儿
    const at = autoReplyNextAt(chatId, chat, now);
    if (!next || at < next) next = at;
  }
  const pb = meta.phoneBg;
  if (pb && pb.url && pb.token && pb.chats && Object.keys(pb.chats).some(id => meta.chats?.[id]?.bodyParts > 0)) {
    const at = Math.max(now + 1000, (pb.lastPoll || 0) + PHONE_POLL_MS);
    if (!next || at < next) next = at;
  }
  return next || null;
}

// 返回给 App 查询的任务信息：不含请求内容和 API Key。
function publicJob(job) {
  return {
    jobId: job.jobId,
    status: job.status,
    error: job.error,
    response: job.response,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    chatId: job.chatId,
    chatType: job.chatType,
    kind: job.kind || ''
  };
}

export class BackgroundBackend {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  // ---------- 大对象：按块存取，避免单个值超过 2 MB ----------

  async putBig(key, value) {
    const text = JSON.stringify(value === undefined ? null : value);
    const entries = {};
    let parts = 0;
    let start = 0;
    do {
      let end = Math.min(text.length, start + STORAGE_CHUNK_CHARS);
      // 不要把一个 emoji（代理对）切成两半。
      if (end < text.length) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end++;
      }
      entries[`${key}:${parts}`] = text.slice(start, end);
      parts++;
      start = end;
    } while (start < text.length);
    await this.state.storage.put(entries);
    return parts;
  }

  async getBig(key, parts) {
    if (!(parts > 0)) return null;
    const keys = Array.from({ length: parts }, (_, index) => `${key}:${index}`);
    const stored = await this.state.storage.get(keys);
    let text = '';
    for (const part of keys) {
      const piece = stored.get(part);
      if (typeof piece !== 'string') throw new Error(`存储数据不完整：${part}`);
      text += piece;
    }
    return JSON.parse(text);
  }

  async deleteBig(key, parts) {
    if (!(parts > 0)) return;
    const keys = Array.from({ length: parts }, (_, index) => `${key}:${index}`);
    await this.state.storage.delete(keys);
  }

  // ---------- meta ----------

  async loadMeta() {
    const stored = await this.state.storage.get('meta');
    if (stored) {
      const meta = normalizeMeta(stored);
      meta.aiConfig = await openConfig(this.env, meta.aiConfig);
      meta.proactiveAiConfig = await openConfig(this.env, meta.proactiveAiConfig);
      if (meta.phoneBg && typeof meta.phoneBg === 'object') meta.phoneBg = { ...meta.phoneBg, token: (await openSecret(this.env, meta.phoneBg.token)).value };
      return meta;
    }
    const legacy = await this.state.storage.get('data');
    if (legacy) return this.migrateLegacy(legacy);
    return emptyMeta();
  }

  async saveMeta(meta) {
    // 存储时加密 API Key；内存里的 meta 保持明文，调用方照常使用。
    const toStore = { ...meta };
    toStore.aiConfig = await sealConfig(this.env, meta.aiConfig);
    toStore.proactiveAiConfig = await sealConfig(this.env, meta.proactiveAiConfig);
    delete toStore.aiConfig?.keyUnreadable;
    delete toStore.proactiveAiConfig?.keyUnreadable;
    if (meta.phoneBg && typeof meta.phoneBg === 'object') toStore.phoneBg = { ...meta.phoneBg, token: await sealSecret(this.env, meta.phoneBg.token) };
    await this.state.storage.put('meta', toStore);
  }

  // 把旧版单个 data 拆成新布局。可重复执行：最后才写 meta 并删除 data。
  async migrateLegacy(legacy) {
    const meta = emptyMeta();
    meta.subscriptions = Array.isArray(legacy.subscriptions) ? legacy.subscriptions : [];
    meta.proactive = legacy.proactive || {};
    meta.aiConfig = legacy.aiConfig || null;
    meta.pendingMessages = limitPendingMessages(legacy.pendingMessages);

    for (const [chatId, chat] of Object.entries(legacy.chats || {})) {
      const { requestBody, ...rest } = chat || {};
      meta.chats[chatId] = { ...rest, bodyParts: 0, bodyRev: 0 };
      if (requestBody && rest.autoReply?.enabled) {
        meta.chats[chatId].bodyParts = await this.putBig(bodyKey(chatId), trimAutoReplyBody(requestBody));
      }
    }

    const jobs = Object.entries(legacy.aiJobs || {})
      .sort((a, b) => Number(b[1]?.createdAt || 0) - Number(a[1]?.createdAt || 0))
      .slice(0, MAX_JOBS);
    for (const [jobId, job] of jobs) {
      const { requestBody, ...rest } = job || {};
      rest.jobId = rest.jobId || jobId;
      rest.reqParts = 0;
      if (rest.status === 'queued' || rest.status === 'processing') {
        // 还没处理完的任务保留请求内容，让队列继续完成。
        rest.reqParts = await this.putBig(jobRequestKey(jobId), requestBody || {});
      } else {
        // 已结束的任务不再需要请求内容和 API Key。
        delete rest.aiConfig;
      }
      await this.state.storage.put(jobKey(jobId), rest);
      meta.jobs[jobId] = Number(rest.createdAt || 0);
    }

    await this.saveMeta(meta);
    await this.state.storage.delete('data');
    return meta;
  }

  // 删除过期或超出数量的任务记录（连同请求内容）。
  async pruneJobs(meta, keepRoom = 1) {
    const now = Date.now();
    const entries = Object.entries(meta.jobs).sort((a, b) => b[1] - a[1]);
    const removeIds = [];
    entries.forEach(([jobId, createdAt], index) => {
      if (now - createdAt > JOB_TTL_MS || index >= MAX_JOBS - keepRoom) removeIds.push(jobId);
    });
    for (const jobId of removeIds) {
      const job = await this.state.storage.get(jobKey(jobId));
      await this.deleteBig(jobRequestKey(jobId), job?.reqParts || 0);
      await this.state.storage.delete(jobKey(jobId));
      delete meta.jobs[jobId];
    }
  }

  // 依次发送一批通知；返回被判定失效、应从订阅里移除的 endpoint。
  async pushAll(subscriptions, payloads, stats = null) {
    let current = subscriptions || [];
    for (let index = 0; index < payloads.length; index++) {
      if (index > 0) await sleep(350);
      current = await sendToAll(this.env, current, payloads[index], stats);
    }
    const kept = new Set(current.map(subscriptionEndpoint));
    return new Set((subscriptions || []).map(subscriptionEndpoint).filter(endpoint => !kept.has(endpoint)));
  }

  // 发送通知期间别的请求可能已改过订阅，所以重新读取后只删除失效的那几条。
  async removeSubscriptions(removed) {
    if (!removed || !removed.size) return;
    const meta = await this.loadMeta();
    const before = meta.subscriptions.length;
    meta.subscriptions = meta.subscriptions.filter(item => !removed.has(subscriptionEndpoint(item)));
    if (meta.subscriptions.length !== before) await this.saveMeta(meta);
  }

  async setAlarmIfChanged(timestamp) {
    const currentAlarm = await this.state.storage.getAlarm();
    if (timestamp == null) {
      if (currentAlarm !== null) await this.state.storage.deleteAlarm();
      return;
    }
    if (currentAlarm !== timestamp) {
      await this.state.storage.setAlarm(timestamp);
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/__internal/jobs/create' && request.method === 'POST') {
      const body = await request.json();
      if (await this.state.storage.get(jobKey(body.jobId))) return json({ ok: true, existing: true });
      const meta = await this.loadMeta();
      // 简单限流：每分钟最多创建 JOB_RATE_PER_MINUTE 个 AI 任务，防止 Token 泄露后被疯狂刷任务。
      const recentJobs = Object.values(meta.jobs || {}).filter(t => Date.now() - Number(t) < 60000).length;
      if (recentJobs >= JOB_RATE_PER_MINUTE) return json({ error: '请求太频繁，请稍后再试' }, 429);
      await this.pruneJobs(meta);
      const reqParts = await this.putBig(jobRequestKey(body.jobId), body.requestBody || {});
      const createdAt = Date.now();
      await this.state.storage.put(jobKey(body.jobId), {
        jobId: body.jobId, status: 'queued', createdAt, aiConfig: await sealConfig(this.env, body.aiConfig), reqParts,
        chatId: body.chatId || '', chatType: body.chatType || 'private',
        chatName: String(body.chatName || meta.chats?.[body.chatId]?.remarkName || meta.chats?.[body.chatId]?.realName || '').slice(0, 120),
        chatStatusRegex: String(body.chatStatusRegex || meta.chats?.[body.chatId]?.statusRegex || '').slice(0, 500),
        kind: JOB_KINDS.includes(body.kind) ? body.kind : '',
        appUrl: safeAppUrl(body.appUrl)
      });
      meta.jobs[body.jobId] = createdAt;
      await this.saveMeta(meta);
      return json({ ok: true });
    }

    if (url.pathname === '/__internal/jobs/read' && request.method === 'GET') {
      const job = await this.state.storage.get(jobKey(url.searchParams.get('jobId')));
      return job ? json({ ok: true, job: publicJob(job) }) : json({ error: 'Job not found' }, 404);
    }

    if (url.pathname === '/__internal/jobs/claim' && request.method === 'POST') {
      const body = await request.json();
      const job = await this.state.storage.get(jobKey(body.jobId));
      if (!job || (job.status !== 'queued' && !(job.status === 'processing' && Date.now() - Number(job.startedAt || 0) > 14 * 60 * 1000))) return json({ ok: false });
      const requestBody = (await this.getBig(jobRequestKey(body.jobId), job.reqParts)) || {};
      job.status = 'processing';
      job.startedAt = Date.now();
      await this.state.storage.put(jobKey(body.jobId), job);
      return json({ ok: true, job: { ...job, aiConfig: await openConfig(this.env, job.aiConfig), requestBody } });
    }

    if (url.pathname === '/__internal/jobs/requeue' && request.method === 'POST') {
      const body = await request.json();
      const job = await this.state.storage.get(jobKey(body.jobId));
      if (job?.status === 'processing') {
        job.status = 'queued';
        delete job.startedAt;
        await this.state.storage.put(jobKey(body.jobId), job);
      }
      return json({ ok: true });
    }

    if (url.pathname === '/__internal/jobs/complete' && request.method === 'POST') {
      const body = await request.json();
      const job = await this.state.storage.get(jobKey(body.jobId));
      if (!job) return json({ error: 'Job not found' }, 404);
      // 用户已取消：丢弃结果，不保存回复、不推送通知。
      if (job.status === 'cancelled') return json({ ok: true, cancelled: true });
      // 重复完成（重试等）：已有结果就不再保存/推送第二次。
      if (job.status === 'completed' || job.status === 'failed') return json({ ok: true, duplicate: true });
      const requestParts = job.reqParts || 0;
      job.status = body.error ? 'failed' : 'completed';
      job.updatedAt = Date.now();
      // 任务结束后请求内容和 API Key 都不再需要，立刻清掉（先记下明文 Key，只用来给错误信息脱敏）。
      const jobPlainKey = body.error ? (await openConfig(this.env, job.aiConfig))?.key : '';
      delete job.aiConfig;
      job.reqParts = 0;
      if (body.error) job.error = String(body.error).slice(0, 1500);
      else job.response = body.response;
      await this.state.storage.put(jobKey(body.jobId), job);
      await this.deleteBig(jobRequestKey(body.jobId), requestParts);

      if (body.error) {
        // 后台回复失败：用户可能已经切走了，推一条提醒，不然只会一直等不到回复。
        try {
          const meta = await this.loadMeta();
          const name = job.chatName || meta.chats?.[job.chatId]?.remarkName || meta.chats?.[job.chatId]?.realName || '新消息';
          const removed = await this.pushAll(meta.subscriptions, [{
            title: name,
            body: `回复失败：${shortReason(body.error, jobPlainKey)}。点开重试`,
            tag: `uwu-err-${job.jobId || body.jobId}`,
            kind: 'error',
            url: safeAppUrl(job.appUrl),
            chatId: job.chatId, chatType: job.chatType
          }]);
          await this.removeSubscriptions(removed);
        } catch (error) {
          console.warn('[BackgroundBackend] 发送回复失败提醒出错', error);
        }
      }

      const content = body.error ? '' : body.response?.choices?.[0]?.message?.content;
      if (content && JOB_KINDS.includes(job.kind)) {
        // 相遇 / 番外：回复留在任务里，由 App 回来后按 jobId 取；只发一条不含正文的提醒。
        try {
          const meta = await this.loadMeta();
          const name = job.chatName || meta.chats?.[job.chatId]?.remarkName || meta.chats?.[job.chatId]?.realName || 'UwU';
          const removed = await this.pushAll(meta.subscriptions, [{
            title: name,
            body: job.kind === 'offline' ? '相遇的故事写好了，点开继续' : '番外生成好了，点开查看',
            tag: `uwu-${job.kind}-${job.jobId || body.jobId}`,
            kind: job.kind,
            url: safeAppUrl(job.appUrl),
            chatId: job.chatId, chatType: job.chatType
          }]);
          await this.removeSubscriptions(removed);
        } catch (error) {
          console.warn('[BackgroundBackend] 发送相遇/番外完成提醒出错', error);
        }
      } else if (content) {
        // 先保存回复再发 Push，这样从通知点进 App 时可以马上拉到这条消息。
        const meta = await this.loadMeta();
        meta.pendingMessages.push({ id: body.jobId, chatId: job.chatId, chatType: job.chatType,
          role: 'assistant', content: String(content), timestamp: job.updatedAt });
        meta.pendingMessages = limitPendingMessages(meta.pendingMessages);

        // 把这次回复补进后台保存的对话里
        const chat = meta.chats?.[job.chatId];
        if (chat && chat.bodyParts > 0) {
          try {
            const next = appendReplyToBody(await this.getBig(bodyKey(job.chatId), chat.bodyParts), content);
            if (next) {
              const parts = await this.putBig(bodyKey(job.chatId), trimAutoReplyBody(next));
              if (parts < chat.bodyParts) {
                const keys = Array.from({ length: chat.bodyParts - parts }, (_, i) => `${bodyKey(job.chatId)}:${parts + i}`);
                await this.state.storage.delete(keys);
              }
              chat.bodyParts = parts;
              chat.bodyRev = (chat.bodyRev || 0) + 1;
            }
          } catch (error) {
            console.warn('[BackgroundBackend] 补存回复失败', job.chatId, error);
          }
        }
        await this.saveMeta(meta);

        const notificationMessages = splitNotificationMessages(content, job.chatStatusRegex || meta.chats?.[job.chatId]?.statusRegex || '');
        const title = job.chatName || meta.chats?.[job.chatId]?.remarkName || meta.chats?.[job.chatId]?.realName || '新消息';
        const removed = await this.pushAll(meta.subscriptions, notificationMessages.map((text, index) => ({
          title,
          body: text,
          tag: `uwu-${job.jobId || body.jobId}-${index}`,
          url: safeAppUrl(job.appUrl),
          chatId: job.chatId, chatType: job.chatType
        })));
        await this.removeSubscriptions(removed);
      }
      return json({ ok: true });
    }

    if (url.pathname === '/__internal/jobs/cancel' && request.method === 'POST') {
      const body = await request.json();
      const meta = await this.loadMeta();
      const job = await this.state.storage.get(jobKey(body.jobId));
      const reqParts = job?.reqParts || 0;
      // 任务可能还没送达（留下已取消标记），也可能排队中/处理中/已完成但 App 还没拿到。
      const next = { ...(job || {}), jobId: body.jobId, status: 'cancelled', updatedAt: Date.now(), reqParts: 0 };
      delete next.aiConfig;
      delete next.response;
      await this.state.storage.put(jobKey(body.jobId), next);
      if (reqParts) await this.deleteBig(jobRequestKey(body.jobId), reqParts);
      meta.jobs[body.jobId] = meta.jobs[body.jobId] || next.updatedAt;
      const remaining = meta.pendingMessages.filter(item => item.id !== body.jobId);
      if (remaining.length !== meta.pendingMessages.length) meta.pendingMessages = remaining;
      await this.saveMeta(meta);
      return json({ ok: true });
    }

    if (url.pathname === '/__internal/jobs/ack' && request.method === 'POST') {
      const body = await request.json();
      const meta = await this.loadMeta();
      const remainingMessages = meta.pendingMessages.filter(item => item.id !== body.jobId);
      if (remainingMessages.length !== meta.pendingMessages.length) {
        meta.pendingMessages = remainingMessages;
        await this.saveMeta(meta);
      }
      // App 已经拿到回复，任务里的回复内容不用再留着，只保留状态。
      const job = await this.state.storage.get(jobKey(body.jobId));
      if (job && job.response !== undefined) {
        delete job.response;
        await this.state.storage.put(jobKey(body.jobId), job);
      }
      return json({ ok: true });
    }

    if (
      url.pathname === '/v1/push/register' &&
      request.method === 'POST'
    ) {
      const body = await request.json();
      const meta = await this.loadMeta();

      meta.subscriptions = meta.subscriptions
        .filter(
          item =>
            subscriptionEndpoint(item) !==
            body.subscription?.endpoint
        );

      if (body.subscription) {
        meta.subscriptions.push({
          subscription: body.subscription,
          appUrl: safeAppUrl(body.appUrl),
          timezone: body.timezone || 'UTC'
        });
      }

      await this.saveMeta(meta);

      return json({ ok: true });
    }

    if (
      url.pathname === '/v1/messages/pull' &&
      request.method === 'GET'
    ) {
      const meta = await this.loadMeta();

      return json({
        ok: true,
        messages: meta.pendingMessages
      });
    }

    // 主动消息状态：给 UwU 的「测试后台」显示，排查为什么没收到。不返回任何密钥。
    if (url.pathname === '/v1/status' && request.method === 'GET') {
      const meta = await this.loadMeta();
      const now = Date.now();
      const pa = meta.proactiveAiConfig?.url && meta.proactiveAiConfig?.key && meta.proactiveAiConfig?.model ? meta.proactiveAiConfig : null;
      const chats = Object.entries(meta.chats || {})
        .filter(([, chat]) => chat?.autoReply?.enabled)
        .map(([chatId, chat]) => {
          const ar = chat.autoReply;
          const st = (meta.proactiveStatus && meta.proactiveStatus[chatId]) || {};
          const dueAt = autoReplyNextAt(chatId, chat, now);
          return {
            chatId, name: chat.remarkName || chat.realName || chatId,
            intervalMin: Math.round(autoReplyIntervalMs(ar.interval) / 60000),
            hasChatBody: (chat.bodyParts || 0) > 0,
            quietNow: isQuietAt(ar.quietHours, now),
            nextDueAt: dueAt,
            lastRunAt: st.lastRunAt || 0, lastOkAt: st.lastOkAt || 0, lastError: st.lastError || null,
            lastNotifiedCount: (st.lastNotified || []).length, lastNotified: st.lastNotified || []
          };
        });
      return json({
        ok: true, now,
        alarmAt: (await this.state.storage.getAlarm()) || null,
        subscriptions: (meta.subscriptions || []).length,
        aiModel: meta.aiConfig?.model || '',
        proactiveModel: (pa || meta.aiConfig || {}).model || '',
        usingProactiveApi: !!pa,
        jobKinds: JOB_KINDS,
        chats
      });
    }

    if (url.pathname === '/v1/messages/ack' && request.method === 'POST') {
      const body = await request.json();
      const ids = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
      if (ids.size) {
        const meta = await this.loadMeta();
        const remainingMessages = meta.pendingMessages.filter(item => !ids.has(String(item.id)));
        if (remainingMessages.length !== meta.pendingMessages.length) {
          meta.pendingMessages = remainingMessages;
          await this.saveMeta(meta);
        }
      }
      return json({ ok: true });
    }

    if (
      url.pathname === '/v1/push/test' &&
      request.method === 'POST'
    ) {
      const body = await request.json();
      const meta = await this.loadMeta();
      if (!meta.subscriptions.length) return json({ error: '这台设备还没有注册后台通知' }, 400);
      const pushStats = { sent: 0, failed: 0, errors: [] };
      const removed = await this.pushAll(
        meta.subscriptions,
        [{
          title: body.title || '后台通知',
          body: body.body || '后台通知测试成功',
          url: body.url || './'
        }],
        pushStats
      );
      await this.removeSubscriptions(removed);

      if (!pushStats.sent) return json({
        error: `推送发送失败（失败数：${pushStats.failed}）`,
        failures: pushStats.errors.slice(0, 5)
      }, 502);

      return json({ ok: true, sent: pushStats.sent, subscriptions: meta.subscriptions.length - removed.size });
    }

    // 保存当前应用中的 AI API 设置。
    if (
      url.pathname === '/v1/ai/config' &&
      request.method === 'POST'
    ) {
      const body = await request.json();
      const meta = await this.loadMeta();
      const ai = body.aiConfig || {};

      if (
        !ai.url ||
        !ai.key ||
        !ai.model
      ) {
        return json(
          {
            error:
              'AI API 配置不完整，请先设置 API 地址、密钥和模型'
          },
          400
        );
      }

      const cfgUrlProblem = checkAiUrl(ai.url);
      if (cfgUrlProblem) return json({ error: cfgUrlProblem }, 400);

      const nextAiConfig = {
        provider: String(
          ai.provider || 'newapi'
        ),
        url: String(ai.url).trim(),
        key: String(ai.key).trim(),
        model: String(ai.model).trim(),
        stream: !!ai.stream
      };

      let configChanged = false;
      if (JSON.stringify(meta.aiConfig) !== JSON.stringify(nextAiConfig)) {
        meta.aiConfig = nextAiConfig;
        configChanged = true;
      }

      // 主动消息专用 API：传了完整设置就保存，传 null 就清除（改回用主 API）。
      if ('proactiveAiConfig' in body) {
        const pa = body.proactiveAiConfig;
        let nextProactive = null;
        if (pa && pa.url && pa.key && pa.model) {
          const paProblem = checkAiUrl(pa.url);
          if (paProblem) return json({ error: paProblem }, 400);
          nextProactive = {
            provider: String(pa.provider || 'newapi'),
            url: String(pa.url).trim(),
            key: String(pa.key).trim(),
            model: String(pa.model).trim(),
            stream: !!pa.stream
          };
        }
        if (JSON.stringify(meta.proactiveAiConfig || null) !== JSON.stringify(nextProactive)) {
          meta.proactiveAiConfig = nextProactive;
          configChanged = true;
        }
      }

      if (configChanged) await this.saveMeta(meta);

      return json({
        ok: true,
        synced: true
      });
    }

    if (
      url.pathname === '/v1/sync' &&
      request.method === 'POST'
    ) {
      const body = await request.json();
      const meta = await this.loadMeta();
      let metaChanged = false;

      if (
        body.aiConfig?.url &&
        body.aiConfig?.key &&
        body.aiConfig?.model &&
        !checkAiUrl(body.aiConfig.url)
      ) {
        const nextAiConfig = {
          provider: String(
            body.aiConfig.provider || 'newapi'
          ),
          url: String(body.aiConfig.url).trim(),
          key: String(body.aiConfig.key).trim(),
          model: String(body.aiConfig.model).trim(),
          stream: !!body.aiConfig.stream
        };
        if (JSON.stringify(meta.aiConfig) !== JSON.stringify(nextAiConfig)) {
          meta.aiConfig = nextAiConfig;
          metaChanged = true;
        }
      }

      const previousChat = meta.chats[body.chatId] || {};
      const autoReply = body.autoReply || previousChat.autoReply || {
        enabled: false
      };
      const nextChat = {
        chatType:
          body.chatType || 'private',
        realName:
          body.realName || '',
        remarkName:
          body.remarkName || body.realName || '',
        statusRegex:
          String(body.chatStatusRegex || '').slice(0, 500),
        myName:
          body.myName || '用户',
        autoReply,
        lastUserMessageAt: autoReply.enabled
          ? Date.now()
          : Number(previousChat.lastUserMessageAt || 0),
        appUrl:
          safeAppUrl(body.appUrl),
        bodyParts: previousChat.bodyParts || 0,
        bodyRev: previousChat.bodyRev || 0
      };
      // 后台陪伴：未传该字段时沿用之前的值
      const phoneBgOn = body.phoneBg === undefined ? !!previousChat.phoneBg : !!body.phoneBg;
      if (phoneBgOn) nextChat.phoneBg = true;

      // 只有开了 Worker 自动回复的聊天才需要保存请求内容（并裁剪体积）；
      // 普通回复不需要，关闭自动回复时顺便清掉。
      if (autoReply.enabled || phoneBgOn) {
        if (body.requestBody) {
          const parts = await this.putBig(bodyKey(body.chatId), trimAutoReplyBody(body.requestBody));
          if (parts < nextChat.bodyParts) {
            const keys = Array.from({ length: nextChat.bodyParts - parts }, (_, i) => `${bodyKey(body.chatId)}:${parts + i}`);
            await this.state.storage.delete(keys);
          }
          nextChat.bodyParts = parts;
          nextChat.bodyRev = (previousChat.bodyRev || 0) + 1;
        }
      } else if (nextChat.bodyParts > 0) {
        await this.deleteBig(bodyKey(body.chatId), nextChat.bodyParts);
        nextChat.bodyParts = 0;
        nextChat.bodyRev = (previousChat.bodyRev || 0) + 1;
      }

      if (JSON.stringify(previousChat) !== JSON.stringify(nextChat)) {
        meta.chats[body.chatId] = nextChat;
        metaChanged = true;
      }
      if (metaChanged) await this.saveMeta(meta);

      await this.setAlarmIfChanged(computeNextAlarm(meta));

      return json({ ok: true });
    }

    if (
      url.pathname === '/v1/proactive/sync' &&
      request.method === 'POST'
    ) {
      const body = await request.json();
      const meta = await this.loadMeta();

      const proactiveSettings = body.chats || {};
      if (JSON.stringify(meta.proactive || {}) !== JSON.stringify(proactiveSettings)) {
        meta.proactive = proactiveSettings;
        await this.saveMeta(meta);
      }

      return json({ ok: true });
    }

    if (url.pathname === '/v1/phone/sync' && request.method === 'POST') {
      const body = await request.json();
      const meta = await this.loadMeta();
      const chats = body.chats && typeof body.chats === 'object' ? body.chats : {};
      const ids = Object.keys(chats).slice(0, 50);
      if (!ids.length) {
        if (meta.phoneBg) { meta.phoneBg = null; await this.saveMeta(meta); }
        for (const chat of Object.values(meta.chats)) { if (chat.phoneBg) { chat.phoneBg = false; } }
        await this.saveMeta(meta);
        await this.setAlarmIfChanged(computeNextAlarm(meta));
        return json({ ok: true, enabled: false });
      }
      const phoneUrl = String(body.url || '').trim().replace(/\/+$/, '');
      const phoneToken = String(body.token || '').trim();
      const bad = !phoneToken ? '缺少手机状态密钥' : (/^https:\/\//i.test(phoneUrl) ? checkAiUrl(phoneUrl) : '手机状态 Worker 地址必须以 https:// 开头');
      if (bad) return json({ ok: false, error: bad }, 400);
      const prev = meta.phoneBg || {};
      const state = prev.state && typeof prev.state === 'object' ? prev.state : {};
      const nextChats = {};
      for (const id of ids) {
        const c = chats[id] || {};
        nextChats[id] = {
          myName: String(c.myName || '用户').slice(0, 40),
          tz: String(c.tz || 'UTC').slice(0, 60),
          share: c.share || {}, remind: c.remind || {}, apps: c.apps || {}, appList: Array.isArray(c.appList) ? c.appList.slice(0, 40).map(x => String(x).slice(0, 40)) : [],
          quiet: c.quiet || { on: false }, cooldown: Number(c.cooldown) >= 0 ? Number(c.cooldown) : 30,
          awayDelay: Number(c.awayDelay) >= 0 ? Number(c.awayDelay) : 5, lowAt: Number(c.lowAt) > 0 ? Number(c.lowAt) : 20,
          appMin: Number(c.appMin) > 0 ? Number(c.appMin) : 30
        };
      }
      for (const id of Object.keys(state)) if (!nextChats[id]) delete state[id];
      meta.phoneBg = { url: phoneUrl, token: phoneToken, chats: nextChats, state, lastPoll: prev.lastPoll || 0, lastError: '' };
      for (const [id, chat] of Object.entries(meta.chats)) { if (chat.phoneBg && !nextChats[id]) chat.phoneBg = false; }
      // 立刻试连一次，让 UwU 能马上看到结果
      let error = '';
      try { await phoneFetchState(meta.phoneBg); } catch (e) { error = String(e?.message || e).slice(0, 200); }
      meta.phoneBg.lastError = error;
      await this.saveMeta(meta);
      await this.setAlarmIfChanged(computeNextAlarm(meta));
      return json({ ok: !error, error, enabled: true });
    }

    if (url.pathname === '/v1/phone/status' && request.method === 'GET') {
      const meta = await this.loadMeta();
      const pb = meta.phoneBg;
      return json({ ok: true, enabled: !!(pb && pb.url), lastPoll: pb?.lastPoll || 0, lastError: pb?.lastError || '', lastFired: pb?.lastFired || null });
    }

    if (url.pathname === '/v1/backend/disable' && request.method === 'POST') {
      const meta = await this.loadMeta();
      let changed = Object.keys(meta.proactive || {}).length > 0;
      meta.proactive = {};
      if (meta.phoneBg) { meta.phoneBg = null; changed = true; }
      for (const [chatId, chat] of Object.entries(meta.chats)) {
        if (chat.phoneBg) { delete chat.phoneBg; changed = true; }
        if (chat.autoReply?.enabled || chat.bodyParts > 0) changed = true;
        if (chat.autoReply) chat.autoReply.enabled = false;
        if (chat.bodyParts > 0) {
          await this.deleteBig(bodyKey(chatId), chat.bodyParts);
          chat.bodyParts = 0;
          chat.bodyRev = (chat.bodyRev || 0) + 1;
        }
      }
      if (changed) await this.saveMeta(meta);
      await this.setAlarmIfChanged(null);
      return json({ ok: true, stopped: true });
    }

    if (
      url.pathname === '/v1/ai' &&
      request.method === 'POST'
    ) {
      const body = await request.json();
      const meta = await this.loadMeta();

      // 每次请求都同步最新的 API 设置，支持用户随时切换 API。
      if (
        body.aiConfig?.url &&
        body.aiConfig?.key &&
        body.aiConfig?.model
      ) {
        meta.aiConfig = {
          provider: String(
            body.aiConfig.provider ||
              'newapi'
          ),
          url: String(
            body.aiConfig.url
          ).trim(),
          key: String(
            body.aiConfig.key
          ).trim(),
          model: String(
            body.aiConfig.model
          ).trim(),
          stream: !!body.aiConfig.stream
        };

        await this.saveMeta(meta);
      }

      if (
        !meta.aiConfig?.url ||
        !meta.aiConfig?.key ||
        !meta.aiConfig?.model
      ) {
        return json(
          {
            error:
              '尚未同步 AI API 设置'
          },
          400
        );
      }

      const response = await callAI(
        meta.aiConfig,
        body.requestBody || {}
      );

      return json({
        response
      });
    }

    return json(
      {
        error: 'Not found'
      },
      404
    );
  }

  // ---------- 手机状态：后台陪伴 ----------
  // 轮询手机状态 Worker 的 /state，按 UwU 同步过来的规则判断要不要让角色主动开口。
  async phoneTick(now) {
    const meta0 = await this.loadMeta();
    const pb0 = meta0.phoneBg;
    if (!pb0 || !pb0.url || !pb0.token) return;
    const ids = Object.keys(pb0.chats || {}).filter(id => meta0.chats[id] && meta0.chats[id].bodyParts > 0);
    if (!ids.length) return;
    if (now - (pb0.lastPoll || 0) < PHONE_POLL_MS - 5000) return;

    let st = null;
    let pollError = '';
    try { st = await phoneFetchState(pb0); } catch (e) { pollError = String(e?.message || e).slice(0, 200); }

    const stateNew = JSON.parse(JSON.stringify(pb0.state || {}));
    const results = [];
    if (st) {
      for (const chatId of ids) {
        const c = pb0.chats[chatId];
        const chat = meta0.chats[chatId];
        const S = stateNew[chatId] || (stateNew[chatId] = {});
        if (S.seen === undefined) { S.seen = st.seq || 0; continue; }
        let appHost = '';
        try { appHost = new URL(chat.appUrl).hostname; } catch { /* 没记到网址就只按名字认 */ }
        const pick = phonePick({ ...c, appHost }, S, st, now);
        if (!pick) continue;
        S.lastProactive = now;
        if (pick.kind === 'app') S.lastApp = now;
        const result = { chatId, bodyRev: chat.bodyRev || 0, message: null, removed: new Set(), reason: pick.d };
        results.push(result);
        try {
          const ai = (meta0.proactiveAiConfig?.url && meta0.proactiveAiConfig?.key && meta0.proactiveAiConfig?.model) ? meta0.proactiveAiConfig : meta0.aiConfig;
          if (!ai?.url || !ai?.key || !ai?.model) {
            result.error = (ai?.keyUnreadable || meta0.aiConfig?.keyUnreadable) ? KEY_UNREADABLE_MESSAGE : '后台没有 AI API 设置，请在 UwU 保存一次 API 设置';
            continue;
          }
          const body = await this.getBig(bodyKey(chatId), chat.bodyParts);
          if (!body || !Array.isArray(body.messages)) throw new Error('requestBody.messages 格式无效');
          body.stream = false;
          body.model = ai.model;
          const M = c.myName || '用户';
          const snap = phoneDescribe(c, st, now);
          const rc = buildPhoneRecap(chat, body.messages, M);
          const recapPart = rc.lines.length ? `\n最近的聊天记录（从早到晚）：${rc.lines.join(' ｜ ')}` : '';
          const saidPart = rc.said.length ? `\n你已经说过的话（不要再说一遍，也不要换个说法、换个动作重复）：${rc.said.map(x => '“' + x + '”').join('、')}` : '';
          // 屏幕使用时间单独一套要求：查岗（与前台 phone_status.js 一致）
          const screenAsk = `现在由你主动对${M}说话：你刚翻了对方的屏幕使用时间，要查岗。上面的数据只是给你自己看的线索，绝对不要念出来：不列清单、不逐个报 App 和时长、不说总时长，对方自己知道用了多久。只挑一个你最在意的点，开口先给你的反应，情绪和语气完全按你的人设、你们现在的关系和最近的气氛来，这个角色会怎么反应就怎么反应，不用刻意演某种情绪，最多顺口提一个 App 名字，时间用“半天”“那么久”这种口语带过。可以结合这个 App 是干嘛的和现在几点，猜对方刚才在做什么，猜测不要当成事实。最后留一个让对方接得下去的话头，用这个角色自己会用的方式，不要只问“在干嘛”。像发消息一样短，一到三句。标着 UmU 的时间是对方在跟你聊天，Safari 或浏览器里也可能有一部分是，不要当成在看别的网页。不要说眼睛、休息、护眼这类叮嘱；之前像报时间或叮嘱健康的说法都不要沿用。没列出的 App 不要编。`;
          body.messages.push({
            role: 'user',
            content: `[system: 手机状态同步：${M}${pick.d}（${phoneHHMM(c.tz, pick.t)}）。这是刚刚发生的一件新情况，不是${M}发来的聊天消息，不要当成是在回应你上一句话。${recapPart}${saidPart}\n${pick.ev === 'screen' ? screenAsk : `现在由你主动对${M}说话：只针对这件新情况，用自己的口吻自然回应，一两句即可，可以关心、提醒或调侃一下；不要逐项播报数据。`}如果这件事和刚才的话题无关，就直接说这件事，不要继续或复述刚才的话题；如果有关，也要说出新的内容往前推进。你是真的看得到对方的手机状态，如果对方问起你怎么知道，就坦然说是你看到的，不要说是猜的。${snap ? '\n当前手机状态（实时）：\n' + snap : ''}]`
          });
          const response = await callAI(ai, body);
          const text = response?.choices?.[0]?.message?.content || '';
          if (!text) continue;
          body.messages.push({ role: 'assistant', content: text });
          result.newBody = trimAutoReplyBody(body);
          result.message = {
            id: `background_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            chatId,
            chatType: chat.chatType || 'private',
            role: 'assistant',
            content: text,
            timestamp: now
          };
          const parts = splitNotificationMessages(text, chat.statusRegex || '');
          result.removed = await this.pushAll(
            meta0.subscriptions,
            parts.map((t, index) => ({
              title: chat.remarkName || chat.realName || '新消息',
              body: t,
              tag: `uwu-${chatId}-${now}-${index}`,
              chatId,
              chatType: chat.chatType || 'private',
              url: safeAppUrl(chat.appUrl)
            }))
          );
        } catch (error) {
          console.error('[BackgroundBackend] 手机状态主动消息失败', chatId, error);
          result.error = redactSecrets(String(error?.message || error || '未知错误'), (meta0.proactiveAiConfig?.key || meta0.aiConfig?.key)).slice(0, 300);
        }
      }
    }

    const fresh = await this.loadMeta();
    if (!fresh.phoneBg) return;
    fresh.phoneBg.lastPoll = now;
    fresh.phoneBg.lastError = pollError;
    fresh.phoneBg.state = fresh.phoneBg.state && typeof fresh.phoneBg.state === 'object' ? fresh.phoneBg.state : {};
    for (const id of Object.keys(fresh.phoneBg.chats || {})) if (stateNew[id]) fresh.phoneBg.state[id] = stateNew[id];
    const removed = new Set();
    for (const result of results) {
      const freshChat = fresh.chats[result.chatId];
      if (!freshChat) continue;
      if (result.newBody && (freshChat.bodyRev || 0) === result.bodyRev) {
        try {
          const parts = await this.putBig(bodyKey(result.chatId), result.newBody);
          if (parts < (freshChat.bodyParts || 0)) {
            const keys = Array.from({ length: freshChat.bodyParts - parts }, (_, i) => `${bodyKey(result.chatId)}:${parts + i}`);
            await this.state.storage.delete(keys);
          }
          freshChat.bodyParts = parts;
          freshChat.bodyRev = result.bodyRev + 1;
        } catch (error) {
          console.error('[BackgroundBackend] 保存手机状态对话失败', result.chatId, error);
        }
      }
      if (result.message) {
        fresh.pendingMessages.push(result.message);
        fresh.pendingMessages = limitPendingMessages(fresh.pendingMessages);
      }
      fresh.phoneBg.lastFired = { at: now, chatId: result.chatId, reason: result.reason, ok: !!result.message, error: result.error || '' };
      for (const endpoint of result.removed) removed.add(endpoint);
    }
    if (removed.size) fresh.subscriptions = fresh.subscriptions.filter(item => !removed.has(subscriptionEndpoint(item)));
    await this.saveMeta(fresh);
  }

  async alarm() {
    try { await this.phoneTick(Date.now()); } catch (error) { console.error('[BackgroundBackend] 手机状态轮询失败', error); }
    const meta = await this.loadMeta();
    const now = Date.now();
    // 每个到期聊天的处理结果。AI 调用和推送要等很久，期间别的请求可能已改过 meta，
    // 所以结果先收集起来，最后重新读取 meta 再合并，避免用旧数据覆盖新数据。
    const results = [];

    for (
      const [chatId, chat] of Object.entries(
        meta.chats
      )
    ) {
      const ar = chat.autoReply;

      if (
        !ar ||
        !ar.enabled ||
        !(chat.bodyParts > 0)
      ) {
        continue;
      }

      const dueAt = autoReplyNextAt(chatId, chat, now);

      if (dueAt > now) continue;

      // 安静时段：不调用 AI、不推送、不更新触发时间，等时段结束后由 computeNextAlarm 重新排程。
      if (isQuietAt(ar.quietHours, now)) continue;

      const result = {
        chatId,
        bodyRev: chat.bodyRev || 0,
        newBodyParts: 0,
        message: null,
        removed: new Set()
      };
      results.push(result);

      try {
        // 主动消息优先用专用 API（省主 API 额度），没设置就用主 API。
        const proactiveAi = (meta.proactiveAiConfig?.url && meta.proactiveAiConfig?.key && meta.proactiveAiConfig?.model)
          ? meta.proactiveAiConfig
          : meta.aiConfig;
        if (
          !proactiveAi?.url ||
          !proactiveAi?.key ||
          !proactiveAi?.model
        ) {
          console.warn(
            '[BackgroundBackend] 未配置 AI API，跳过主动消息'
          );
          result.error = (proactiveAi?.keyUnreadable || meta.aiConfig?.keyUnreadable) ? KEY_UNREADABLE_MESSAGE : '后台没有 AI API 设置，请在 UwU 保存一次 API 设置';
        } else {
          const body = await this.getBig(bodyKey(chatId), chat.bodyParts);

          // 不能 continue：那样会跳过「更新触发时间」和「排下一次 alarm」，
          // 这个聊天就再也不会被排程，主动消息会悄悄停掉。
          // 抛出错误交给下方 catch 记录，然后照常排下一次。
          if (!body || !Array.isArray(body.messages)) {
            throw new Error('requestBody.messages 格式无效，已跳过本次主动消息');
          }

          body.stream = false;
          // 地址、密钥、模型是一组：一律用当前设置里的模型名。
          // 否则换了 API/模型之后，请求里还带着上次聊天时的旧模型名，会被新的服务商拒绝，主动消息就悄悄失败。
          body.model = proactiveAi.model;

          body.messages.push({
            role: 'user',
            content: buildProactiveNotice(chat, body.messages, now)
          });

          const response = await callAI(proactiveAi, body);

          const text =
            response
              ?.choices?.[0]
              ?.message
              ?.content || '';

          if (text) {
            body.messages.push({
              role: 'assistant',
              content: text
            });

            // 保存裁剪后的对话，历史不会无限变长。
            result.newBody = trimAutoReplyBody(body);

            result.message = {
              id:
                `background_${Date.now()}_${Math.random()
                  .toString(36)
                  .slice(2, 8)}`,
              chatId,
              chatType:
                chat.chatType ||
                'private',
              role: 'assistant',
              content: text,
              timestamp: now
            };

            const notificationMessages = splitNotificationMessages(text, chat.statusRegex || '');
            result.notified = notificationMessages.map(m => m.slice(0, 30));
            result.removed = await this.pushAll(
              meta.subscriptions,
              notificationMessages.map((notificationText, index) => ({
                title: chat.remarkName || chat.realName || '新消息',
                body: notificationText,
                tag: `uwu-${chatId}-${now}-${index}`,
                chatId,
                chatType: chat.chatType || 'private',
                url: safeAppUrl(chat.appUrl)
              }))
            );
          }
        }
      } catch (error) {
        console.error(
          '[BackgroundBackend] 主动消息失败',
          chatId,
          error
        );
        // 记下失败原因（已脱敏），在 UwU 的「测试后台」里能看到，不用再猜。
        result.error = redactSecrets(String(error?.message || error || '未知错误'), (meta.proactiveAiConfig?.key || meta.aiConfig?.key)).slice(0, 400);
      }
    }

    if (results.length) {
      const fresh = await this.loadMeta();
      let changed = false;
      const removed = new Set();

      for (const result of results) {
        const freshChat = fresh.chats[result.chatId];
        if (!freshChat) continue;

        // 保存对话内容。若期间用户又同步过（bodyRev 变了），以用户最新的为准，不覆盖。
        if (result.newBody && (freshChat.bodyRev || 0) === result.bodyRev && freshChat.autoReply?.enabled) {
          try {
            const parts = await this.putBig(bodyKey(result.chatId), result.newBody);
            if (parts < (freshChat.bodyParts || 0)) {
              const keys = Array.from({ length: freshChat.bodyParts - parts }, (_, i) => `${bodyKey(result.chatId)}:${parts + i}`);
              await this.state.storage.delete(keys);
            }
            freshChat.bodyParts = parts;
            freshChat.bodyRev = result.bodyRev + 1;
          } catch (error) {
            console.error('[BackgroundBackend] 保存主动消息对话失败', result.chatId, error);
          }
        }

        if (freshChat.autoReply) freshChat.autoReply.lastTriggerTime = now;
        {
          const prev = (fresh.proactiveStatus && fresh.proactiveStatus[result.chatId]) || {};
          // 失败提醒：一连串失败只在开头提醒一次，之后每 12 小时最多再提醒一次，避免刷屏。
          let errorNotifiedAt = prev.errorNotifiedAt || 0;
          if (result.error) {
            const streakStart = !prev.lastError;
            if (streakStart || now - errorNotifiedAt > ERROR_NOTIFY_INTERVAL_MS) {
              try {
                const name = freshChat.remarkName || freshChat.realName || '角色';
                const gone = await this.pushAll(fresh.subscriptions, [{
                  title: 'UwU 后台提醒',
                  body: `「${name}」的主动消息没发出去：${shortReason(result.error, '')}。点开检查 API 设置`,
                  tag: `uwu-err-${result.chatId}`,
                  kind: 'error',
                  chatId: result.chatId,
                  chatType: freshChat.chatType || 'private',
                  url: safeAppUrl(freshChat.appUrl)
                }]);
                for (const endpoint of gone) removed.add(endpoint);
                errorNotifiedAt = now;
              } catch (error) {
                console.warn('[BackgroundBackend] 发送失败提醒出错', error);
              }
            }
          } else if (result.message) {
            errorNotifiedAt = 0;
          }
          if (!fresh.proactiveStatus || typeof fresh.proactiveStatus !== 'object') fresh.proactiveStatus = {};
          fresh.proactiveStatus[result.chatId] = {
            lastRunAt: now,
            lastOkAt: result.message ? now : (prev.lastOkAt || 0),
            lastError: result.error ? { at: now, message: result.error } : (result.message ? null : (prev.lastError || null)),
            lastNotified: result.notified || prev.lastNotified || [],
            errorNotifiedAt
          };
        }
        if (result.message) {
          fresh.pendingMessages.push(result.message);
          fresh.pendingMessages = limitPendingMessages(fresh.pendingMessages);
        }
        for (const endpoint of result.removed) removed.add(endpoint);
        changed = true;
      }

      if (removed.size) {
        fresh.subscriptions = fresh.subscriptions.filter(item => !removed.has(subscriptionEndpoint(item)));
        changed = true;
      }
      if (changed) await this.saveMeta(fresh);
      await this.setAlarmIfChanged(computeNextAlarm(fresh, now));
      return;
    }

    await this.setAlarmIfChanged(computeNextAlarm(meta, now));
  }
}

// ===== 手机状态：后台陪伴的规则（与 UwU 前台的 phone_status.js 保持一致） =====
async function phoneFetchState(pb) {
  const res = await fetch(`${pb.url}/state`, { headers: { Authorization: `Bearer ${pb.token}` }, signal: AbortSignal.timeout(8000), cache: 'no-store' });
  if (res.status === 401) throw new Error('手机状态 Worker 的密钥不对');
  if (!res.ok) throw new Error(`手机状态 Worker 返回了 ${res.status}`);
  let st;
  try { st = await res.json(); } catch { throw new Error('手机状态 Worker 返回的不是 JSON'); }
  if (!st || st.ok === false) throw new Error('手机状态 Worker 返回了错误');
  return st;
}

function phoneHHMM(tz, t) {
  const m = localMinutes(tz || 'UTC', t);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function phoneToMin(v) {
  const a = String(v || '0:0').split(':');
  return (parseInt(a[0], 10) || 0) * 60 + (parseInt(a[1], 10) || 0);
}

function phoneInQuiet(c, t) {
  const q = c.quiet;
  if (!q || !q.on) return false;
  const m = localMinutes(c.tz || 'UTC', t), f = phoneToMin(q.from), to = phoneToMin(q.to);
  if (f === to) return false;
  return f < to ? (m >= f && m < to) : (m >= f || m < to);
}

function phoneCanon(c, name) {
  const k = String(name || '').toLowerCase();
  return (c.appList || []).find(a => a.toLowerCase() === k) || null;
}

function phoneAgo(t, now) {
  const m = Math.max(0, Math.round((now - t) / 60000));
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时${m % 60 ? (m % 60) + ' 分钟' : ''}`;
}

// ===== 屏幕使用时间（和前台 phone_status.js 同一套解析）=====
function phoneParseDurSec(txt) {
  const s = String(txt || '').trim().replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  if (!s) return null;
  let m = s.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
  m = s.match(/^(\d+):(\d{1,2})$/);
  if (m) return (+m[1]) * 3600 + (+m[2]) * 60;
  let sec = 0, hit = false, k;
  const re = /(\d+(?:\.\d+)?)\s*([a-zA-Z一-鿿]+)/g;
  while ((k = re.exec(s))) {
    const n = parseFloat(k[1]), u = k[2].toLowerCase();
    if (/^(h|hr|hrs|hour|hours|小时|小時|时|時|钟头|鐘頭)$/.test(u)) { sec += n * 3600; hit = true; }
    else if (/^(m|min|mins|minute|minutes|分|分钟|分鐘)$/.test(u)) { sec += n * 60; hit = true; }
    else if (/^(s|sec|secs|second|seconds|秒|秒钟|秒鐘)$/.test(u)) { sec += n; hit = true; }
  }
  if (hit) return Math.round(sec);
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  return null;
}
function phoneParseScreen(raw, appHost = '') {
  const map = {}; let total = null;
  String(raw || '').split(/\n+/).forEach(line0 => {
    const line = line0.replace(/^[\s\-•·*]+/, '').trim();
    if (!line) return;
    let m = line.match(/^(.*?)\s*[|｜]\s*(.+)$/);
    if (!m) m = line.match(/^(.*?)\s*[：:]\s*(\d.*)$/);
    if (!m) m = line.match(/^(.*?\D)\s+(\d.*)$/);
    if (m && phoneParseDurSec(m[2]) === null) m = null;
    if (!m) m = line.match(/^(.*?)[\s,，;；\t]+((?:\d+(?:\.\d+)?\s*[a-zA-Z一-鿿]+[\s,，]*)+|\d+:\d{1,2}(?::\d{1,2})?)$/);
    let name = m ? m[1].trim().replace(/[,，;；]+$/, '') : '', sec = m ? phoneParseDurSec(m[2].replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replace(/[,，]/g, ' ')) : null;
    if (/^https?:\/\//i.test(name)) { try { name = new URL(name).host || name; } catch { name = name.replace(/^https?:\/\//i, '').split('/')[0]; } }
    if (!name || sec === null) return;
    if (/^(总计|總計|合计|合計|总共|總共|全部|total|all\b|屏幕使用时间|螢幕使用時間|screen time)/i.test(name)) { total = Math.max(total || 0, sec); return; }
    // UmU 是网页部署的，屏幕使用时间里会以网址或图标名出现：认出来，免得角色一直追问“在看什么网页”（与前台一致）
    const bare = v => String(v || '').toLowerCase().replace(/^www\./, '').replace(/[:/].*$/, '');
    if (/^(uwu|umu)$/i.test(name) || (appHost && bare(name) === bare(appHost))) name = 'UmU（就是在和你聊天的这个 App）';
    map[name] = (map[name] || 0) + sec;
  });
  const items = Object.keys(map).filter(n => map[n] >= 60).map(n => ({ n, s: map[n] })).sort((a, b) => b.s - a.s);
  return { items, total };
}
function phoneFmtDur(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} 小时 ${r} 分钟` : `${h} 小时`;
}
function phoneScreenLine(sc, tz, appHost) {
  if (!sc || !sc.raw || !sc.at) return '';
  const p = phoneParseScreen(sc.raw, appHost);
  if (!p.items.length && p.total === null) return '';
  const parts = [];
  if (p.total !== null) parts.push(`总计 ${phoneFmtDur(p.total * 1000)}`);
  if (p.items.length) parts.push(p.items.slice(0, 6).map(x => `${x.n} ${phoneFmtDur(x.s * 1000)}`).join('、'));
  return `今天屏幕使用时间（${phoneHHMM(tz, sc.at)} 同步的，之后还会增加）：${parts.join('；')}`;
}

// 选出这一轮要说的事；没有就返回 null。会更新 S（已读位置、等待离家、用很久的已提醒记录）。
function phonePick(c, S, st, now) {
  const share = c.share || {}, R = c.remind || {};
  const events = Array.isArray(st.events) ? st.events : [];
  const fresh = events.filter(e => e.id > S.seen);
  if ((st.seq || 0) > S.seen) S.seen = st.seq;
  const cands = [];
  fresh.forEach(e => {
    if (now - e.t > PHONE_FRESH_MS) return;
    if (e.type === 'home' && R.home && share.home) cands.push({ t: e.t, kind: 'misc', d: '刚刚到家了' });
    else if (e.type === 'away' && R.away && share.home) {
      if (c.awayDelay > 0) S.pendingAway = { id: e.id, t: e.t };
      else cands.push({ t: e.t, kind: 'misc', d: '刚刚离开家了' });
    }
    else if (e.type === 'charge_on' && R.chargeOn && share.charge) cands.push({ t: e.t, kind: 'misc', d: '刚刚开始给手机充电' });
    else if (e.type === 'charge_off' && R.chargeOff && share.charge) cands.push({ t: e.t, kind: 'misc', d: '刚刚停止给手机充电' });
    else if (e.type === 'song' && R.song && share.music && e.name) cands.push({ t: e.t, kind: 'now', ev: 'song', d: `刚刚用手机分享了正在听的歌《${e.name}》${e.artist ? '（' + e.artist + '）' : ''}，想让你知道，可以聊聊这首歌` });
    else if (e.type === 'battery' && R.low && share.battery && e.value <= c.lowAt && (e.prev === undefined || e.prev === null || e.prev > c.lowAt) && st.charging !== true && !(st.chargingSince && st.chargingSince > e.t)) cands.push({ t: e.t, kind: 'misc', d: `手机电量只剩 ${e.value}%，还没有充电` });
    else if ((e.type === 'app_open' || e.type === 'app_close') && share.apps) {
      const nm = phoneCanon(c, e.app);
      if (!nm) return;
      const a = (c.apps || {})[nm] || {};
      if (e.type === 'app_open' && a.open) cands.push({ t: e.t, kind: 'app', ev: 'open', app: nm, d: `刚刚打开了「${nm}」` });
      if (e.type === 'app_close' && a.close) cands.push({ t: e.t, kind: 'app', ev: 'close', app: nm, d: `刚刚关掉了「${nm}」` });
    }
  });
  if (S.pendingAway) {
    const pa = S.pendingAway;
    const backHome = st.home === true || events.some(x => x.type === 'home' && x.id > pa.id);
    if (backHome || !R.away || !share.home || now - pa.t > 90 * 60000) S.pendingAway = null;
    else if (now - pa.t >= c.awayDelay * 60000) { cands.push({ t: pa.t, kind: 'misc', d: '离开家了' }); S.pendingAway = null; }
  }
  // 某个 App 连续开了很久
  if (share.apps) {
    S.longFired = S.longFired && typeof S.longFired === 'object' ? S.longFired : {};
    for (const [name, a] of Object.entries(st.apps || {})) {
      const nm = phoneCanon(c, name);
      if (!nm || !a || !a.running || !a.since) continue;
      if (!((c.apps || {})[nm] || {}).long) continue;
      if (now - a.since < c.appMin * 60000 || S.longFired[nm] === a.since) continue;
      cands.push({ t: a.since, kind: 'app', ev: 'long', app: nm, since: a.since, d: `已经连续开着「${nm}」${phoneAgo(a.since, now)}了` });
    }
  }
  // 屏幕使用时间：每同步一份新的，就看一眼并主动说一句（刚打开提醒时只记下当前这一份，不立刻说）
  if (R.screen && share.screen && st.screen && st.screen.at) {
    const sat = st.screen.at;
    if (S.screenSeenAt === undefined) S.screenSeenAt = sat;
    else if (sat > S.screenSeenAt) {
      const sl = now - sat <= PHONE_FRESH_MS ? phoneScreenLine(st.screen, c.tz, c.appHost) : '';
      if (sl) cands.push({ t: sat, kind: 'misc', ev: 'screen', since: sat, d: `刚刚同步了屏幕使用时间。${sl}` });
      else S.screenSeenAt = sat;
    }
  }
  const closed = new Set(cands.filter(x => x.ev === 'close').map(x => x.app));
  let list = cands.filter(x => !((x.ev === 'open' || x.ev === 'long') && closed.has(x.app)));
  if (!list.length) return null;
  if (phoneInQuiet(c, now)) list = list.filter(x => x.kind === 'now');
  if (!list.length) return null;
  const sinceAny = now - (S.lastProactive || 0), sinceApp = now - (S.lastApp || 0);
  list = list.filter(x => x.kind === 'now' || (sinceAny >= PHONE_MIN_GAP && (x.kind !== 'app' || sinceApp >= c.cooldown * 60000)));
  if (!list.length) return null;
  list.sort((a, b) => a.t - b.t);
  const pick = list[list.length - 1];
  if (pick.ev === 'long') S.longFired[pick.app] = pick.since;
  if (pick.ev === 'screen') S.screenSeenAt = pick.since;
  return pick;
}

// 当前手机状态的简要描述，附在主动消息里，让角色用的是最新数据。
function phoneDescribe(c, st, now) {
  const share = c.share || {}, lines = [];
  if (share.home && st.home !== null && st.home !== undefined) lines.push(`位置：${st.home ? '在家' : '不在家'}${st.homeSince ? `（${phoneAgo(st.homeSince, now)}前起）` : ''}`);
  if (share.battery && typeof st.battery === 'number') {
    const age = st.batteryAt ? now - st.batteryAt : Infinity;
    lines.push(age < 20 * 60000 ? `手机电量：${st.battery}%` : `手机电量：${phoneAgo(st.batteryAt || now, now)}前记录的是 ${st.battery}%`);
  }
  if (share.charge && st.charging !== null && st.charging !== undefined) lines.push(`充电：${st.charging ? '正在充电' : '没有充电'}`);
  if (share.apps) {
    for (const [name, a] of Object.entries(st.apps || {})) {
      const nm = phoneCanon(c, name);
      if (!nm || !a) continue;
      // 和前台 phone_status.js 一致：这个 App 勾了任何一项提醒，就只在对应的情况让角色知道；一项都没勾才当聊天背景全给
      //   没勾「打开」：不说「现在开着」（免得角色一看到刚打开就问你找什么）；勾了「用很久」：连续开满 appMin 分钟后才说
      //   没勾「关闭」：不说「已退出」
      const fl = (c.apps || {})[nm] || {};
      const gated = !!(fl.open || fl.close || fl.long);
      if (a.running) {
        if (!gated || fl.open) lines.push(`${nm}：现在开着${a.since ? `（${phoneHHMM(c.tz, a.since)} 打开，已 ${phoneAgo(a.since, now)}）` : ''}`);
        else if (fl.long && a.since && now - a.since >= c.appMin * 60000) lines.push(`${nm}：已经连续开着 ${phoneAgo(a.since, now)}（${phoneHHMM(c.tz, a.since)} 打开）`);
      } else if (a.lastClose && now - a.lastClose < 6 * 3600000) {
        if (!gated || fl.close) lines.push(`${nm}：已退出（${phoneAgo(a.lastClose, now)}前）`);
      }
    }
  }
  return lines.join('\n');
}

// ===== AI 地址校验 / 错误信息脱敏 =====
// 允许 http/https（兼容各种中转站），但拒绝：带账号密码的地址、本机/内网/链路本地地址。
// Cloudflare Worker 本来就访问不到用户的局域网，这里只是在 Token 泄露时进一步缩小可被滥用的范围。
function checkAiUrl(value) {
  let u;
  try { u = new URL(String(value || '').trim()); } catch { return 'AI API 地址格式无效'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'AI API 地址必须以 http:// 或 https:// 开头';
  if (u.username || u.password) return 'AI API 地址不能包含账号密码';
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return 'AI API 地址不能指向本机或内网';
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
      return 'AI API 地址不能指向本机或内网';
    }
  }
  if (host.includes(':') && (host === '::1' || host === '::' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:'))) {
    return 'AI API 地址不能指向本机或内网';
  }
  return '';
}

// ---------- API Key 静态加密 ----------
// 存进 Durable Objects 的 API Key 用 AES-GCM 加密（密钥由 BACKEND_TOKEN 派生）。
// 作用：存储内容被导出、备份或误看时不会直接露出明文 Key。没有 BACKEND_TOKEN 时不加密（保持旧行为）。
const KEY_PREFIX = 'enc1:';
const ERROR_NOTIFY_INTERVAL_MS = 12 * 60 * 60 * 1000;

function b64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function unb64(text) { const s = atob(text); const out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }

async function deriveStorageKey(env) {
  const token = String(env?.BACKEND_TOKEN || '');
  if (!token) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('uwu-aikey-v1|' + token));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function sealSecret(env, plain) {
  const text = String(plain || '');
  if (!text || text.startsWith(KEY_PREFIX)) return text;
  const key = await deriveStorageKey(env);
  if (!key) return text;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)));
  return `${KEY_PREFIX}${b64(iv)}:${b64(ct)}`;
}

// 解不开（例如换过 BACKEND_TOKEN）时返回空串，并标记 keyUnreadable，让调用方给出明确提示。
async function openSecret(env, stored) {
  const text = String(stored || '');
  if (!text.startsWith(KEY_PREFIX)) return { value: text, ok: true };
  try {
    const key = await deriveStorageKey(env);
    if (!key) return { value: '', ok: false };
    const [iv, ct] = text.slice(KEY_PREFIX.length).split(':');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct));
    return { value: new TextDecoder().decode(plain), ok: true };
  } catch (error) {
    return { value: '', ok: false };
  }
}

async function sealConfig(env, cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  return { ...cfg, key: await sealSecret(env, cfg.key) };
}

async function openConfig(env, cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const { value, ok } = await openSecret(env, cfg.key);
  const next = { ...cfg, key: value };
  if (!ok) next.keyUnreadable = true; else delete next.keyUnreadable;
  return next;
}

const KEY_UNREADABLE_MESSAGE = 'API Key 无法解密（可能改过后台 Token），请在 UwU 重新保存一次 API 设置';

// 错误提醒里的原因：脱敏、压成一行、限长。
function shortReason(text, key, max = 80) {
  return redactSecrets(String(text || ''), key).replace(/；?请求地址：\S*/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// 错误信息里去掉 API Key 或疑似密钥，避免上游服务商把密钥回显出来时被写进任务记录或返回给调用方。
function redactSecrets(text, key) {
  let out = String(text ?? '');
  const k = String(key || '').trim();
  if (k.length >= 6) out = out.split(k).join('[已隐藏]');
  return out
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi, 'Bearer [已隐藏]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[已隐藏]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[已隐藏]');
}

async function callAI(aiConfig, requestBody) {
  try {
    return await callAIInner(aiConfig, requestBody);
  } catch (error) {
    const clean = new Error(redactSecrets(error?.message || String(error), aiConfig?.key));
    clean.name = error?.name || 'Error';
    throw clean;
  }
}

async function callAIInner(
  aiConfig,
  requestBody
) {
  if (
    !aiConfig?.url ||
    !aiConfig?.key ||
    !aiConfig?.model
  ) {
    throw new Error(
      aiConfig?.keyUnreadable ? KEY_UNREADABLE_MESSAGE : '尚未同步 AI API 设置'
    );
  }

  const urlProblem = checkAiUrl(aiConfig.url);
  if (urlProblem) throw new Error(urlProblem);

  const rawBase = String(aiConfig.url).trim().replace(/\/$/, '');
  let endpoint = rawBase;

  // 支持用户填写：域名、/v1、/v1/chat/completions 三种常见格式。
  if (!/\/v1\/chat\/completions$/i.test(endpoint)) {
    endpoint = /\/v1$/i.test(endpoint)
      ? `${endpoint}/chat/completions`
      : `${endpoint}/v1/chat/completions`;
  }

  let response;
  try {
    response = await fetch(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type':
            'application/json',
          Authorization:
            `Bearer ${aiConfig.key}`
        },
        body: JSON.stringify({
          ...requestBody,
          model:
            requestBody.model ||
            aiConfig.model,
          stream: !!aiConfig.stream // 跟随 App 里的流式开关
        })
      }
    );
  } catch (error) {
    const name = error?.name || 'Error';
    const message = error?.message || String(error);
    throw new Error(
      `AI 网络请求失败 [${name}] ${message}；请求地址：${endpoint}`
    );
  }

  const responseText = await response.text();

  if (!response.ok) {
    let detail = responseText;
    try {
      const parsed = JSON.parse(responseText);
      detail =
        parsed?.error?.message ||
        parsed?.error ||
        parsed?.message ||
        parsed?.detail ||
        responseText;
    } catch (_) {
      // 保留原始文本。
    }

    throw new Error(
      `AI ${response.status}: ${String(detail || '无响应内容').slice(0, 1500)}；请求地址：${endpoint}`
    );
  }

  // 中转站回流式（SSE）时，拼回原本的非流式结构，后面的代码不用改。
  if (/^\s*(data|event|:)/.test(responseText)) return parseAiStream(responseText, endpoint);

  try {
    return JSON.parse(responseText);
  } catch (_) {
    throw new Error(
      `AI 返回的数据不是有效 JSON：${responseText.slice(0, 1000)}`
    );
  }
}

function parseAiStream(raw, endpoint) {
  let content = '';
  let finishReason = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(data); } catch (_) { continue; }
    if (chunk?.error) {
      throw new Error(`AI 流式返回错误：${String(chunk.error.message || JSON.stringify(chunk.error)).slice(0, 1500)}；请求地址：${endpoint}`);
    }
    const choice = chunk?.choices?.[0];
    content += choice?.delta?.content || choice?.message?.content || '';
    if (choice?.finish_reason) finishReason = choice.finish_reason;
  }
  if (!content) throw new Error(`AI 流式返回里没有正文：${raw.slice(0, 1000)}`);
  return { choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }] };
}

// 通知里不显示语音的语气标签：去掉 [soft sigh]、`[pause]` 这类短标签和多余的反引号。
function stripVoiceTags(text) {
  return String(text == null ? '' : text)
    .replace(/`?\[[^\[\]：:\r\n]{1,60}\]`?/g, '')
    .replace(/`/g, '')
    .replace(/[ \t\u3000]{2,}/g, ' ')
    .trim();
}

function splitNotificationMessages(text, statusRegex = '') {
  let visible = String(text || '').trim();
  if (/<\/thinking>/i.test(visible) && !/^\s*<thinking>/i.test(visible)) visible = `<thinking>${visible}`;
  const lastThinkingEnd = visible.toLowerCase().lastIndexOf('</thinking>');
  if (lastThinkingEnd >= 0) visible = visible.slice(lastThinkingEnd + '</thinking>'.length);
  visible = visible.replace(/<thinking>[\s\S]*?(?:<\/thinking>|$)/gi, '');

  // Remove the chat's configured status-panel block, when UwU supplied its regex.
  if (statusRegex) {
    try {
      let source = String(statusRegex).trim();
      let flags = 'g';
      const slashForm = source.match(/^\/(.*)\/([dgimsuvy]*)$/s);
      if (slashForm) { source = slashForm[1]; flags = slashForm[2].includes('g') ? slashForm[2] : `${slashForm[2]}g`; }
      visible = visible.replace(new RegExp(source, flags), '');
    } catch (error) {
      console.warn('[BackgroundBackend] 状态栏正则无效，改用默认过滤', error);
    }
  }

  // 按出现顺序取出「方括号消息」和「转发聊天记录」卡片（后者是 <名字转发的聊天记录>…</…> 标签，不是方括号）。
  const segments = [];
  // 方括号消息里可以夹着语音的语气标签，如 [某某的语音：`[soft sigh]` 你好 [pause] 再见]：
  // 内层 [短标签]（不含冒号和方括号）算作消息内容的一部分，不再在第一个 ] 就收尾。
  // 注意内层标签前后的反引号只当普通字符匹配，这样回溯是线性的，不会卡住 Worker。
  for (const match of visible.matchAll(/\[((?:[^\[\]\r\n]|\[[^\[\]\r\n：:]{1,60}\])+)\]|<([^<>\s\/]+转发的聊天记录)>[\s\S]*?<\/\2>/g)) {
    if (match[1] !== undefined) segments.push(match[1].trim());
    else segments.push('\u0000forward');
  }
  const messages = [];
  // UwU 认得的消息格式（会显示成聊天气泡）才算「消息」；其它方括号内容（状态栏、动态评论、旁白标记等）
  // UwU 不会显示成气泡，如果也弹通知，就会出现「通知了两次，点进去只有一条」。
  const unknownSegments = [];
  const ignoredRaw = []; // UwU 不会显示的方括号内容，兜底时要从整段文字里去掉
  for (const segment of segments) {
    if (segment === '\u0000forward') { messages.push('转发了一段聊天记录'); continue; }
    if (/更新状态为|system(?:-display)?\s*:/i.test(segment)) { ignoredRaw.push(`[${segment}]`); continue; }
    if (/已接收礼物|(?:接收|退回).*转账|(?:同意|拒绝).*代付/.test(segment)) { ignoredRaw.push(`[${segment}]`); continue; }
    // UwU 本身不会把这些显示成聊天消息（动态/签名/群通知），也就不该弹系统通知，否则点进去会发现少一条。
    if (/发布了一条(?:带图)?动态|更新了个性签名|邀请.*加入了群聊|修改群名为/.test(segment)) { ignoredRaw.push(`[${segment}]`); continue; }
    // 拍一拍（不弹通知）和拍一拍后缀设置：UwU 里显示成小字/不显示。
    if (/^[^：:]{1,40}?拍了拍|更新了?拍一拍后缀为/.test(segment)) { ignoredRaw.push(`[${segment}]`); continue; }
    // 问卷：回答里有答案，不弹通知；发起问卷弹「发起了问卷：标题」。
    if (/^[^：:]{1,40}?(?:回答了?|填写了?|填寫了?|作答了?|完成了)[问問]卷/.test(segment)) { ignoredRaw.push(`[${segment}]`); continue; }
    if (/^[^：:]{1,40}?[发發]起了?(?:[单單双雙]向)?[问問]卷[：:]/.test(segment)) {
      const qnTitle = (segment.match(/[问問]卷[：:]\s*([^|｜]*)/) || [])[1] || '';
      messages.push(`发起了问卷：${qnTitle.trim()}`.slice(0, 360));
      continue;
    }
    // 投票：选择/添加选项只是更新卡片，不弹通知；发起投票弹「发起了投票：标题」。
    if (/^[^：:]{1,60}?在投票[“"「『].*中(?:选择了|添加了选项)[：:]/.test(segment)) { ignoredRaw.push(`[${segment}]`); continue; }
    if (/^[^：:]{1,40}?发起了投票[：:]/.test(segment)) {
      const voteTitle = (segment.match(/发起了投票[：:]\s*([^|｜]*)/) || [])[1] || '';
      messages.push(`发起了投票：${voteTitle.trim()}`.slice(0, 360));
      continue;
    }

    const payloadMatch = segment.match(/[：:]([\s\S]*)$/);
    const payload = payloadMatch ? payloadMatch[1].trim() : '';
    // 引用消息：模型常把「并回复」写成繁体「並回覆」，引用的内容里也可能带冒号，所以按引号结构取回复内容。
    const quoteMatch = segment.match(/引用\s*[“"「『][\s\S]*?[”"」』]\s*[并並]?\s*回[复覆復]\s*[：:]\s*([\s\S]*)$/);
    if (quoteMatch && quoteMatch[1].trim()) {
      messages.push(quoteMatch[1].trim());
    } else if (/的表情包[：:]/.test(segment) && payload) {
      messages.push(`发送了表情包：${payload}`);
    } else if (/的(?:消息|訊息)[：:]|并回复[：:]|的(?:语音|語音)[：:]|发来的(?:照片|视频|視頻)(?:\/(?:视频|視頻))?[：:]|的[转轉][账賬帳][：:]|送来的礼物[：:]/.test(segment) && payload) {
      // 语音里的语气标签（[whispers]、`[pause]`）只给语音合成用，通知里不显示
      messages.push(/的(?:语音|語音)[：:]/.test(segment) ? (stripVoiceTags(payload) || '发来一条语音') : payload);
    } else if (/撤回了一条消息[：:]/.test(segment) && payload) {
      messages.push(`撤回消息：${payload}`);
    } else if (/向.*发起了(?:视频|语音)通话/.test(segment)) {
      messages.push(segment.slice(0, 360));
    } else if (/向.*发起了代付请求|为.*下单了[：:]/.test(segment)) {
      // 代付请求、主动下单：UwU 会显示成卡片。
      messages.push(segment.slice(0, 360));
    } else if (segment && !/更新状态为/.test(segment)) {
      unknownSegments.push(segment.slice(0, 360));
    }
  }

  // 没有任何认得的消息格式时（线下剧情的长文字、或模型换了写法）：
  // UwU 会把这段文字当成「一条消息」显示成一个气泡，所以通知也只发一条，不能按段落拆开。
  if (!messages.length && (unknownSegments.length || !segments.length)) {
    let whole = visible;
    for (const raw of ignoredRaw) whole = whole.split(raw).join('');
    whole = whole.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    if (whole) messages.push(whole);
  }

  // 去掉连续重复的同一句，避免同样的内容连弹两次通知。
  // 只有一条时（常见于线下长文）允许长一些，系统通知自己会折叠显示。
  const cap = messages.length === 1 ? 600 : 360;
  return messages
    .map(message => message.replace(/\s+/g, ' ').trim().slice(0, cap))
    .filter((message, index, list) => message && message !== list[index - 1])
    .slice(0, 8);
}

async function sendToAll(
  env,
  subscriptions,
  payload,
  stats = null
) {
  const valid = [];

  for (
    const item of subscriptions || []
  ) {
    try {
      await sendPushNotification(
        item.subscription || item,
        payload,
        {
          subject:
            env.VAPID_SUBJECT,
          publicKey:
            env.VAPID_PUBLIC_KEY,
          privateKey:
            env.VAPID_PRIVATE_KEY,
          ttl: 3600
        }
      );

      if (stats) stats.sent++;
      valid.push(item);
    } catch (error) {
      if (stats) stats.failed++;
      if (stats?.errors && stats.errors.length < 5) {
        stats.errors.push({
          statusCode: Number(error?.statusCode || error?.status || 0) || null,
          message: String(error?.message || error || '未知推送错误').slice(0, 240),
          reason: String(error?.body || '').slice(0, 240)
        });
      }
      console.warn(
        '[BackgroundBackend] 推送失败',
        error
      );

      if (
        !String(
          error?.message || ''
        ).match(
          /404|410|expired|gone/i
        )
      ) {
        valid.push(item);
      }
    }
  }

  return valid;
}

function createSetupPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>后台消息服务设置</title>
<style>
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  max-width: 760px;
  margin: 0 auto;
  padding: 24px;
  line-height: 1.6;
  background: #f6f7f9;
  color: #222;
}
.card {
  background: #fff;
  border-radius: 16px;
  padding: 20px;
  margin: 16px 0;
  box-shadow: 0 2px 12px #0000000d;
}
h1 { font-size: 24px; }
h2 { font-size: 18px; }
button {
  border: 0;
  border-radius: 10px;
  padding: 12px 18px;
  font-size: 15px;
  cursor: pointer;
  background: #1677ff;
  color: #fff;
}
label {
  display: block;
  font-weight: 600;
  margin-top: 14px;
}
textarea,
input {
  width: 100%;
  box-sizing: border-box;
  margin-top: 6px;
  padding: 10px;
  border: 1px solid #ddd;
  border-radius: 8px;
  font: 14px monospace;
}
textarea {
  min-height: 80px;
  resize: vertical;
}
.note {
  color: #666;
  font-size: 14px;
}
.warning {
  background: #fff4e5;
  padding: 12px;
  border-radius: 10px;
  color: #8a5300;
}
</style>
</head>

<body>
<h1>后台消息服务设置</h1>

<div class="card">
  <h2>生成 Web Push 密钥</h2>

  <p>
    点击下面的按钮，在当前浏览器本地生成一组 VAPID 密钥。
  </p>

  <p class="warning">
    私钥只在当前浏览器中生成，不会上传到此服务器。
    请妥善保存私钥。
  </p>

  <button id="generate">
    生成 VAPID 密钥
  </button>
</div>

<div class="card">
  <label>VAPID_PUBLIC_KEY</label>
  <textarea id="publicKey" readonly></textarea>

  <label>VAPID_PRIVATE_KEY</label>
  <textarea id="privateKey" readonly></textarea>

  <label>VAPID_SUBJECT</label>
  <input
    id="subject"
    value="mailto:your-email@example.com"
  >

  <p class="note">
    将这三个值分别添加到 Cloudflare Worker 的
    Settings → Variables and Secrets。
  </p>

  <p class="note">
    VAPID_PUBLIC_KEY 使用普通 Variable；
    VAPID_PRIVATE_KEY 使用 Secret；
    VAPID_SUBJECT 使用普通 Variable。
  </p>
</div>

<script>
function base64url(bytes) {
  let binary = '';

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\\+/g, '-')
    .replace(/\\//g, '_')
    .replace(/=+$/g, '');
}

function concatBytes(a, b) {
  const result = new Uint8Array(
    a.length + b.length
  );

  result.set(a, 0);
  result.set(b, a.length);

  return result;
}

document.getElementById('generate').onclick = async () => {
  try {
    const pair =
      await crypto.subtle.generateKey(
        {
          name: 'ECDSA',
          namedCurve: 'P-256'
        },
        true,
        ['sign', 'verify']
      );

    const publicKey =
      new Uint8Array(
        await crypto.subtle.exportKey(
          'raw',
          pair.publicKey
        )
      );

    const privateJwk =
      await crypto.subtle.exportKey(
        'jwk',
        pair.privateKey
      );

    if (!privateJwk.d) {
      throw new Error('无法读取私钥');
    }

    document.getElementById(
      'publicKey'
    ).value = base64url(publicKey);

    document.getElementById(
      'privateKey'
    ).value = privateJwk.d;

    document.getElementById(
      'generate'
    ).textContent = '已生成，可重新生成';

  } catch (error) {
    alert(
      '生成失败：' + error.message
    );
  }
};
</script>

</body>
</html>`;
}

export default {
  async fetch(request, env) {
    if (
      request.method === 'OPTIONS'
    ) {
      return new Response('', {
        headers: CORS
      });
    }

    const url =
      new URL(request.url);

    if (
      url.pathname === '/setup' &&
      request.method === 'GET'
    ) {
      return new Response(
        createSetupPage(),
        {
          headers: {
            'Content-Type':
              'text/html; charset=UTF-8',
            ...CORS
          }
        }
      );
    }

    if (
      !checkAuth(request, env)
    ) {
      return json(
        {
          error:
            'Unauthorized'
        },
        401
      );
    }

    // 请求体大小上限（有 Content-Length 时检查）。
    if (request.method === 'POST' && Number(request.headers.get('Content-Length') || 0) > MAX_REQUEST_BYTES) {
      return json({ error: '请求内容过大' }, 413);
    }

    if (
      url.pathname ===
      '/v1/health'
    ) {
      return json({
        ok: true,
        version:
          'Background Message Backend 1.0'
      });
    }

    if (
      url.pathname ===
      '/v1/push/config'
    ) {
      return json({
        publicKey:
          env.VAPID_PUBLIC_KEY ||
          ''
      });
    }

    if (url.pathname.startsWith('/__internal/')) return json({ error: 'Not found' }, 404);

    if (url.pathname === '/v1/ai/submit' && request.method === 'POST') {
      if (!env.AI_QUEUE) return json({ error: 'AI_QUEUE 尚未設定；請先建立並綁定 Cloudflare Queue' }, 503);
      try {
        const body = await request.json();
        const ai = body.aiConfig || {};
        if (!body.userId || !ai.url || !ai.key || !ai.model) return json({ error: '缺少 userId 或 AI API 設定' }, 400);
        const submitUrlProblem = checkAiUrl(ai.url);
        if (submitUrlProblem) return json({ error: submitUrlProblem }, 400);
        const jobId = String(body.jobId || crypto.randomUUID());
        if (!/^[a-zA-Z0-9_-]{8,80}$/.test(jobId)) return json({ error: '无效的 jobId' }, 400);
        const stub = env.BACKGROUND_BACKEND.get(env.BACKGROUND_BACKEND.idFromName(String(body.userId)));
        const saved = await stub.fetch('https://internal/__internal/jobs/create', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId, aiConfig: { provider: String(ai.provider || 'newapi'), url: String(ai.url).trim(),
            key: String(ai.key).trim(), model: String(ai.model).trim(), stream: !!ai.stream }, requestBody: body.requestBody || {},
            chatId: body.chatId || '', chatType: body.chatType || 'private', chatName: body.chatName || '',
            chatStatusRegex: body.chatStatusRegex || '', kind: String(body.kind || ''), appUrl: safeAppUrl(body.appUrl) })
        });
        if (saved.status === 429) return json({ error: '请求太频繁，请稍后再试' }, 429);
        if (!saved.ok) throw new Error('无法保存后台任务');
        try {
          await env.AI_QUEUE.send({ userId: String(body.userId), jobId });
        } catch (error) {
          await stub.fetch('https://internal/__internal/jobs/complete', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId, error: `任务排队失败：${error?.message || error}` }) });
          throw error;
        }
        return json({ ok: true, jobId, status: 'queued' }, 202);
      } catch (error) {
        console.error('[BackgroundBackend] AI submit failed', error);
        return json({ error: `无法建立后台 AI 任务：${error?.message || error}` }, 500);
      }
    }

    const jobMatch = url.pathname.match(/^\/v1\/ai\/jobs\/([a-zA-Z0-9_-]{8,80})$/);
    if (jobMatch && request.method === 'GET') {
      const userId = url.searchParams.get('userId');
      if (!userId) return json({ error: '缺少 userId' }, 400);
      const stub = env.BACKGROUND_BACKEND.get(env.BACKGROUND_BACKEND.idFromName(String(userId)));
      return stub.fetch(`https://internal/__internal/jobs/read?jobId=${encodeURIComponent(jobMatch[1])}`);
    }
    if (jobMatch && request.method === 'POST' && url.searchParams.get('action') === 'cancel') {
      const body = await request.json();
      if (!body.userId) return json({ error: '缺少 userId' }, 400);
      const stub = env.BACKGROUND_BACKEND.get(env.BACKGROUND_BACKEND.idFromName(String(body.userId)));
      return stub.fetch('https://internal/__internal/jobs/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: jobMatch[1] }) });
    }
    if (jobMatch && request.method === 'POST' && url.searchParams.get('action') === 'ack') {
      const body = await request.json();
      if (!body.userId) return json({ error: '缺少 userId' }, 400);
      const stub = env.BACKGROUND_BACKEND.get(env.BACKGROUND_BACKEND.idFromName(String(body.userId)));
      return stub.fetch('https://internal/__internal/jobs/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: jobMatch[1] }) });
    }

    // AI 请求不再经过 Durable Object。
    // UwU 每次请求都会把当前正在使用的 AI API 设置一并传过来，
    // 因此这里可以直接由 Worker 调用 AI API。
    // 这样可避免 iOS Safari 在 Durable Object -> Worker 异常链路中
    // 将真实错误吞掉并只显示 TypeError: Load failed。
    if (
      url.pathname === '/v1/ai' &&
      request.method === 'POST'
    ) {
      try {
        const body = await request.json();
        const ai = body.aiConfig || {};

        if (!ai.url || !ai.key || !ai.model) {
          return json(
            { error: '尚未同步 AI API 设置' },
            400
          );
        }

        const aiConfig = {
          provider: String(ai.provider || 'newapi').trim(),
          url: String(ai.url).trim(),
          key: String(ai.key).trim(),
          model: String(ai.model).trim(),
          stream: !!ai.stream
        };

        const response = await callAI(
          aiConfig,
          body.requestBody || {}
        );

        return json({ response });
      } catch (error) {
        const name = error?.name || 'Error';
        const message = error?.message || String(error);

        console.error(
          '[BackgroundBackend] /v1/ai 请求失败',
          error
        );

        return json(
          {
            error: `后台 AI 请求失败 [${name}] ${message}`
          },
          502
        );
      }
    }

    const clone =
      request.clone();

    const incoming =
      request.method === 'POST'
        ? await clone
            .json()
            .catch(() => ({}))
        : {};

    const userId =
      incoming.userId ||
      url.searchParams.get(
        'userId'
      ) ||
      'default';

    const id =
      env.BACKGROUND_BACKEND.idFromName(
        String(userId)
      );

    const stub =
      env.BACKGROUND_BACKEND.get(
        id
      );

    try {
      return await stub.fetch(
        new Request(request, {
          body:
            request.method === 'POST'
              ? JSON.stringify(
                  incoming
                )
              : undefined
        })
      );
    } catch (error) {
      // 关键：避免 iOS Safari 只收到 TypeError: Load failed。
      // Durable Object / Worker 的任何未捕获错误都统一转成带 CORS 的 JSON。
      const name = error?.name || 'Error';
      const message = error?.message || String(error);
      console.error(
        '[BackgroundBackend] 未捕获请求错误',
        error
      );
      return json(
        {
          error: `后台服务内部错误 [${name}] ${message}`,
          path: url.pathname
        },
        500
      );
    }
  },

  async queue(batch, env) {
    for (const message of batch.messages) {
      const { userId, jobId } = message.body || {};
      if (!userId || !jobId) { message.ack(); continue; }
      const stub = env.BACKGROUND_BACKEND.get(env.BACKGROUND_BACKEND.idFromName(String(userId)));
      try {
        const claimed = await stub.fetch('https://internal/__internal/jobs/claim', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId }) });
        if (!claimed.ok) { message.ack(); continue; }
        const { ok, job } = await claimed.json();
        if (!ok || !job) { message.ack(); continue; }
        const response = await callAI(job.aiConfig, job.requestBody || {});
        await stub.fetch('https://internal/__internal/jobs/complete', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId, response }) });
        message.ack();
      } catch (error) {
        const detail = `后台 AI 处理失败：${error?.message || error}`;
        console.error('[BackgroundBackend] queue AI job failed', jobId, error);
        if (message.attempts < 3) {
          await stub.fetch('https://internal/__internal/jobs/requeue', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId }) }).catch(() => {});
          message.retry({ delaySeconds: Math.min(30, 2 ** message.attempts) });
        } else {
          await stub.fetch('https://internal/__internal/jobs/complete', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId, error: detail }) }).catch(() => {});
          message.ack();
        }
      }
    }
  },

  BackgroundBackend
};
