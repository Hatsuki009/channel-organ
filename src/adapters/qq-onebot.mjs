// @ts-check
// channel-organ / src/adapters/qq-onebot.mjs —— 普通个人 QQ 接入适配器（OneBot v11 WS + HTTP）
//
// ⚠️ 重要合规与风险声明：
//   普通 QQ 号（非 QQ 开放平台官方机器人）没有腾讯官方 API，必须经由本地 OneBot v11 协议端
//   （如 SnowLuma / NapCat / Lagrange）接入，属于 `unofficial`（非官方途径）。
//   1. 启用前必须明确告知用户并显式设置 `acknowledgeRisk: true`（fail-closed）；
//   2. 严格遵守 SnowLuma EULA §5.4：本适配器只连接用户自行启动的 OneBot 端点，绝不自动安装或启停协议端进程。

import { assertChannelPolicy, createIngressEnvelope } from '../envelope.mjs';

export const QQ_ONEBOT_RISK_NOTICE =
  '普通个人 QQ 接入依赖第三方 OneBot v11 协议端（如 SnowLuma / NapCat），属于非官方途径，存在 QQ 账号风控、限流或冻结风险。' +
  '本网关仅连接你自行启动并扫码登录的本地 OneBot 服务，绝不自动部署或启停协议端；若本机同时运行了旧 qq-bridge，请避免对同一好友/群重复放行。';

/**
 * 从 OneBot v11 消息（字符串 CQ 码或数组消息段）提取纯文本与是否 @ 了机器人自身。
 * @param {unknown} message
 * @param {string} selfId
 * @returns {{ text: string, mentionedSelf: boolean }}
 */
export function parseOneBotMessage(message, selfId) {
  const sid = String(selfId || '').trim();
  let mentionedSelf = false;
  if (Array.isArray(message)) {
    /** @type {string[]} */
    const parts = [];
    for (const seg of message) {
      if (!seg || typeof seg !== 'object') continue;
      if (seg.type === 'at') {
        const qq = String(seg.data?.qq ?? '').trim();
        if (sid && qq === sid) mentionedSelf = true;
      } else if (seg.type === 'text') {
        parts.push(String(seg.data?.text ?? ''));
      }
    }
    return { text: parts.join('').trim(), mentionedSelf };
  }
  const raw = String(message ?? '');
  if (sid && new RegExp(`\\[CQ:at,qq=${sid}(?:,[^\\]]*)?\\]`).test(raw)) {
    mentionedSelf = true;
  }
  const cleaned = raw
    .replace(/\[CQ:at,qq=\d+(?:,[^\]]*)?\]/g, '')
    .replace(/\[CQ:reply,id=-?\d+(?:,[^\]]*)?\]/g, '')
    .trim();
  return { text: cleaned, mentionedSelf };
}

/**
 * 将 OneBot v11 `post_type === 'message'` 事件归一化为统一 IngressEnvelope。
 * @param {Record<string, any>} evt
 * @param {{
 *   selfId?: string,
 *   groupRequireAt?: boolean,
 *   isOwner?: (senderId: string) => boolean
 * }} [opts]
 */
export function normalizeOneBotEvent(evt, opts = {}) {
  if (!evt || evt.post_type !== 'message') return null;
  const selfId = String(opts.selfId || evt.self_id || '').trim();
  const senderId = String(evt.user_id ?? '').trim();
  if (!senderId || (selfId && senderId === selfId)) return null;

  const isGroup = evt.message_type === 'group';
  const channelId = isGroup ? String(evt.group_id ?? '').trim() : senderId;
  if (!channelId) return null;

  const { text, mentionedSelf } = parseOneBotMessage(evt.message ?? evt.raw_message ?? '', selfId);
  if (isGroup && opts.groupRequireAt !== false && !mentionedSelf) {
    return null;
  }

  const nick = String(evt.sender?.card || evt.sender?.nickname || '').trim();
  const peerLabel = isGroup
    ? `QQ群 ${channelId}`
    : (nick ? `${nick} (QQ ${senderId})` : `QQ ${senderId}`);

  return createIngressEnvelope({
    platform: 'qq',
    adapter: 'qq-onebot',
    officialLevel: 'unofficial',
    channelType: isGroup ? 'group' : 'dm',
    channelId,
    senderId,
    botName: '普通 QQ (OneBot)',
    peerLabel,
    isOwner: Boolean(opts.isOwner?.(senderId)),
    text,
    attachments: [],
    replyContext: {
      msgId: evt.message_id != null ? String(evt.message_id) : '',
      ...(isGroup ? { groupOpenId: channelId } : { userOpenId: senderId }),
    },
    timestampMs: evt.time ? Number(evt.time) * 1000 : Date.now(),
  });
}

/**
 * 创建普通 QQ（OneBot v11 WS + HTTP）适配器（非官方途径，强制校验 acknowledgeRisk）。
 *
 * @param {{
 *   acknowledgeRisk: boolean,
 *   wsUrl?: string,
 *   httpUrl?: string,
 *   accessToken?: string,
 *   groupRequireAt?: boolean,
 *   messageFormat?: 'array' | 'string',
 *   reportSelfMessage?: boolean,
 *   reconnectMs?: number,
 *   apiTimeoutMs?: number,
 *   heartbeatIntervalMs?: number,
 *   onEnvelope: (env: import('../envelope.mjs').IngressEnvelope) => Promise<void> | void,
 *   isOwner?: (senderId: string) => boolean,
 *   fetchFn?: typeof fetch,
 *   WebSocketCtor?: typeof WebSocket,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>
 * }} opts
 */
export function createQqOneBotAdapter(opts) {
  const policy = assertChannelPolicy({
    adapter: 'qq-onebot',
    officialLevel: 'unofficial',
    acknowledgeRisk: opts.acknowledgeRisk,
    riskNotice: QQ_ONEBOT_RISK_NOTICE,
  });
  if (!policy.ok) {
    throw new Error(policy.error);
  }

  const wsUrl = String(opts.wsUrl || 'ws://127.0.0.1:3001').trim();
  const httpUrl = String(opts.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const accessToken = String(opts.accessToken || '').trim();
  const groupRequireAt = opts.groupRequireAt !== false;
  const messageFormat = opts.messageFormat === 'string' ? 'string' : 'array';
  const reportSelfMessage = opts.reportSelfMessage === true;
  const baseReconnectMs = Math.max(1000, Number(opts.reconnectMs ?? 5000));
  const apiTimeoutMs = Math.max(2000, Number(opts.apiTimeoutMs ?? 15000));
  const heartbeatIntervalMs = Math.max(0, Number(opts.heartbeatIntervalMs ?? 30000));
  const fetchFn = opts.fetchFn ?? fetch;
  const WebSocketCtor = opts.WebSocketCtor ?? globalThis.WebSocket;
  const logger = opts.logger ?? console;

  let running = false;
  let status = 'idle';
  let selfId = '';
  let selfNickname = '';
  let lastError = '';
  let backoffMs = baseReconnectMs;
  /** @type {WebSocket | null} */
  let ws = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;

  function httpHeaders() {
    /** @type {Record<string, string>} */
    const h = { 'content-type': 'application/json' };
    if (accessToken) h.authorization = `Bearer ${accessToken}`;
    return h;
  }

  async function probeLoginInfo() {
    const res = await fetchFn(`${httpUrl}/get_login_info`, {
      method: 'POST',
      headers: httpHeaders(),
      body: '{}',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`OneBot HTTP get_login_info 失败：HTTP ${res.status}`);
    /** @type {Record<string, any>} */
    const body = await res.json();
    const d = body?.data || body;
    if (d?.user_id) {
      selfId = String(d.user_id);
      selfNickname = String(d.nickname || '');
    }
    return { userId: selfId, nickname: selfNickname };
  }

  /**
   * 通过 OneBot v11 HTTP API 回复私聊或群聊消息。
   * @param {import('../envelope.mjs').ReplyContext} replyContext
   * @param {string} content
   */
  async function sendReply(replyContext, content) {
    const isGroup = Boolean(replyContext?.groupOpenId);
    const endpoint = isGroup ? `${httpUrl}/send_group_msg` : `${httpUrl}/send_private_msg`;
    const body = isGroup
      ? { group_id: Number(replyContext.groupOpenId) || replyContext.groupOpenId, message: String(content || '') }
      : { user_id: Number(replyContext.userOpenId) || replyContext.userOpenId, message: String(content || '') };

    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: httpHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`OneBot 发送失败：HTTP ${res.status} ${txt.slice(0, 140)}`);
    }
    return await res.json().catch(() => ({ ok: true }));
  }

  function scheduleReconnect() {
    if (!running) return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    status = 'reconnecting';
    const delay = backoffMs;
    backoffMs = Math.min(60_000, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      connectWs();
    }, delay);
  }

  function connectWs() {
    if (!running) return;
    const url = new URL(wsUrl);
    if (accessToken && !url.searchParams.has('access_token')) {
      url.searchParams.set('access_token', accessToken);
    }
    try {
      ws = new WebSocketCtor(url.toString());
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      backoffMs = 2000;
      status = 'online';
      lastError = '';
      void probeLoginInfo().catch(() => {});
      logger.info(`[qq-onebot] 已连接本地 OneBot WS：${wsUrl}`);
    });
    ws.addEventListener('message', (evt) => {
      try {
        const data = JSON.parse(String(evt.data));
        if (data?.self_id && !selfId) selfId = String(data.self_id);
        const env = normalizeOneBotEvent(data, {
          selfId,
          groupRequireAt,
          isOwner: opts.isOwner,
        });
        if (env) {
          Promise.resolve(opts.onEnvelope(env)).catch((err) => {
            logger.error('[qq-onebot] onEnvelope 处理异常：', err?.message || err);
          });
        }
      } catch {
        /* ignore non-json */
      }
    });
    ws.addEventListener('close', () => {
      if (running) scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      lastError = 'OneBot WS 连接断开或不可达';
      if (running) scheduleReconnect();
    });
  }

  return {
    id: 'qq-onebot',
    platform: /** @type {'qq'} */ ('qq'),
    officialLevel: /** @type {'unofficial'} */ ('unofficial'),
    riskNotice: QQ_ONEBOT_RISK_NOTICE,
    probeLoginInfo,
    sendReply,
    start() {
      logger.warn(`[qq-onebot][非官方风险提示] ${QQ_ONEBOT_RISK_NOTICE}`);
      running = true;
      status = 'connecting';
      connectWs();
    },
    stop() {
      running = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        ws = null;
      }
      status = 'stopped';
    },
    getStatus: () => ({
      adapter: 'qq-onebot',
      platform: 'qq',
      officialLevel: 'unofficial',
      riskNotice: QQ_ONEBOT_RISK_NOTICE,
      status,
      selfId,
      selfNickname,
      wsUrl,
      httpUrl,
      messageFormat,
      reportSelfMessage,
      reconnectMs: baseReconnectMs,
      apiTimeoutMs,
      heartbeatIntervalMs,
      lastError,
    }),
  };
}
