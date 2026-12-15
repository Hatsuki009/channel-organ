// @ts-check
// im-gateway / src/backends/dsh-engine.mjs —— DSH 会话引擎后端（零外部依赖，适配 DSH 0.2.x Web API）
//
// 安全模型（对标 qq-bridge / SnowLuma）：
//   · Owner 私聊模式（isOwner && dm）：使用 ownerPreset（默认 standard，完整 DSH 工具链），
//     工具审批（approval/request）转发至 IM 通道按短码确认放行/拒绝；
//   · 非 Owner / 群聊模式（!isOwner || group）：强制绑定 nonOwnerPreset（默认 qq-chat），
//     建会话前先校验预设存在，**绝不回退到带本地工具的默认 preset**；任何工具审批自动拒绝（fail-closed）。

import { execFile } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const pexec = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

const COOKIE_PREFIX = 'dsh-auth-';
const SECRET_BYTES = 32;
const COOKIE_LIFETIME_MS = 60 * 60 * 1000;

/**
 * @param {Buffer} buf
 */
function base64url(buf) {
  return Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * 自动解析 DSH 数据目录（不写死系统盘，优先识别 DSH_HOME 环境变量与自定义迁移目录）。
 * @returns {string}
 */
export function resolveDshHome() {
  if (process.env.DSH_HOME && existsSync(path.join(process.env.DSH_HOME, '.credentials.yaml'))) {
    return process.env.DSH_HOME;
  }
  // 从当前 im-gateway 向上两~三级寻找同盘符的 dsh-dot-home / dsh-home / .dsh（适配迁移到 Z 盘等非 C 盘场景）
  const workspaceRoot = path.resolve(THIS_DIR, '..', '..', '..', '..');
  const candidates = [
    path.join(workspaceRoot, 'dsh-dot-home'),
    path.join(workspaceRoot, 'dsh-home'),
    path.join(workspaceRoot, '.dsh'),
    process.env.DSH_HOME || '',
    path.join(os.homedir(), '.dsh'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(path.join(dir, '.credentials.yaml'))) return dir;
  }
  return path.join(os.homedir(), '.dsh');
}

/**
 * 零依赖读取 ~/.dsh/.credentials.yaml 中的 client-connection/browser-session 32 字节签名密钥。
 * @param {string} [dshHome]
 * @returns {Buffer | null}
 */
export function readDshBrowserSessionSecret(dshHome = resolveDshHome()) {
  try {
    const file = path.join(dshHome, '.credentials.yaml');
    if (!existsSync(file)) return null;
    const text = readFileSync(file, 'utf8');
    const idx = text.indexOf('client-connection/browser-session');
    if (idx < 0) return null;
    const slice = text.slice(idx, idx + 800);
    const m = /secret\s*:\s*['"]?([A-Za-z0-9_-]{40,64})['"]?/.exec(slice);
    if (!m) return null;
    const decoded = Buffer.from(m[1].replaceAll('-', '+').replaceAll('_', '/'), 'base64');
    return decoded.byteLength === SECRET_BYTES ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * 离线铸造 DSH 会话 Cookie（同时含带端口与去端口两份名，兼容 cookie-name-ignore-port 补丁）。
 * @param {string} baseUrl
 * @param {Buffer} secret
 * @returns {string}
 */
export function mintDshCookies(baseUrl, secret) {
  const authority = new URL(String(baseUrl)).host;
  if (!authority) throw new Error('DSH baseUrl 缺少 authority');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + COOKIE_LIFETIME_MS;
  const body = base64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'));
  const sig = base64url(createHmac('sha256', secret).update(body).digest());
  const makeOne = (/** @type {string} */ nameAuth) => {
    const name = COOKIE_PREFIX + base64url(createHash('sha256').update(nameAuth).digest());
    return `${name}=v1.${body}.${sig}`;
  };
  const withPort = makeOne(authority);
  const bare = authority.replace(/:\d+$/, '');
  if (!bare || bare === authority) return withPort;
  const noPort = makeOne(bare);
  return withPort === noPort ? withPort : `${withPort}; ${noPort}`;
}

/**
 * 探测指定 URL 是否为真 DSH 网关（带 Cookie 调 agentPresets/list，或未鉴权 /api/remote.mux 回 401/403）。
 * @param {string} baseUrl
 * @param {{ secret?: Buffer | null, fetchFn?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function probeDshGateway(baseUrl, opts = {}) {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = Number(opts.timeoutMs ?? 1500);
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  if (!clean) return false;
  try {
    const cookie = opts.secret ? mintDshCookies(clean, opts.secret) : '';
    const res = await fetchFn(`${clean}/api/agentPresets/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: 'agentPresets/list',
        payload: { args: {} },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 200) {
      /** @type {Record<string, any>} */
      const data = await res.json().catch(() => ({}));
      if (data?.result?.ok === true) return true;
    }
    if (res.status === 401 || res.status === 403) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 自动发现本机运行中的 DSH 桌面端/Web 网关地址（优先验证 configuredUrl，失败时扫 DSH 进程监听端口）。
 * @param {string} configuredUrl
 * @param {{ secret?: Buffer | null, fetchFn?: typeof fetch }} [opts]
 * @returns {Promise<string>}
 */
export async function discoverDshBaseUrl(configuredUrl, opts = {}) {
  const clean = String(configuredUrl || 'http://127.0.0.1:3080').replace(/\/+$/, '');
  if (await probeDshGateway(clean, opts)) return clean;

  if (process.platform === 'win32') {
    try {
      const psCmd =
        "$p = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match 'DeepSeek Harness|DSH Desktop|dsh-desktop' } | Select-Object -ExpandProperty Id; " +
        "if ($p) { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $p -contains $_.OwningProcess } | Select-Object -ExpandProperty LocalPort -Unique }";
      const { stdout } = await pexec('powershell.exe', ['-NoProfile', '-Command', psCmd], { timeout: 5000 });
      const ports = String(stdout || '')
        .split(/\r?\n/)
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
      for (const port of ports) {
        const candidate = `http://127.0.0.1:${port}`;
        if (await probeDshGateway(candidate, opts)) return candidate;
      }
    } catch {
      /* 探测失败保留配置地址 */
    }
  }
  return clean;
}

/**
 * 解析当前通道应采用的 DSH 模式与预设（严格对齐 qq-bridge 的 owner / non-owner 安全边界）。
 *
 * @param {{
 *   isOwner: boolean,
 *   channelType: 'dm' | 'group',
 *   ownerPreset?: string,
 *   nonOwnerPreset?: string
 * }} input
 */
export function resolveDshAccessPolicy(input) {
  const isOwnerMode = input.isOwner === true && input.channelType === 'dm';
  if (isOwnerMode) {
    return {
      mode: /** @type {'owner'} */ ('owner'),
      agentPreset: String(input.ownerPreset || 'standard').trim() || 'standard',
      allowTools: true,
      forwardApprovals: true,
      strictPresetRequired: false,
    };
  }
  return {
    mode: /** @type {'non-owner'} */ ('non-owner'),
    agentPreset: String(input.nonOwnerPreset || 'qq-chat').trim() || 'qq-chat',
    allowTools: false,
    forwardApprovals: false,
    strictPresetRequired: true,
  };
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
 * @param {string} filePath
 * @returns {Record<string, string>}
 */
function readMapSafe(filePath) {
  if (!existsSync(filePath)) return {};
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

const THINK_TAG_RE = /<\s*(?:think|thinking|thought|reasoning)\s*>[\s\S]*?<\s*\/\s*(?:think|thinking|thought|reasoning)\s*>/gi;

/**
 * 从 DSH assistant/message 事件中仅提取面向用户的纯文本回复（严格过滤 thinking / reasoning / tool_call 块）。
 * @param {Record<string, any>} payload
 * @returns {string}
 */
export function extractDshAssistantText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const clean = (/** @type {string} */ s) => String(s ?? '').replace(THINK_TAG_RE, '').trim();
  if (typeof payload.text === 'string' && payload.text.trim()) return clean(payload.text);
  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  if (typeof data.text === 'string' && data.text.trim()) return clean(data.text);
  const content = data.message?.content ?? data.content ?? data.parts ?? payload.message?.content ?? payload.content;
  if (typeof content === 'string') return clean(content);
  if (Array.isArray(content)) {
    return clean(
      content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (!part || typeof part !== 'object') return '';
          // 只提取正式正文块（type === 'text'），绝不混入 thinking / reasoning / thought / tool_* 块
          if (part.type === 'text') return String(part.text ?? '');
          return '';
        })
        .filter(Boolean)
        .join('\n'),
    );
  }
  return '';
}

/**
 * 创建 DSH 会话引擎客户端（支持真实 DSH 会话窗口映射、Owner/非Owner 预设隔离、工具审批转发）。
 *
 * @param {{
 *   stateDir: string,
 *   baseUrl?: string,
 *   ownerPreset?: string,
 *   nonOwnerPreset?: string,
 *   dshHome?: string,
 *   turnTimeoutMs?: number,
 *   fetchFn?: typeof fetch,
 *   WebSocketCtor?: typeof WebSocket,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>
 * }} opts
 */
export function createDshEngine(opts) {
  const sessionsFile = path.join(path.resolve(opts.stateDir), 'dsh-sessions.json');
  const fetchFn = opts.fetchFn ?? fetch;
  const WebSocketCtor = opts.WebSocketCtor ?? globalThis.WebSocket;
  const logger = opts.logger ?? console;
  const turnTimeoutMs = Math.max(10_000, Number(opts.turnTimeoutMs ?? 120_000));

  let configuredBaseUrl = String(opts.baseUrl || 'http://127.0.0.1:3080').replace(/\/+$/, '');
  let activeBaseUrl = configuredBaseUrl;
  let ownerPreset = String(opts.ownerPreset || 'standard').trim() || 'standard';
  let nonOwnerPreset = String(opts.nonOwnerPreset || 'qq-chat').trim() || 'qq-chat';
  /** @type {Record<string, string>} imSessionKey -> dshSessionId */
  const sessionMap = readMapSafe(sessionsFile);

  /**
   * 活跃中的 DSH 工具审批等待表：confirmCode -> resolver
   * @type {Map<string, { requesterId: string, toolName: string, resolve: (approved: boolean) => void }>}
   */
  const pendingApprovals = new Map();

  function getSecret() {
    return readDshBrowserSessionSecret(opts.dshHome);
  }

  async function ensureBaseUrl() {
    const secret = getSecret();
    activeBaseUrl = await discoverDshBaseUrl(configuredBaseUrl, { secret, fetchFn });
    return { baseUrl: activeBaseUrl, secret };
  }

  /**
   * 调用 DSH 一元斜杠 RPC。
   * @param {string} endpoint
   * @param {Record<string, any> | null} requestPayload
   */
  async function callRpc(endpoint, requestPayload = null) {
    const { baseUrl, secret } = await ensureBaseUrl();
    const cookie = secret ? mintDshCookies(baseUrl, secret) : '';
    const args = requestPayload === null
      ? {}
      : (endpoint === 'session/list' ? { _request: requestPayload } : { request: requestPayload });

    const res = await fetchFn(`${baseUrl}/api/${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: endpoint,
        payload: { args },
      }),
    });
    if (!res.ok) {
      throw new Error(`DSH RPC ${endpoint} 失败：HTTP ${res.status}`);
    }
    /** @type {Record<string, any>} */
    const body = await res.json();
    if (body?.result?.ok !== true) {
      const errMsg = body?.result?.error?.message || body?.result?.error?.code || '未知 DSH 错误';
      throw new Error(`DSH RPC ${endpoint} 拒绝：${errMsg}`);
    }
    return body.result.value;
  }

  /**
   * 校验非 Owner 安全预设是否真实存在（绝不静默回退到带本地工具的默认预设）。
   * @param {string} presetId
   */
  async function assertPresetExists(presetId) {
    const listVal = await callRpc('agentPresets/list', null);
    const presets = Array.isArray(listVal?.presets)
      ? listVal.presets
      : (Array.isArray(listVal) ? listVal : []);
    const found = presets.some((/** @type {any} */ p) => String(p?.id || p?.name || p) === presetId);
    if (!found) {
      throw new Error(`安全守卫拦截：DSH 中未找到非 Owner 安全预设「${presetId}」，拒绝回退到带完整工具的默认预设`);
    }
  }

  /**
   * 获取或创建对应的真实 DSH 会话窗口。
   * @param {{
   *   imSessionId: string,
   *   platform: string,
   *   channelId: string,
   *   roleId: string,
   *   isOwner: boolean,
   *   channelType: 'dm' | 'group'
   * }} ctx
   */
  async function ensureDshSession(ctx) {
    const policy = resolveDshAccessPolicy({
      isOwner: ctx.isOwner,
      channelType: ctx.channelType,
      ownerPreset,
      nonOwnerPreset,
    });

    if (sessionMap[ctx.imSessionId]) {
      return { dshSessionId: sessionMap[ctx.imSessionId], policy };
    }

    if (policy.strictPresetRequired) {
      await assertPresetExists(policy.agentPreset);
    }

    const created = await callRpc('session/create', {
      title: `[${ctx.platform.toUpperCase()}] ${ctx.channelId} · ${ctx.roleId} (${policy.mode})`,
      agentPreset: policy.agentPreset,
    });
    const dshSessionId = String(created?.sessionId || created?.id || created?.session?.id || '');
    if (!dshSessionId) {
      throw new Error('DSH session/create 未返回 sessionId');
    }
    sessionMap[ctx.imSessionId] = dshSessionId;
    writeJsonAtomic(sessionsFile, sessionMap);
    return { dshSessionId, policy };
  }

  /**
   * 向真实 DSH 会话发送消息并等待本轮回复（支持 Owner 工具审批转发与非 Owner 自动拒批）。
   *
   * @param {{
   *   imSessionId: string,
   *   platform: string,
   *   channelId: string,
   *   senderId: string,
   *   roleId: string,
   *   isOwner: boolean,
   *   channelType: 'dm' | 'group',
   *   text: string,
   *   memoryContext?: string,
   *   onApprovalPrompt?: (prompt: string) => Promise<void> | void
   * }} req
   */
  async function sendTurn(req) {
    const { dshSessionId, policy } = await ensureDshSession(req);
    const { baseUrl, secret } = await ensureBaseUrl();
    const cookie = secret ? mintDshCookies(baseUrl, secret) : '';

    const fullText = req.memoryContext
      ? `【角色：${req.roleId} | 相关记忆】\n${req.memoryContext}\n\n${req.text}`
      : req.text;

    const wsUrl = new URL('/api/remote.mux', baseUrl);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';

    return await new Promise((resolve, reject) => {
      /** @type {any} */
      const ws = new WebSocketCtor(wsUrl.toString(), cookie ? /** @type {any} */ ({ headers: { cookie } }) : undefined);
      const followStreamId = randomUUID();
      const eventsStreamId = randomUUID();
      let eventClientId = '';
      let settled = false;
      let promptSent = false;
      /** @type {string[]} */
      const chunks = [];
      let lastAssistantText = '';

      const finish = (/** @type {Error | null} */ err, /** @type {string} */ output = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (ws.readyState === 0 || ws.readyState === 1) ws.close();
        } catch {
          /* ignore */
        }
        if (err) reject(err);
        else resolve({ ok: true, dshSessionId, mode: policy.mode, agentPreset: policy.agentPreset, content: output });
      };

      const timer = setTimeout(() => {
        finish(new Error(`DSH 会话回复超时（>${Math.round(turnTimeoutMs / 1000)}s）`));
      }, turnTimeoutMs);

      ws.addEventListener('open', async () => {
        try {
          ws.send(JSON.stringify({
            type: 'open',
            streamId: followStreamId,
            endpoint: 'session/follow',
            payload: { args: { request: { address: { kind: 'session', sessionId: dshSessionId }, maxMessages: 5 } } },
          }));
          ws.send(JSON.stringify({
            type: 'open',
            streamId: eventsStreamId,
            endpoint: '$events',
            payload: { args: {} },
          }));
          if (!promptSent) {
            promptSent = true;
            await callRpc('session/prompt', {
              sessionId: dshSessionId,
              requestId: randomUUID(),
              mode: 'queue',
              content: [{ type: 'text', text: fullText }],
            });
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });

      ws.addEventListener('message', (/** @type {any} */ evt) => {
        try {
          const frame = JSON.parse(String(evt.data));
          if (frame.type !== 'item' || !frame.value) return;

          // 1. $events 逻辑流：处理工具审批
          if (frame.streamId === eventsStreamId) {
            const v = frame.value;
            if (v.type === 'ready' && v.clientId) {
              eventClientId = String(v.clientId);
              return;
            }
            if (v.type === 'waterfall' && v.event === 'approval/request' && v.agentId === dshSessionId && eventClientId) {
              const toolName = String(v.request?.toolName || 'unknown_tool');
              const eventId = String(v.eventId || '');
              const respondApproval = async (/** @type {boolean} */ approved) => {
                try {
                  await callRpc('$events/result', {
                    clientId: eventClientId,
                    eventId,
                    result: { approved },
                  });
                } catch (e) {
                  logger.warn('[dsh-engine] 回传工具审批失败：', e instanceof Error ? e.message : String(e));
                }
              };

              if (!policy.forwardApprovals) {
                void respondApproval(false);
                return;
              }
              const code = randomUUID().slice(0, 3).toUpperCase();
              pendingApprovals.set(code, {
                requesterId: req.senderId,
                toolName,
                resolve: (approved) => {
                  pendingApprovals.delete(code);
                  void respondApproval(approved);
                },
              });
              const reason = String(v.request?.reason || '').trim();
              void Promise.resolve(
                req.onApprovalPrompt?.(
                  `⚠️ DSH 工具审批请求：\`${toolName}\`${reason ? `（${reason}）` : ''}\n回复「确认 #${code}」放行，或「取消 #${code}」拒绝。`,
                ),
              );
            }
            return;
          }

          // 2. session/follow 流：收集回复并在 turn/end 收口
          if (frame.streamId === followStreamId && frame.value.type === 'event') {
            const ev = frame.value.event || frame.value;
            const evType = String(ev.type || '');
            if (evType === 'assistant/delta' || evType === 'text/delta') {
              const delta = String(ev.delta ?? ev.text ?? '');
              if (delta) chunks.push(delta);
            } else if (evType === 'assistant/message') {
              const txt = extractDshAssistantText(ev);
              if (txt) lastAssistantText = txt;
            } else if (evType === 'turn/end') {
              const finalOut = lastAssistantText || chunks.join('').trim() || '（DSH 已完成本轮处理）';
              finish(null, finalOut);
            } else if (evType === 'turn/error') {
              finish(new Error(String(ev.error?.message || ev.message || 'DSH 执行报错')));
            }
          }
        } catch {
          /* ignore malformed frame */
        }
      });

      ws.addEventListener('error', () => {
        finish(new Error('DSH remote.mux WebSocket 连接异常'));
      });
    });
  }

  /**
   * 响应来自 IM 的工具审批确认（确认 #A3F / 取消 #A3F）。
   * @param {{ decision: 'approve' | 'reject', confirmCode: string, actorId: string }} input
   */
  function resolveApproval(input) {
    const code = String(input.confirmCode || '').replace(/^#/, '').trim().toUpperCase();
    const pending = pendingApprovals.get(code);
    if (!pending) return { matched: false };
    if (pending.requesterId && input.actorId !== pending.requesterId) {
      return { matched: true, ok: false, error: '仅 Owner 发起人有权审批该 DSH 工具调用' };
    }
    pending.resolve(input.decision === 'approve');
    return { matched: true, ok: true, toolName: pending.toolName, decision: input.decision };
  }

  return {
    sendTurn,
    resolveApproval,
    async probeAndListPresets() {
      const dshHome = opts.dshHome || resolveDshHome();
      const { baseUrl, secret } = await ensureBaseUrl();
      const online = await probeDshGateway(baseUrl, { secret, fetchFn });
      /** @type {string[]} */
      let presets = [];
      if (online) {
        try {
          const listVal = await callRpc('agentPresets/list', null);
          const raw = Array.isArray(listVal?.presets)
            ? listVal.presets
            : (Array.isArray(listVal) ? listVal : []);
          presets = raw.map((/** @type {any} */ p) => String(p?.id || p?.name || p)).filter(Boolean);
        } catch {
          /* ignore */
        }
      }
      return {
        online,
        baseUrl,
        dshHome,
        hasSecret: Boolean(secret),
        presets,
      };
    },
    updateConfig(/** @type {{ baseUrl?: string, ownerPreset?: string, nonOwnerPreset?: string }} */ patch) {
      if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
        configuredBaseUrl = patch.baseUrl.trim().replace(/\/+$/, '');
      }
      if (typeof patch.ownerPreset === 'string' && patch.ownerPreset.trim()) {
        ownerPreset = patch.ownerPreset.trim();
      }
      if (typeof patch.nonOwnerPreset === 'string' && patch.nonOwnerPreset.trim()) {
        nonOwnerPreset = patch.nonOwnerPreset.trim();
      }
    },
    getStatus: () => ({
      configuredBaseUrl,
      activeBaseUrl,
      ownerPreset,
      nonOwnerPreset,
      sessionCount: Object.keys(sessionMap).length,
      pendingApprovals: pendingApprovals.size,
    }),
  };
}
