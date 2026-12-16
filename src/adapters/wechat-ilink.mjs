// @ts-check

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertChannelPolicy, createIngressEnvelope } from '../envelope.mjs';
import { renderQrSvg } from '../qrcode-svg.mjs';

export const WECHAT_ILINK_DEFAULT_BASE = 'https://ilinkai.weixin.qq.com';
export const WECHAT_ILINK_RISK_NOTICE =
  '当前微信通道使用腾讯面向 OpenClaw 提供的 iLink Bot HTTP/JSON 长轮询协议（ilinkai.weixin.qq.com），' +
  '无需 PC 客户端 Hook，但属于受限/半官方通道，存在上游策略变更、限流或会话过期（-14）风险。' +
  '本网关绝不默认启用 PC Hook / LLDB / iPad 协议等纯非官方高危方案。';

/**
 * 构造符合 iLink Bot 协议规范的请求头（每次请求生成新的随机 uint32 Base64 X-WECHAT-UIN）。
 * @param {string} [botToken]
 */
export function buildIlinkHeaders(botToken = '') {
  const randomUin = randomBytes(4).readUInt32BE(0);
  const uinB64 = Buffer.from(String(randomUin), 'utf8').toString('base64');
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    'X-WECHAT-UIN': uinB64,
  };
  if (botToken) {
    headers.AuthorizationType = 'ilink_bot_token';
    headers.Authorization = `Bearer ${botToken}`;
  }
  return headers;
}

/**
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  }
}

/**
 * 从 getupdates 返回的原始条目提取统一 IngressEnvelope。
 * @param {Record<string, any>} msg
 * @param {{ isOwner?: (senderId: string) => boolean, botName?: string, adapterId?: string }} [opts]
 */
export function normalizeIlinkMessage(msg, opts = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const senderId = String(msg.from_user_id || msg.from_userid || msg.sender_id || '').trim();
  const contextToken = String(msg.context_token || '').trim();
  if (!senderId) return null;

  let text = '';
  if (typeof msg.text === 'string') {
    text = msg.text.trim();
  } else if (Array.isArray(msg.item_list)) {
    text = msg.item_list
      .map((item) => String(item?.text_item?.text ?? item?.text ?? '').trim())
      .filter(Boolean)
      .join('\n');
  } else if (typeof msg.content === 'string') {
    text = msg.content.trim();
  }

  return createIngressEnvelope({
    platform: 'wechat',
    adapter: opts.adapterId || 'wechat-ilink',
    officialLevel: 'semi-official',
    channelType: msg.is_group === true ? 'group' : 'dm',
    channelId: String(msg.chat_id || senderId).trim(),
    senderId,
    botName: opts.botName || '微信 iLink 机器人',
    peerLabel: String(
      msg.from_nickname || msg.nickname || (msg.is_group === true ? '微信群聊' : (opts.isOwner?.(senderId) ? '管理员私聊' : '微信好友')),
    ),
    isOwner: Boolean(opts.isOwner?.(senderId)),
    text,
    attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
    replyContext: {
      contextToken,
      userOpenId: senderId,
    },
    timestampMs: Number(msg.create_time_ms || (msg.create_time ? Number(msg.create_time) * 1000 : Date.now())),
  });
}

/**
 * 创建微信 iLink Bot 长轮询适配器（半官方通道，强制校验 acknowledgeRisk）。
 *
 * @param {{
 *   acknowledgeRisk: boolean,
 *   botId?: string,
 *   botName?: string,
 *   baseUrl?: string,
 *   pollTimeoutMs?: number,
 *   stateDir: string,
 *   botToken?: string,
 *   onEnvelope: (env: import('../envelope.mjs').IngressEnvelope) => Promise<void> | void,
 *   onReauthRequired?: (reason: string) => void,
 *   isOwner?: (senderId: string) => boolean,
 *   fetchFn?: typeof fetch,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>
 * }} opts
 */
export function createWechatIlinkAdapter(opts) {
  const botId = String(opts.botId || 'default').trim().replace(/[^a-zA-Z0-9_-]+/g, '_') || 'default';
  const adapterId = botId === 'default' ? 'wechat-ilink' : `wechat-ilink:${botId}`;
  const botName = String(opts.botName || (botId === 'default' ? '微信 Bot #1' : `微信 Bot (${botId})`)).trim();

  const policy = assertChannelPolicy({
    adapter: adapterId,
    officialLevel: 'semi-official',
    acknowledgeRisk: opts.acknowledgeRisk,
    riskNotice: WECHAT_ILINK_RISK_NOTICE,
  });
  if (!policy.ok) {
    throw new Error(policy.error);
  }

  let activeBaseUrl = String(opts.baseUrl || WECHAT_ILINK_DEFAULT_BASE).replace(/\/+$/, '');
  const pollTimeoutMs = Math.max(5_000, Number(opts.pollTimeoutMs ?? 35_000));
  const sessionFile = path.join(
    path.resolve(opts.stateDir),
    botId === 'default' ? 'wechat-session.json' : `wechat-session-${botId}.json`,
  );
  const fetchFn = opts.fetchFn ?? fetch;
  const logger = opts.logger ?? console;

  let botToken = String(opts.botToken || '');
  let getUpdatesBuf = '';
  let running = false;
  let status = 'idle';
  let lastPollAt = '';
  let lastError = '';
  let backoffMs = 2000;
  /** @type {AbortController | null} */
  let activeAbort = null;

  // 尝试从受限本地状态文件恢复 session
  if (!botToken && existsSync(sessionFile)) {
    try {
      const saved = JSON.parse(readFileSync(sessionFile, 'utf8'));
      if (typeof saved?.botToken === 'string') botToken = saved.botToken;
      if (typeof saved?.getUpdatesBuf === 'string') getUpdatesBuf = saved.getUpdatesBuf;
      if (typeof saved?.baseUrl === 'string' && saved.baseUrl.trim()) {
        activeBaseUrl = saved.baseUrl.trim().replace(/\/+$/, '');
      }
    } catch {
      /* ignore corrupted state */
    }
  }

  function persistSession() {
    if (!botToken) return;
    writeJsonAtomic(sessionFile, {
      botToken,
      baseUrl: activeBaseUrl,
      getUpdatesBuf,
      updatedAt: new Date().toISOString(),
    });
  }

  function wipeSessionAndTripBreaker(reason) {
    running = false;
    botToken = '';
    getUpdatesBuf = '';
    status = 'reauth_required';
    lastError = reason;
    if (existsSync(sessionFile)) {
      try {
        unlinkSync(sessionFile);
      } catch {
        /* ignore */
      }
    }
    logger.warn(`[wechat-ilink] 触发会话过期熔断：${reason}；已停止轮询并清理游标，请重新扫码登录。`);
    opts.onReauthRequired?.(reason);
  }

  async function requestQrCode() {
    const res = await fetchFn(`${activeBaseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`, {
      method: 'GET',
      headers: buildIlinkHeaders(),
    });
    if (!res.ok) throw new Error(`get_bot_qrcode 失败：HTTP ${res.status}`);
    /** @type {Record<string, any>} */
    const body = await res.json();
    if (body?.ret && body.ret !== 0) {
      throw new Error(`get_bot_qrcode 返回错误：${body.err_msg || body.errmsg || `ret=${body.ret}`}`);
    }
    const content = String(body?.qrcode_img_content || body?.qrcode_url || '').trim();
    let qrSvg = '';
    if (content) {
      try {
        qrSvg = renderQrSvg(content);
      } catch {
        qrSvg = '';
      }
    }
    return { ...body, qrSvg };
  }

  /**
   * 轮询扫码状态（iLink 为长轮询接口，单次限时 5s，超时视为 wait，不阻塞前端）。
   * @param {string} qrcode
   */
  async function pollQrStatus(qrcode) {
    const q = String(qrcode || '').trim();
    if (!q) return { status: 'wait' };
    try {
      const res = await fetchFn(`${activeBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(q)}`, {
        method: 'GET',
        headers: {
          ...buildIlinkHeaders(),
          'iLink-App-ClientVersion': '1',
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`get_qrcode_status 失败：HTTP ${res.status}`);
      /** @type {Record<string, any>} */
      const body = await res.json();
      if (body?.bot_token) {
        botToken = String(body.bot_token);
        if (typeof body.baseurl === 'string' && body.baseurl.trim()) {
          activeBaseUrl = body.baseurl.trim().replace(/\/+$/, '');
        }
        getUpdatesBuf = '';
        status = 'authenticated';
        lastError = '';
        persistSession();
      }
      return body;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/abort|timeout/i.test(msg)) {
        return { status: 'wait' };
      }
      throw err;
    }
  }

  /**
   * 单次长轮询（便于单元测试直接调用与验证 -14 熔断）。
   */
  async function pollOnce() {
    if (!botToken) {
      status = 'reauth_required';
      return { ok: false, reason: 'missing_token' };
    }
    activeAbort = new AbortController();
    const timer = setTimeout(() => activeAbort?.abort(), pollTimeoutMs);
    try {
      const res = await fetchFn(`${activeBaseUrl}/ilink/bot/getupdates`, {
        method: 'POST',
        headers: buildIlinkHeaders(botToken),
        body: JSON.stringify({
          get_updates_buf: getUpdatesBuf,
          base_info: { channel_version: '2.4.8' },
        }),
        signal: activeAbort.signal,
      });
      lastPollAt = new Date().toISOString();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      /** @type {Record<string, any>} */
      const body = await res.json();
      const code = Number(body?.ret ?? body?.errcode ?? 0);
      if (code === -14) {
        wipeSessionAndTripBreaker('iLink 返回错误码 -14（会话已过期）');
        return { ok: false, expired: true, code: -14 };
      }
      if (code !== 0) {
        throw new Error(`iLink getupdates 返回非零码：${code}`);
      }

      backoffMs = 2000;
      status = 'online';
      lastError = '';
      if (typeof body.get_updates_buf === 'string' && body.get_updates_buf !== getUpdatesBuf) {
        getUpdatesBuf = body.get_updates_buf;
        persistSession();
      }

      const msgs = Array.isArray(body.msgs)
        ? body.msgs
        : (Array.isArray(body.messages) ? body.messages : (Array.isArray(body.item_list) ? body.item_list : []));
      for (const msg of msgs) {
        // 忽略机器人自己发出的消息（message_type === 2）
        if (Number(msg?.message_type) === 2) continue;
        const env = normalizeIlinkMessage(msg, { isOwner: opts.isOwner, botName, adapterId });
        if (env) {
          await Promise.resolve(opts.onEnvelope(env));
        }
      }
      return { ok: true, count: msgs.length };
    } finally {
      clearTimeout(timer);
      activeAbort = null;
    }
  }

  async function pollLoop() {
    while (running) {
      try {
        const r = await pollOnce();
        if (r.expired || r.reason === 'missing_token') break;
      } catch (err) {
        if (!running) break;
        const msg = err instanceof Error ? err.message : String(err);
        // 长轮询正常超时立即下一轮，不退避
        if (/abort/i.test(msg)) continue;
        status = 'degraded';
        lastError = msg;
        logger.warn(`[wechat-ilink] 轮询抖动（${backoffMs}ms 后退避重试）：${msg}`);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(60_000, backoffMs * 2);
      }
    }
  }

  /**
   * 回复微信消息：必须原样回传 context_token。
   *
   * @param {import('../envelope.mjs').ReplyContext} replyContext
   * @param {string} text
   */
  async function sendReply(replyContext, text) {
    if (!botToken) throw new Error('wechat-ilink 未登录，无法发送回复');
    const contextToken = String(replyContext?.contextToken || '').trim();
    if (!contextToken) {
      throw new Error('wechat-ilink 回复缺少必填 context_token');
    }
    const res = await fetchFn(`${activeBaseUrl}/ilink/bot/sendmessage`, {
      method: 'POST',
      headers: buildIlinkHeaders(botToken),
      body: JSON.stringify({
        msg: {
          from_user_id: '',
          to_user_id: String(replyContext.userOpenId || ''),
          client_id: `ig_${Date.now()}_${randomBytes(3).toString('hex')}`,
          message_type: 2,
          message_state: 2,
          context_token: contextToken,
          item_list: [
            {
              type: 1,
              text_item: {
                text: String(text || ''),
              },
            },
          ],
        },
        base_info: { channel_version: '2.4.8' },
      }),
    });
    if (!res.ok) {
      throw new Error(`wechat-ilink sendmessage 失败：HTTP ${res.status}`);
    }
    /** @type {Record<string, any>} */
    const body = await res.json().catch(() => ({}));
    if (Number(body?.ret ?? body?.errcode ?? 0) === -14) {
      wipeSessionAndTripBreaker('sendmessage 返回错误码 -14（会话已过期）');
      throw new Error('wechat-ilink 会话已过期（-14）');
    }
    return body;
  }

  return {
    id: adapterId,
    botId,
    botName,
    platform: /** @type {'wechat'} */ ('wechat'),
    officialLevel: /** @type {'semi-official'} */ ('semi-official'),
    riskNotice: WECHAT_ILINK_RISK_NOTICE,
    requestQrCode,
    pollQrStatus,
    pollOnce,
    sendReply,
    start() {
      logger.warn(`[${adapterId}][风险提示] ${WECHAT_ILINK_RISK_NOTICE}`);
      if (!botToken) {
        status = 'reauth_required';
        return;
      }
      running = true;
      status = 'connecting';
      void pollLoop();
    },
    stop() {
      running = false;
      activeAbort?.abort();
      status = 'stopped';
    },
    getStatus: () => ({
      adapter: adapterId,
      botId,
      botName,
      platform: 'wechat',
      officialLevel: 'semi-official',
      riskNotice: WECHAT_ILINK_RISK_NOTICE,
      status,
      hasToken: Boolean(botToken),
      hasCursor: Boolean(getUpdatesBuf),
      lastPollAt,
      lastError,
    }),
  };
}
