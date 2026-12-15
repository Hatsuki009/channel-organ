// @ts-check

import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { createIngressEnvelope } from '../envelope.mjs';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const PROD_API_BASE = 'https://api.sgroup.qq.com';
const SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com';

// QQ 群聊与私聊事件 Intents: GROUP_AND_C2C_EVENT (1 << 25)
const GROUP_AND_C2C_INTENT = 1 << 25;

/**
 * 按 QQ 开放平台 API v2 规范从 clientSecret 派生 32 字节 Ed25519 密钥对。
 * @param {string} clientSecret
 */
export function deriveQqEd25519KeyPair(clientSecret) {
  let seedStr = String(clientSecret ?? '');
  if (!seedStr) throw new Error('QQ clientSecret 不能为空');
  while (Buffer.byteLength(seedStr, 'utf8') < 32) {
    seedStr += seedStr;
  }
  const seed = Buffer.from(seedStr, 'utf8').subarray(0, 32);
  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/**
 * QQ Webhook 回调地址验证（op: 13）签名响应生成。
 * @param {{ plainToken: string, eventTs: string, clientSecret: string }} input
 */
export function signQqWebhookValidation(input) {
  const { privateKey } = deriveQqEd25519KeyPair(input.clientSecret);
  const msg = Buffer.from(`${String(input.eventTs ?? '')}${String(input.plainToken ?? '')}`, 'utf8');
  const signature = cryptoSign(null, msg, privateKey).toString('hex');
  return {
    plain_token: String(input.plainToken ?? ''),
    signature,
  };
}

/**
 * 校验 QQ 开放平台 API v2 Webhook 请求的 Ed25519 签名。
 * @param {{ rawBody: string | Buffer, timestamp: string, signatureHex: string, clientSecret: string }} input
 * @returns {boolean}
 */
export function verifyQqWebhookSignature(input) {
  try {
    const sigHex = String(input.signatureHex ?? '').trim();
    const ts = String(input.timestamp ?? '').trim();
    if (!sigHex || !ts || sigHex.length !== 128 || !/^[0-9a-f]+$/i.test(sigHex)) return false;
    const { publicKey } = deriveQqEd25519KeyPair(input.clientSecret);
    const bodyBuf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(String(input.rawBody ?? ''), 'utf8');
    const msg = Buffer.concat([Buffer.from(ts, 'utf8'), bodyBuf]);
    return cryptoVerify(null, msg, publicKey, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

/**
 * 将 QQ 官方 API v2 派发事件归一化为 IngressEnvelope。
 * 仅处理 GROUP_AT_MESSAGE_CREATE（群 @ 机器人）与 C2C_MESSAGE_CREATE（单聊）。
 *
 * @param {{ t?: string, d?: Record<string, any> }} event
 * @param {{ isOwner?: (senderId: string) => boolean }} [opts]
 */
export function normalizeQqDispatchEvent(event, opts = {}) {
  const eventType = String(event?.t || '');
  const d = event?.d;
  if (!d || typeof d !== 'object') return null;

  if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
    const groupOpenId = String(d.group_openid || '').trim();
    const senderId = String(d.author?.member_openid || d.author?.id || '').trim();
    if (!groupOpenId || !senderId) return null;
    // 剥离开头 @机器人 标签
    const text = String(d.content ?? '').replace(/^(?:<@!?\w+>\s*)+/, '').trim();
    return createIngressEnvelope({
      platform: 'qq',
      adapter: 'qq-official',
      officialLevel: 'official',
      channelType: 'group',
      channelId: groupOpenId,
      senderId,
      botName: 'QQ 官方机器人',
      peerLabel: String(d.group_name || 'QQ 群聊'),
      isOwner: Boolean(opts.isOwner?.(senderId)),
      text,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyContext: {
        msgId: String(d.id || ''),
        groupOpenId,
      },
      timestampMs: d.timestamp ? Date.parse(String(d.timestamp)) : Date.now(),
    });
  }

  if (eventType === 'C2C_MESSAGE_CREATE') {
    const senderId = String(d.author?.user_openid || d.author?.id || '').trim();
    if (!senderId) return null;
    const text = String(d.content ?? '').trim();
    return createIngressEnvelope({
      platform: 'qq',
      adapter: 'qq-official',
      officialLevel: 'official',
      channelType: 'dm',
      channelId: senderId,
      senderId,
      botName: 'QQ 官方机器人',
      peerLabel: String(d.author?.username || d.author?.nick || (opts.isOwner?.(senderId) ? '管理员私聊' : 'QQ 私聊好友')),
      isOwner: Boolean(opts.isOwner?.(senderId)),
      text,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyContext: {
        msgId: String(d.id || ''),
        userOpenId: senderId,
      },
      timestampMs: d.timestamp ? Date.parse(String(d.timestamp)) : Date.now(),
    });
  }

  return null;
}

/**
 * 创建 QQ 机器人开放平台 API v2 适配器（100% 官方接口）。
 *
 * @param {{
 *   appId: string,
 *   clientSecret: string,
 *   sandbox?: boolean,
 *   mode?: 'ws' | 'webhook',
 *   onEnvelope: (env: import('../envelope.mjs').IngressEnvelope) => Promise<void> | void,
 *   isOwner?: (senderId: string) => boolean,
 *   fetchFn?: typeof fetch,
 *   WebSocketCtor?: typeof WebSocket,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>
 * }} opts
 */
export function createQqOfficialAdapter(opts) {
  const apiBase = opts.sandbox ? SANDBOX_API_BASE : PROD_API_BASE;
  const fetchFn = opts.fetchFn ?? fetch;
  const WebSocketCtor = opts.WebSocketCtor ?? globalThis.WebSocket;
  const logger = opts.logger ?? console;

  let accessToken = '';
  let tokenExpiresAt = 0;
  let running = false;
  let status = 'idle';
  let lastHeartbeatAt = '';
  /** @type {WebSocket | null} */
  let ws = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeatTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;
  let lastSeq = null;
  let backoffMs = 2000;
  /** @type {Map<string, number>} */
  const msgSeqMap = new Map();

  async function getAccessToken() {
    const now = Date.now();
    if (accessToken && now < tokenExpiresAt - 120_000) {
      return accessToken;
    }
    const res = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: opts.appId, clientSecret: opts.clientSecret }),
    });
    if (!res.ok) {
      throw new Error(`QQ getAppAccessToken 失败：HTTP ${res.status}`);
    }
    /** @type {Record<string, any>} */
    const body = await res.json();
    if (!body?.access_token) {
      throw new Error(`QQ getAppAccessToken 返回异常：${JSON.stringify(body)}`);
    }
    accessToken = String(body.access_token);
    const ttlSec = Math.max(180, Number(body.expires_in || 7200));
    tokenExpiresAt = now + ttlSec * 1000;
    return accessToken;
  }

  /**
   * @param {import('../envelope.mjs').ReplyContext} replyContext
   * @param {string} content
   */
  async function sendReply(replyContext, content) {
    const token = await getAccessToken();
    const msgId = String(replyContext.msgId || '');
    const seq = (msgSeqMap.get(msgId) || 0) + 1;
    if (msgId) {
      msgSeqMap.set(msgId, seq);
      if (msgSeqMap.size > 500) {
        const firstKey = msgSeqMap.keys().next().value;
        if (firstKey !== undefined) msgSeqMap.delete(firstKey);
      }
    }

    const endpoint = replyContext.groupOpenId
      ? `${apiBase}/v2/groups/${encodeURIComponent(replyContext.groupOpenId)}/messages`
      : `${apiBase}/v2/users/${encodeURIComponent(String(replyContext.userOpenId || ''))}/messages`;

    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `QQBot ${token}`,
      },
      body: JSON.stringify({
        content: String(content || ''),
        msg_type: 0,
        ...(msgId ? { msg_id: msgId, msg_seq: seq } : {}),
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`QQ sendReply 失败：HTTP ${res.status} ${errText.slice(0, 160)}`);
    }
    return await res.json().catch(() => ({ ok: true }));
  }

  /**
   * 处理 Webhook HTTP POST 负载（含 Ed25519 签名校验与 op: 13 回调验证）。
   *
   * @param {{ rawBody: string | Buffer, headers: Record<string, string | string[] | undefined> }} req
   * @returns {Promise<{ status: number, body: Record<string, any> }>}
   */
  async function handleWebhookRequest(req) {
    const sig = String(req.headers['x-signature-ed25519'] ?? '');
    const ts = String(req.headers['x-signature-timestamp'] ?? '');
    if (!verifyQqWebhookSignature({ rawBody: req.rawBody, timestamp: ts, signatureHex: sig, clientSecret: opts.clientSecret })) {
      return { status: 401, body: { ok: false, error: 'Ed25519 签名校验失败' } };
    }
    /** @type {Record<string, any>} */
    const payload = JSON.parse(Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : String(req.rawBody));
    if (payload.op === 13) {
      return {
        status: 200,
        body: signQqWebhookValidation({
          plainToken: payload.d?.plain_token,
          eventTs: payload.d?.event_ts,
          clientSecret: opts.clientSecret,
        }),
      };
    }
    if (payload.op === 0) {
      const env = normalizeQqDispatchEvent(payload, { isOwner: opts.isOwner });
      if (env) {
        Promise.resolve(opts.onEnvelope(env)).catch((err) => {
          logger.error('[qq-official] onEnvelope 处理异常：', err?.message || err);
        });
      }
    }
    return { status: 200, body: { op: 12, d: 0 } };
  }

  function clearTimers() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (!running) return;
    clearTimers();
    status = 'reconnecting';
    const delay = backoffMs;
    backoffMs = Math.min(60_000, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      connectWs().catch((err) => {
        logger.warn('[qq-official] WS 重连失败：', err?.message || err);
        scheduleReconnect();
      });
    }, delay);
  }

  async function connectWs() {
    if (!running) return;
    const token = await getAccessToken();
    const gwRes = await fetchFn(`${apiBase}/gateway/bot`, {
      headers: { authorization: `QQBot ${token}` },
    });
    if (!gwRes.ok) {
      throw new Error(`QQ /gateway/bot 获取失败：HTTP ${gwRes.status}`);
    }
    /** @type {Record<string, any>} */
    const gw = await gwRes.json();
    if (!gw?.url) throw new Error('QQ /gateway/bot 未返回 url');

    ws = new WebSocketCtor(gw.url);
    ws.addEventListener('open', () => {
      backoffMs = 2000;
      status = 'connecting';
    });
    ws.addEventListener('message', (evt) => {
      try {
        const payload = JSON.parse(String(evt.data));
        if (typeof payload.s === 'number') lastSeq = payload.s;
        if (payload.op === 10) {
          // Hello: 发送 Identify + 启动心跳
          const interval = Math.max(10_000, Number(payload.d?.heartbeat_interval || 30_000));
          ws?.send(JSON.stringify({
            op: 2,
            d: {
              token: `QQBot ${token}`,
              intents: GROUP_AND_C2C_INTENT,
              shard: [0, 1],
            },
          }));
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          heartbeatTimer = setInterval(() => {
            if (ws && ws.readyState === 1) {
              ws.send(JSON.stringify({ op: 1, d: lastSeq }));
              lastHeartbeatAt = new Date().toISOString();
            }
          }, interval);
        } else if (payload.op === 0) {
          if (payload.t === 'READY') {
            status = 'online';
            lastHeartbeatAt = new Date().toISOString();
            logger.info('[qq-official] 官方 WS Gateway 已就绪');
            return;
          }
          const env = normalizeQqDispatchEvent(payload, { isOwner: opts.isOwner });
          if (env) {
            Promise.resolve(opts.onEnvelope(env)).catch((err) => {
              logger.error('[qq-official] onEnvelope 处理异常：', err?.message || err);
            });
          }
        } else if (payload.op === 11) {
          lastHeartbeatAt = new Date().toISOString();
        } else if (payload.op === 7 || payload.op === 9) {
          ws?.close();
        }
      } catch (err) {
        logger.warn('[qq-official] 解析 WS 消息异常：', err instanceof Error ? err.message : String(err));
      }
    });
    ws.addEventListener('close', () => {
      if (running) scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      if (running) scheduleReconnect();
    });
  }

  return {
    id: 'qq-official',
    platform: /** @type {'qq'} */ ('qq'),
    officialLevel: /** @type {'official'} */ ('official'),
    riskNotice: '',
    async start() {
      running = true;
      if (opts.mode === 'webhook') {
        status = 'online';
        return;
      }
      await connectWs();
    },
    stop() {
      running = false;
      clearTimers();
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
    sendReply,
    handleWebhookRequest,
    getStatus: () => ({
      adapter: 'qq-official',
      platform: 'qq',
      officialLevel: 'official',
      mode: opts.mode || 'ws',
      status,
      lastHeartbeatAt,
    }),
  };
}
