// @ts-check

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseImCommand } from './commands.mjs';
import { createDshEngine } from './backends/dsh-engine.mjs';
import { createLocalAgentRunner } from './backends/local-agents.mjs';
import { formatImReply, redactOutboundText } from './redact.mjs';
import { createRoomEngine } from './room-engine.mjs';
import { createSessionController } from './session-controller.mjs';

const CONSOLE_HTML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'console.html');
const ROOM_HTML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'room.html');

/**
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  writeFileSync(tmp, payload, 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, payload, 'utf8');
  }
}

/**
 * @param {string} url
 */
function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('请求体超过 2MB 限制'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} data
 */
function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

/**
 * 创建多端 IM 薄网关核心实例。
 *
 * @param {{
 *   stateDir: string,
 *   configPath?: string,
 *   initialConfig?: Record<string, any>,
 *   onReconcileChannels?: (cfg: Record<string, any>) => Promise<void> | void,
 *   backendMode?: 'dsh' | 'codex' | 'workbuddy' | 'qoder' | 'openai-compat' | 'strategy-router',
 *   dshBaseUrl?: string,
 *   ownerPreset?: string,
 *   nonOwnerPreset?: string,
 *   workspaceCwd?: string,
 *   dshEngine?: ReturnType<typeof createDshEngine>,
 *   localAgents?: ReturnType<typeof createLocalAgentRunner>,
 *   openaiBaseUrl?: string,
 *   model?: string,
 *   openaiApiKey?: string,
 *   routerUrl?: string,
 *   organUrl: string,
 *   routerAccessToken?: string,
 *   owners?: { qq?: string[], wechat?: string[] },
 *   allow?: { qq?: { users?: string[], groups?: string[] }, wechat?: { users?: string[] } },
 *   fetchFn?: typeof fetch,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>
 * }} opts
 */
export function createImGateway(opts) {
  const VALID_ENGINES = new Set(['dsh', 'codex', 'workbuddy', 'qoder', 'openai-compat', 'strategy-router']);
  let backendMode = opts.backendMode && VALID_ENGINES.has(opts.backendMode)
    ? opts.backendMode
    : (VALID_ENGINES.has(opts.initialConfig?.backend?.mode)
      ? opts.initialConfig.backend.mode
      : (opts.routerUrl && !opts.openaiBaseUrl && !opts.dshBaseUrl && !opts.initialConfig ? 'strategy-router' : 'dsh'));
  let dshBaseUrl = trimSlash(opts.dshBaseUrl || opts.initialConfig?.backend?.dshBaseUrl || 'http://127.0.0.1:3080');
  let ownerPreset = String(opts.ownerPreset || opts.initialConfig?.backend?.ownerPreset || 'standard');
  let nonOwnerPreset = String(opts.nonOwnerPreset || opts.initialConfig?.backend?.nonOwnerPreset || 'qq-chat');
  let workspaceCwd = String(opts.workspaceCwd || opts.initialConfig?.backend?.workspaceCwd || '');
  let openaiBaseUrl = trimSlash(opts.openaiBaseUrl || opts.initialConfig?.backend?.openaiBaseUrl || 'http://127.0.0.1:3740/v1');
  let defaultModel = String(opts.model || opts.initialConfig?.backend?.model || 'chat-fast');
  const openaiApiKey = String(opts.openaiApiKey || process.env.IM_GATEWAY_API_KEY || '');
  let routerUrl = trimSlash(opts.routerUrl || opts.initialConfig?.backend?.routerUrl || 'http://127.0.0.1:3742');
  const organUrl = trimSlash(opts.organUrl || 'http://127.0.0.1:3737');
  const routerToken = String(opts.routerAccessToken || '');
  const fetchFn = opts.fetchFn ?? fetch;
  const logger = opts.logger ?? console;
  const configPath = opts.configPath ? path.resolve(opts.configPath) : '';

  const dshEngine = opts.dshEngine ?? createDshEngine({
    stateDir: opts.stateDir,
    baseUrl: dshBaseUrl,
    ownerPreset,
    nonOwnerPreset,
    fetchFn,
    logger,
  });

  const localAgents = opts.localAgents ?? createLocalAgentRunner({
    stateDir: opts.stateDir,
    ...(workspaceCwd ? { defaultCwd: workspaceCwd } : {}),
  });
  if (!workspaceCwd) workspaceCwd = localAgents.getDefaultCwd();

  const roomEngine = createRoomEngine({
    stateDir: opts.stateDir,
    openaiBaseUrl,
    organUrl,
    apiKey: openaiApiKey,
    localAgents,
    fetchFn,
  });

  /** @type {Record<string, any>} */
  let runtimeConfig = opts.initialConfig
    ? JSON.parse(JSON.stringify(opts.initialConfig))
    : {
      organUrl,
      backend: { mode: backendMode, dshBaseUrl, ownerPreset, nonOwnerPreset, openaiBaseUrl, model: defaultModel, routerUrl },
      owners: opts.owners || { qq: [], wechat: [] },
      allow: opts.allow || { qq: { users: [], groups: [] }, wechat: { users: [] } },
      channels: {
        qqOfficial: { enabled: false, officialLevel: 'official', mode: 'ws', sandbox: false, appId: '', clientSecret: '' },
        wechatIlink: { enabled: false, officialLevel: 'semi-official', acknowledgeRisk: false, baseUrl: 'https://ilinkai.weixin.qq.com', pollTimeoutMs: 35000 },
      },
    };

  const sessions = createSessionController({
    stateDir: opts.stateDir,
    owners: opts.owners,
    allow: opts.allow,
    accountPolicies: runtimeConfig.accountPolicies,
  });

  /** @type {Map<string, any>} */
  const adapters = new Map();
  /** @type {Map<string, string>} key = `${platform}:${channelId}` -> pending taskId */
  const pendingConfirmTasks = new Map();

  // Tobs 风格 2 分钟快速配对认主/收录白名单状态（支持按目标 Bot 账号与用途 owner / allow_user / allow_group 自动收录）
  /** @type {{ active: boolean, code: string, roleId: string, targetAccount: string, purpose: 'owner' | 'allow_user' | 'allow_group', expiresAt: number, paired: Array<{ platform: string, channelId: string, senderId: string, channelType: string, targetAccount: string, purpose: string, at: string }> }} */
  let pairingState = { active: false, code: '', roleId: 'default', targetAccount: '__global__', purpose: 'owner', expiresAt: 0, paired: [] };
  /** @type {Array<{ platform: string, channelType: 'dm' | 'group', channelId: string, senderId: string, textPreview: string, at: string }>} */
  const recentUnpaired = [];

  /**
   * 归一化多微信 Bot 配置列表（向后兼容旧版单 wechatIlink 配置）。
   * @param {Record<string, any> | undefined} channels
   */
  function normalizeWechatBots(channels) {
    const rawList = Array.isArray(channels?.wechatBots) ? channels.wechatBots : null;
    if (rawList && rawList.length > 0) {
      return rawList.map((b, idx) => ({
        id: String(b?.id || (idx === 0 ? 'default' : `bot-${idx + 1}`)).trim() || `bot-${idx + 1}`,
        name: String(b?.name || (idx === 0 ? '微信 Bot #1' : `微信 Bot #${idx + 1}`)).trim(),
        enabled: Boolean(b?.enabled),
        officialLevel: 'semi-official',
        acknowledgeRisk: Boolean(b?.acknowledgeRisk),
        baseUrl: String(b?.baseUrl || 'https://ilinkai.weixin.qq.com'),
        pollTimeoutMs: Number(b?.pollTimeoutMs || 35000),
      }));
    }
    const wx = channels?.wechatIlink || {};
    return [{
      id: 'default',
      name: String(wx.name || '微信 Bot #1'),
      enabled: Boolean(wx.enabled),
      officialLevel: 'semi-official',
      acknowledgeRisk: Boolean(wx.acknowledgeRisk),
      baseUrl: String(wx.baseUrl || 'https://ilinkai.weixin.qq.com'),
      pollTimeoutMs: Number(wx.pollTimeoutMs || 35000),
    }];
  }

  function routerHeaders() {
    /** @type {Record<string, string>} */
    const h = { 'content-type': 'application/json' };
    if (routerToken) h.authorization = `Bearer ${routerToken}`;
    return h;
  }

  async function fetchPersonas() {
    const res = await fetchFn(`${organUrl}/api/v1/organ/personas`);
    if (!res.ok) throw new Error(`拉取角色列表失败：HTTP ${res.status}`);
    /** @type {Record<string, any>} */
    const body = await res.json();
    return Array.isArray(body?.items) ? body.items : [];
  }

  /**
   * 统一处理来自任意通道适配器的入站信封。
   *
   * @param {import('./envelope.mjs').IngressEnvelope} env
   * @param {(replyContext: import('./envelope.mjs').ReplyContext, text: string) => Promise<any>} sendReply
   */
  async function handleEnvelope(env, sendReply) {
    const adapterId = /** @type {any} */ (env).adapterId || '';
    const isOwner = env.isOwner || sessions.isOwner(env.platform, env.senderId, adapterId);
    const enriched = { ...env, isOwner, ...(adapterId ? { adapterId } : {}) };

    // 优先检查 Tobs 风格快速配对码（支持「配对 1234」、「pair 1234」或直接发 4 位纯数字「1234」；已放行账号也可借此把群或特定账号加入专属列表）
    const pairMatch = /^(?:(?:配对|绑定|pair|bind)\s+)?#?(\d{4,6})$/i.exec(enriched.text.trim());
    if (pairingState.active && Date.now() <= pairingState.expiresAt && pairMatch && pairMatch[1] === pairingState.code) {
      const targetAcc = pairingState.targetAccount && pairingState.targetAccount !== '__global__'
        ? pairingState.targetAccount
        : (adapterId && pairingState.targetAccount === '__auto__' ? adapterId : '__global__');
      const purpose = pairingState.purpose || 'owner';
      const wl = sessions.getWhitelist();
      const targetId = purpose === 'allow_group' ? enriched.channelId : enriched.senderId;

      if (targetAcc !== '__global__') {
        const policies = sessions.getAccountPolicies();
        const cur = policies[targetAcc] || {
          owners: [],
          allowUsers: [],
          allowGroups: [],
          defaultRoleId: pairingState.roleId || 'default',
          defaultClientEngine: '',
          inheritGlobal: true,
        };
        if (purpose === 'owner') {
          if (!cur.owners.includes(targetId)) cur.owners.push(targetId);
        } else if (purpose === 'allow_group') {
          if (!cur.allowGroups.includes(targetId)) cur.allowGroups.push(targetId);
        } else {
          if (!cur.allowUsers.includes(targetId)) cur.allowUsers.push(targetId);
        }
        policies[targetAcc] = cur;
        sessions.updateWhitelist({ accountPolicies: policies });
        runtimeConfig.accountPolicies = sessions.getAccountPolicies();
      } else {
        if (purpose === 'owner') {
          if (enriched.platform === 'qq' && !wl.owners.qq.includes(targetId)) wl.owners.qq.push(targetId);
          if (enriched.platform === 'wechat' && !wl.owners.wechat.includes(targetId)) wl.owners.wechat.push(targetId);
          sessions.updateWhitelist({ owners: wl.owners });
          runtimeConfig.owners = sessions.getWhitelist().owners;
        } else if (purpose === 'allow_group') {
          if (enriched.platform === 'qq' && !wl.allow.qq.groups.includes(targetId)) wl.allow.qq.groups.push(targetId);
          sessions.updateWhitelist({ allow: wl.allow });
          runtimeConfig.allow = sessions.getWhitelist().allow;
        } else {
          if (enriched.platform === 'qq' && !wl.allow.qq.users.includes(targetId)) wl.allow.qq.users.push(targetId);
          if (enriched.platform === 'wechat' && !wl.allow.wechat.users.includes(targetId)) wl.allow.wechat.users.push(targetId);
          sessions.updateWhitelist({ allow: wl.allow });
          runtimeConfig.allow = sessions.getWhitelist().allow;
        }
      }
      if (configPath) writeJsonAtomic(configPath, runtimeConfig);
      const bound = sessions.switchRole({ ...enriched, isOwner: purpose === 'owner' || enriched.isOwner }, pairingState.roleId || 'default');
      pairingState.paired.push({
        platform: enriched.platform,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        channelType: enriched.channelType,
        targetAccount: targetAcc,
        purpose,
        at: new Date().toISOString(),
      });
      pairingState.active = false;
      const purposeLabel = purpose === 'owner' ? '管理员（Owner）' : (purpose === 'allow_group' ? '群聊白名单' : '私聊白名单');
      const scopeLabel = targetAcc === '__global__' ? '全局默认' : `账号 ${targetAcc}`;
      await sendReply(
        enriched.replyContext,
        `✅ 快速配对成功！\n已收录至【${scopeLabel}】的${purposeLabel}\n识别 ID：${targetId}\n绑定角色：${bound.activeRoleId}\n共享事实：${bound.shareFacts ? '开启' : '关闭'}`,
      );
      sessions.recordAudit({
        platform: enriched.platform,
        channelType: enriched.channelType,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        roleId: bound.activeRoleId,
        shareFacts: bound.shareFacts,
        action: `pair:${purpose}`,
        summary: `通过配对码收录至 ${scopeLabel}（${purposeLabel}）`,
      });
      return { handled: true, paired: true, binding: bound };
    }

    if (!sessions.isAllowed(enriched)) {
      // 记录最近被拦截的陌生入站 ID，便于用户在控制台一键认领
      const existIdx = recentUnpaired.findIndex((x) => x.platform === enriched.platform && x.senderId === enriched.senderId && x.channelId === enriched.channelId);
      if (existIdx >= 0) recentUnpaired.splice(existIdx, 1);
      recentUnpaired.unshift({
        platform: enriched.platform,
        channelType: enriched.channelType,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        textPreview: enriched.text.slice(0, 40),
        at: new Date().toISOString(),
      });
      if (recentUnpaired.length > 10) recentUnpaired.length = 10;

      sessions.recordAudit({
        platform: enriched.platform,
        channelType: enriched.channelType,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        roleId: '-',
        shareFacts: false,
        action: 'denied',
        summary: '未在白名单内，已拦截',
      });
      return { handled: false, reason: 'denied' };
    }

    const channelKey = `${enriched.platform}:${enriched.channelId}`;
    const cmd = parseImCommand(enriched.text);

    if (cmd) {
      if (cmd.kind === 'role') {
        try {
          const personas = await fetchPersonas();
          const target = personas.find((/** @type {Record<string, any>} */ p) => p.id === cmd.roleId);
          if (!target) {
            const avail = personas.map((/** @type {Record<string, any>} */ p) => p.id).join(', ') || 'default';
            await sendReply(enriched.replyContext, `未找到角色「${cmd.roleId}」。可用角色：${avail}`);
            return { handled: true, command: 'role', ok: false };
          }
          const next = sessions.switchRole(enriched, target.id, { defaultShareFacts: target.shareFacts });
          const modeLabel = next.shareFacts ? '开启（共享全局事实）' : '关闭（严格隔离）';
          const reply = `已切换角色：${target.name}（${target.id}）\n共享事实：${modeLabel}\n会话轮次已重置（epoch=${next.epoch}）`;
          await sendReply(enriched.replyContext, reply);
          sessions.recordAudit({
            platform: enriched.platform,
            channelType: enriched.channelType,
            channelId: enriched.channelId,
            senderId: enriched.senderId,
            roleId: next.activeRoleId,
            shareFacts: next.shareFacts,
            action: 'cmd:role',
            summary: `切换至 ${target.id} (epoch=${next.epoch})`,
          });
          return { handled: true, command: 'role', ok: true, binding: next };
        } catch (err) {
          await sendReply(enriched.replyContext, `切换角色失败：${err instanceof Error ? err.message : String(err)}`);
          return { handled: true, command: 'role', ok: false };
        }
      }

      if (cmd.kind === 'facts') {
        if (!enriched.isOwner) {
          await sendReply(enriched.replyContext, '仅管理员（Owner）可调整共享事实开关。');
          return { handled: true, command: 'facts', ok: false };
        }
        const next = sessions.setShareFacts(enriched, cmd.enabled);
        const reply = `共享事实开关已${next.shareFacts ? '开启' : '关闭（严格隔离全局事实）'}，会话已重置（epoch=${next.epoch}）。`;
        await sendReply(enriched.replyContext, reply);
        sessions.recordAudit({
          platform: enriched.platform,
          channelType: enriched.channelType,
          channelId: enriched.channelId,
          senderId: enriched.senderId,
          roleId: next.activeRoleId,
          shareFacts: next.shareFacts,
          action: 'cmd:facts',
          summary: `shareFacts=${next.shareFacts}`,
        });
        return { handled: true, command: 'facts', ok: true, binding: next };
      }

      if (cmd.kind === 'reset') {
        const next = sessions.resetSession(enriched);
        await sendReply(enriched.replyContext, `已清空当前短期上下文窗口（角色：${next.activeRoleId}，epoch=${next.epoch}）。`);
        return { handled: true, command: 'reset', ok: true, binding: next };
      }

      if (cmd.kind === 'status') {
        const b = sessions.getBinding(enriched);
        const pendingId = pendingConfirmTasks.get(channelKey) || '无';
        await sendReply(
          enriched.replyContext,
          `当前通道：${enriched.platform}/${enriched.channelType}\n角色：${b.activeRoleId}\n共享事实：${b.shareFacts ? '开启' : '关闭'}\n会话 epoch：${b.epoch}\n待确认任务：${pendingId}`,
        );
        return { handled: true, command: 'status', ok: true };
      }

      if (cmd.kind === 'room') {
        try {
          const { room, consensus } = await roomEngine.runHeadlessForIm({
            topic: cmd.topic,
            maxTurns: 4,
          });
          const seatsText = room.seats.map((s) => `${s.name}(${s.model})`).join(' × ');
          const summary = formatImReply(
            `💬 多模型讨论室已完成（${room.turnCount} 轮 · ${seatsText}）\n\n${consensus}\n\n完整记录可在本地查看：http://127.0.0.1:3737/ext/im-gateway/room`,
            {
              maxChars: 1500,
              shareFacts: sessions.getBinding(enriched).shareFacts,
              channelType: enriched.channelType,
            },
          );
          await sendReply(enriched.replyContext, summary);
          return { handled: true, command: 'room', ok: true, roomId: room.id };
        } catch (err) {
          await sendReply(enriched.replyContext, `多模型讨论室执行失败：${err instanceof Error ? err.message : String(err)}`);
          return { handled: true, command: 'room', ok: false };
        }
      }

      if (cmd.kind === 'stop') {
        const runningRooms = roomEngine.listRooms().filter((r) => r.status === 'running' || r.status === 'paused');
        for (const r of runningRooms) roomEngine.stopRoom(r.id);
        await sendReply(enriched.replyContext, runningRooms.length ? `已停止 ${runningRooms.length} 个进行中的多模型讨论室。` : '当前没有进行中的讨论室。');
        return { handled: true, command: 'stop', ok: true };
      }

      if (cmd.kind === 'engine') {
        if (!enriched.isOwner) {
          await sendReply(enriched.replyContext, '仅管理员（Owner）可切换当前会话接入的客户端引擎。');
          return { handled: true, command: 'engine', ok: false };
        }
        const next = sessions.setClientEngine(enriched, cmd.engine);
        const eff = next.clientEngine || backendMode;
        await sendReply(enriched.replyContext, `已将当前会话接入客户端切换为：${eff}（epoch=${next.epoch}，后续消息将持续复用该客户端的持久化会话与工具能力）。`);
        return { handled: true, command: 'engine', ok: true, binding: next };
      }

      if (cmd.kind === 'agent') {
        if (!enriched.isOwner || enriched.channelType !== 'dm') {
          await sendReply(enriched.replyContext, `安全守卫拦截：仅管理员（Owner）私聊允许远程调用本机 ${cmd.agentId}。`);
          return { handled: true, command: 'agent', ok: false };
        }
        try {
          const out = await localAgents.runAgent(cmd.agentId, {
            prompt: cmd.prompt,
            isOwner: true,
          });
          const formatted = formatImReply(
            `[${out.label} · ${Math.round(out.latencyMs / 100) / 10}s]\n${out.content}`,
            {
              maxChars: 1500,
              shareFacts: sessions.getBinding(enriched).shareFacts,
              channelType: enriched.channelType,
            },
          );
          await sendReply(enriched.replyContext, formatted);
          sessions.recordAudit({
            platform: enriched.platform,
            channelType: enriched.channelType,
            channelId: enriched.channelId,
            senderId: enriched.senderId,
            roleId: sessions.getBinding(enriched).activeRoleId,
            shareFacts: sessions.getBinding(enriched).shareFacts,
            action: `agent:${cmd.agentId}`,
            summary: formatted.slice(0, 120),
          });
          return { handled: true, command: 'agent', ok: true, agentId: cmd.agentId };
        } catch (err) {
          await sendReply(enriched.replyContext, `调用 ${cmd.agentId} 失败：${err instanceof Error ? err.message : String(err)}`);
          return { handled: true, command: 'agent', ok: false };
        }
      }

      if (cmd.kind === 'confirm') {
        // 优先检查 DSH 工具审批挂起队列
        const dshApproval = dshEngine.resolveApproval({
          decision: cmd.decision,
          confirmCode: cmd.confirmCode,
          actorId: enriched.senderId,
        });
        if (dshApproval.matched) {
          if (dshApproval.ok) {
            await sendReply(
              enriched.replyContext,
              cmd.decision === 'approve'
                ? `已放行 DSH 工具调用「${dshApproval.toolName}」（#${cmd.confirmCode}）。`
                : `已拒绝 DSH 工具调用「${dshApproval.toolName}」（#${cmd.confirmCode}）。`,
            );
          } else {
            await sendReply(enriched.replyContext, `审批失败：${dshApproval.error}`);
          }
          return { handled: true, command: 'confirm', ok: Boolean(dshApproval.ok) };
        }

        const taskId = pendingConfirmTasks.get(channelKey);
        if (!taskId) {
          await sendReply(enriched.replyContext, `当前没有待确认的高危任务（#${cmd.confirmCode}）。`);
          return { handled: true, command: 'confirm', ok: false };
        }
        const res = await fetchFn(`${routerUrl}/api/v1/tasks/${encodeURIComponent(taskId)}/confirm`, {
          method: 'POST',
          headers: routerHeaders(),
          body: JSON.stringify({
            decision: cmd.decision,
            confirmCode: cmd.confirmCode,
            actorId: enriched.senderId,
          }),
        });
        /** @type {Record<string, any>} */
        const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
        if (body.ok) {
          pendingConfirmTasks.delete(channelKey);
          await sendReply(
            enriched.replyContext,
            cmd.decision === 'approve'
              ? `已确认放行高危任务（#${cmd.confirmCode}），后台继续执行。`
              : `已拒绝并终止高危任务（#${cmd.confirmCode}）。`,
          );
        } else {
          await sendReply(enriched.replyContext, `确认失败：${body.error || '未知错误'}`);
        }
        return { handled: true, command: 'confirm', ok: Boolean(body.ok) };
      }
    }

    // 常规消息：优先采用该会话独立绑定的 clientEngine，否则走全局 backendMode（支持 dsh / codex / workbuddy / qoder / openai-compat / strategy-router）
    const { binding, sessionId, sessionTag } = sessions.resolveSessionCoords(enriched);
    const activeEngine = binding.clientEngine && VALID_ENGINES.has(binding.clientEngine)
      ? binding.clientEngine
      : backendMode;
    /** @type {Record<string, any>} */
    let result;

    if (activeEngine === 'codex' || activeEngine === 'workbuddy' || activeEngine === 'qoder') {
      const isOwnerDm = enriched.isOwner === true && enriched.channelType === 'dm';
      if (!isOwnerDm && activeEngine === 'qoder') {
        result = { ok: false, error: '安全守卫拦截：Qoder 客户端会话仅允许管理员（Owner）私聊使用，群聊请切换为 DSH 或 OpenAI 兼容模式。' };
      } else {
        // 仅走 memory-core 公开 HTTP 召回角色作用域记忆（shareFacts=false 强制收紧隔离）
        let memorySnippet = '';
        try {
          const recRes = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: enriched.text,
              personaId: binding.activeRoleId,
              ...(binding.shareFacts === false ? { shareFactsOverride: false } : {}),
              fidelity: 'essence',
              limit: 6,
            }),
          });
          if (recRes.ok) {
            /** @type {Record<string, any>} */
            const recBody = await recRes.json().catch(() => ({}));
            const items = Array.isArray(recBody?.items) ? recBody.items : [];
            if (items.length > 0) {
              memorySnippet = items.map((/** @type {Record<string, any>} */ it) => `- [${it.kind || 'work'}] ${it.text}`).join('\n');
            }
          }
        } catch {
          /* ignore */
        }
        const promptWithMem = memorySnippet
          ? `【角色：${binding.activeRoleId} | 相关记忆】\n${memorySnippet}\n\n${enriched.text}`
          : enriched.text;
        try {
          const out = await localAgents.sendSessionTurn(activeEngine, {
            imSessionId: sessionId,
            prompt: promptWithMem,
            cwd: workspaceCwd,
            isOwner: isOwnerDm,
          });
          result = { ok: true, content: out.content, artifacts: [] };
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    } else if (activeEngine === 'dsh') {
      // 1. 仅走 memory-core 公开 HTTP 召回角色作用域记忆（shareFacts=false 强制收紧隔离）
      let memorySnippet = '';
      try {
        const recRes = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: enriched.text,
            personaId: binding.activeRoleId,
            ...(binding.shareFacts === false ? { shareFactsOverride: false } : {}),
            fidelity: 'essence',
            limit: 6,
          }),
        });
        if (recRes.ok) {
          /** @type {Record<string, any>} */
          const recBody = await recRes.json().catch(() => ({}));
          const items = Array.isArray(recBody?.items) ? recBody.items : [];
          if (items.length > 0) {
            memorySnippet = items.map((/** @type {Record<string, any>} */ it) => `- [${it.kind || 'work'}] ${it.text}`).join('\n');
          }
        }
      } catch {
        /* 记忆服务不可达时静默降级 */
      }

      try {
        const dshOut = await dshEngine.sendTurn({
          imSessionId: sessionId,
          platform: enriched.platform,
          channelId: enriched.channelId,
          senderId: enriched.senderId,
          roleId: binding.activeRoleId,
          isOwner: enriched.isOwner,
          channelType: enriched.channelType,
          text: enriched.text,
          memoryContext: memorySnippet,
          onApprovalPrompt: async (prompt) => {
            await sendReply(enriched.replyContext, prompt);
          },
        });
        result = { ok: true, content: dshOut.content, artifacts: [] };
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    } else if (activeEngine === 'openai-compat') {
      // 1. 仅走 memory-core 公开 HTTP 召回角色作用域记忆（shareFacts=false 强制收紧隔离）
      let memorySnippet = '';
      try {
        const recRes = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: enriched.text,
            personaId: binding.activeRoleId,
            ...(binding.shareFacts === false ? { shareFactsOverride: false } : {}),
            fidelity: 'essence',
            limit: 6,
          }),
        });
        if (recRes.ok) {
          /** @type {Record<string, any>} */
          const recBody = await recRes.json().catch(() => ({}));
          const items = Array.isArray(recBody?.items) ? recBody.items : [];
          if (items.length > 0) {
            memorySnippet = items.map((/** @type {Record<string, any>} */ it) => `- [${it.kind || 'work'}] ${it.text}`).join('\n');
          }
        }
      } catch {
        /* 记忆服务不可达时静默降级 */
      }

      /** @type {Array<{ role: string, content: string }>} */
      const messages = [];
      const sysParts = [`当前角色 ID：${binding.activeRoleId}。请直接简洁回复，不要输出多余模板。`];
      if (memorySnippet) sysParts.push(`【相关记忆】\n${memorySnippet}`);
      messages.push({ role: 'system', content: sysParts.join('\n\n') });
      messages.push({ role: 'user', content: enriched.text });

      /** @type {Record<string, string>} */
      const headers = {
        'content-type': 'application/json',
        'x-cg-session-id': sessionId,
      };
      if (openaiApiKey) headers.authorization = `Bearer ${openaiApiKey}`;

      const chatRes = await fetchFn(`${openaiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: defaultModel,
          messages,
        }),
      });
      /** @type {Record<string, any>} */
      const chatBody = await chatRes.json().catch(() => ({}));
      const replyText = String(chatBody?.choices?.[0]?.message?.content ?? '').trim();
      result = chatRes.ok && replyText
        ? { ok: true, content: replyText, artifacts: [] }
        : { ok: false, error: chatBody?.error?.message || `上游模型返回 HTTP ${chatRes.status}` };
    } else {
      const dispatchRes = await fetchFn(`${routerUrl}/api/v1/dispatch`, {
        method: 'POST',
        headers: routerHeaders(),
        body: JSON.stringify({
          instruction: enriched.text,
          sessionId,
          personaId: binding.activeRoleId,
          shareFacts: binding.shareFacts,
          sessionTag,
          requesterId: enriched.senderId,
        }),
      });
      result = await dispatchRes.json().catch(() => ({ ok: false, error: `router HTTP ${dispatchRes.status}` }));
    }

    if (result?.pendingConfirm?.confirmCode && result?.taskId) {
      pendingConfirmTasks.set(channelKey, String(result.taskId));
      const prompt = redactOutboundText(
        `⚠️ 高危操作待确认：${result.pendingConfirm.confirmPrompt}\n回复「确认 #${result.pendingConfirm.confirmCode}」放行，或「取消 #${result.pendingConfirm.confirmCode}」终止。`,
        { shareFacts: binding.shareFacts, channelType: enriched.channelType },
      );
      await sendReply(enriched.replyContext, prompt);
      return { handled: true, waitingConfirm: true, taskId: result.taskId };
    }

    const rawReply = result.ok
      ? String(result.content || result.output || '任务已完成。')
      : `执行失败：${result.error || '未知错误'}`;

    const formatted = formatImReply(rawReply, {
      artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
      maxChars: 1500,
      dashboardUrl: routerUrl,
      shareFacts: binding.shareFacts,
      channelType: enriched.channelType,
    });
    await sendReply(enriched.replyContext, formatted);

    sessions.recordAudit({
      platform: enriched.platform,
      channelType: enriched.channelType,
      channelId: enriched.channelId,
      senderId: enriched.senderId,
      roleId: binding.activeRoleId,
      shareFacts: binding.shareFacts,
      action: result.ok ? 'dispatch:ok' : 'dispatch:fail',
      summary: formatted.slice(0, 120),
    });

    return { handled: true, ok: Boolean(result.ok), reply: formatted };
  }

  /**
   * @param {any} adapter
   */
  function registerAdapter(adapter) {
    adapters.set(adapter.id, adapter);
  }

  /**
   * 创建本地回环控制面 HTTP 服务（默认绑定 127.0.0.1:3743），供 strategy-router 面板消费。
   * @param {{ host?: string, port?: number }} [srvOpts]
   */
  function createControlServer(srvOpts = {}) {
    const host = srvOpts.host || '127.0.0.1';
    const port = Number(srvOpts.port ?? 3743);

    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', `http://${host}:${port}`);

        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
          if (existsSync(CONSOLE_HTML_PATH)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(readFileSync(CONSOLE_HTML_PATH, 'utf8'));
            return;
          }
        }

        if (req.method === 'GET' && (url.pathname === '/room' || url.pathname === '/room.html')) {
          if (existsSync(ROOM_HTML_PATH)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(readFileSync(ROOM_HTML_PATH, 'utf8'));
            return;
          }
        }

        // === 多模型自主讨论室 HTTP / SSE 路由 ===
        if (req.method === 'GET' && url.pathname === '/api/v1/room/meta') {
          const [models, personas] = await Promise.all([
            roomEngine.listModels(),
            fetchPersonas().catch(() => [{ id: 'default', name: '默认角色', shareFacts: true }]),
          ]);
          sendJson(res, 200, { ok: true, templates: roomEngine.getAllTemplates(), models, personas });
          return;
        }

        if (url.pathname === '/api/v1/room/templates' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, templates: roomEngine.getAllTemplates() });
          return;
        }

        if (url.pathname === '/api/v1/room/templates' && req.method === 'POST') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const tpl = roomEngine.saveTemplate({
            id: body.id,
            label: body.label,
            desc: body.desc,
            mode: body.mode,
            maxTurns: body.maxTurns,
            seats: body.seats,
          });
          sendJson(res, 200, { ok: true, template: tpl, templates: roomEngine.getAllTemplates() });
          return;
        }

        const tplDelMatch = /^\/api\/v1\/room\/templates\/([^/]+)$/.exec(url.pathname);
        if (tplDelMatch && req.method === 'DELETE') {
          const tplId = decodeURIComponent(tplDelMatch[1]);
          sendJson(res, 200, roomEngine.deleteTemplate(tplId));
          return;
        }

        if (url.pathname === '/api/v1/rooms' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, rooms: roomEngine.listRooms() });
          return;
        }

        if (url.pathname === '/api/v1/rooms' && req.method === 'POST') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const room = roomEngine.createRoom({
            title: body.title,
            topic: body.topic,
            templateId: body.templateId,
            mode: body.mode,
            maxTurns: body.maxTurns,
            seats: body.seats,
          });
          sendJson(res, 200, { ok: true, room });
          return;
        }

        const roomStreamMatch = /^\/api\/v1\/rooms\/([^/]+)\/stream$/.exec(url.pathname);
        if (roomStreamMatch && req.method === 'GET') {
          const roomId = decodeURIComponent(roomStreamMatch[1]);
          const room = roomEngine.getRoom(roomId);
          if (!room) {
            sendJson(res, 404, { ok: false, error: `讨论室不存在：${roomId}` });
            return;
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          });
          const writeEvt = (/** @type {string} */ type, /** @type {any} */ data) => {
            res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          };
          writeEvt('room_state', room);
          const unsub = roomEngine.subscribe(roomId, (evt) => writeEvt(evt.type, evt.data));
          const hb = setInterval(() => res.write(': ping\n\n'), 15_000);
          req.on('close', () => {
            clearInterval(hb);
            unsub();
          });
          return;
        }

        const roomActionMatch = /^\/api\/v1\/rooms\/([^/]+)\/(start|pause|stop|interject|consensus|remember|export)$/.exec(url.pathname);
        if (roomActionMatch) {
          const roomId = decodeURIComponent(roomActionMatch[1]);
          const action = roomActionMatch[2];
          if (action === 'export' && req.method === 'GET') {
            const md = roomEngine.exportMarkdown(roomId);
            res.writeHead(200, {
              'content-type': 'text/markdown; charset=utf-8',
              'content-disposition': `attachment; filename="${roomId}.md"`,
            });
            res.end(md);
            return;
          }
          if (req.method === 'POST') {
            const raw = await readRawBody(req);
            /** @type {Record<string, any>} */
            const body = JSON.parse(raw.toString('utf8') || '{}');
            if (action === 'start') {
              const room = await roomEngine.startRoom(roomId, { additionalTurns: body.additionalTurns });
              sendJson(res, 200, { ok: true, room });
              return;
            }
            if (action === 'pause') {
              sendJson(res, 200, { ok: true, room: roomEngine.pauseRoom(roomId) });
              return;
            }
            if (action === 'stop') {
              sendJson(res, 200, { ok: true, room: roomEngine.stopRoom(roomId) });
              return;
            }
            if (action === 'interject') {
              const out = roomEngine.interject(roomId, { text: body.text, targetSeatId: body.targetSeatId });
              sendJson(res, 200, { ok: true, ...out });
              return;
            }
            if (action === 'consensus') {
              const out = await roomEngine.synthesizeConsensus(roomId, {
                writeToMemory: body.writeToMemory === true,
                model: body.model,
              });
              sendJson(res, 200, { ok: true, ...out });
              return;
            }
            if (action === 'remember') {
              const out = await roomEngine.rememberMessage(roomId, String(body.msgId || ''));
              sendJson(res, 200, out);
              return;
            }
          }
        }

        const roomItemMatch = /^\/api\/v1\/rooms\/([^/]+)$/.exec(url.pathname);
        if (roomItemMatch) {
          const roomId = decodeURIComponent(roomItemMatch[1]);
          if (req.method === 'GET') {
            const room = roomEngine.getRoom(roomId);
            if (!room) { sendJson(res, 404, { ok: false, error: `讨论室不存在：${roomId}` }); return; }
            sendJson(res, 200, { ok: true, room });
            return;
          }
          if (req.method === 'PATCH') {
            const raw = await readRawBody(req);
            /** @type {Record<string, any>} */
            const body = JSON.parse(raw.toString('utf8') || '{}');
            const room = roomEngine.updateRoom(roomId, body);
            sendJson(res, 200, { ok: true, room });
            return;
          }
          if (req.method === 'DELETE') {
            sendJson(res, 200, roomEngine.deleteRoom(roomId));
            return;
          }
        }

        if (req.method === 'GET' && url.pathname === '/health') {
          sendJson(res, 200, {
            ok: true,
            service: 'im-gateway',
            backendMode,
            adapters: [...adapters.values()].map((a) => a.getStatus()),
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/personas') {
          try {
            const items = await fetchPersonas();
            sendJson(res, 200, { ok: true, items });
          } catch {
            sendJson(res, 200, { ok: true, items: [{ id: 'default', name: '默认角色', shareFacts: true }] });
          }
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/config') {
          const qq = runtimeConfig.channels?.qqOfficial || {};
          const ob = runtimeConfig.channels?.qqOneBot || {};
          const wx = runtimeConfig.channels?.wechatIlink || {};
          const envSecret = process.env[qq.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET'] || '';
          const envAppId = process.env[qq.appIdEnv || 'QQ_BOT_APP_ID'] || '';
          sendJson(res, 200, {
            ok: true,
            config: {
              organUrl,
              backend: { mode: backendMode, dshBaseUrl, ownerPreset, nonOwnerPreset, workspaceCwd, openaiBaseUrl, model: defaultModel, routerUrl },
              dshStatus: dshEngine.getStatus(),
              owners: sessions.getWhitelist().owners,
              allow: sessions.getWhitelist().allow,
              accountPolicies: sessions.getAccountPolicies(),
              channels: {
                qqOfficial: {
                  enabled: Boolean(qq.enabled),
                  officialLevel: 'official',
                  mode: qq.mode === 'webhook' ? 'webhook' : 'ws',
                  sandbox: Boolean(qq.sandbox),
                  appId: String(qq.appId || envAppId || ''),
                  hasClientSecret: Boolean(qq.clientSecret || envSecret),
                },
                qqOneBot: {
                  enabled: Boolean(ob.enabled),
                  officialLevel: 'unofficial',
                  acknowledgeRisk: Boolean(ob.acknowledgeRisk),
                  wsUrl: String(ob.wsUrl || 'ws://127.0.0.1:3001'),
                  httpUrl: String(ob.httpUrl || 'http://127.0.0.1:3000'),
                  webuiUrl: String(ob.webuiUrl || 'http://127.0.0.1:5099'),
                  hasAccessToken: Boolean(ob.accessToken),
                  groupRequireAt: ob.groupRequireAt !== false,
                  messageFormat: ob.messageFormat === 'string' ? 'string' : 'array',
                  reportSelfMessage: ob.reportSelfMessage === true,
                  reconnectMs: Number(ob.reconnectMs ?? 5000),
                  apiTimeoutMs: Number(ob.apiTimeoutMs ?? 15000),
                  heartbeatIntervalMs: Number(ob.heartbeatIntervalMs ?? 30000),
                },
                wechatIlink: {
                  enabled: Boolean(wx.enabled),
                  officialLevel: 'semi-official',
                  acknowledgeRisk: Boolean(wx.acknowledgeRisk),
                  baseUrl: String(wx.baseUrl || 'https://ilinkai.weixin.qq.com'),
                  pollTimeoutMs: Number(wx.pollTimeoutMs || 35000),
                },
                wechatBots: normalizeWechatBots(runtimeConfig.channels),
              },
            },
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/config') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const patch = JSON.parse(raw.toString('utf8') || '{}');
          if (patch.backend && typeof patch.backend === 'object') {
            if (VALID_ENGINES.has(patch.backend.mode)) {
              backendMode = patch.backend.mode;
            }
            if (typeof patch.backend.dshBaseUrl === 'string' && patch.backend.dshBaseUrl.trim()) {
              dshBaseUrl = trimSlash(patch.backend.dshBaseUrl.trim());
            }
            if (typeof patch.backend.ownerPreset === 'string' && patch.backend.ownerPreset.trim()) {
              ownerPreset = patch.backend.ownerPreset.trim();
            }
            if (typeof patch.backend.nonOwnerPreset === 'string' && patch.backend.nonOwnerPreset.trim()) {
              nonOwnerPreset = patch.backend.nonOwnerPreset.trim();
            }
            if (typeof patch.backend.workspaceCwd === 'string' && patch.backend.workspaceCwd.trim()) {
              workspaceCwd = patch.backend.workspaceCwd.trim();
              localAgents.setDefaultCwd(workspaceCwd);
            }
            dshEngine.updateConfig({ baseUrl: dshBaseUrl, ownerPreset, nonOwnerPreset });
            if (typeof patch.backend.openaiBaseUrl === 'string' && patch.backend.openaiBaseUrl.trim()) {
              openaiBaseUrl = trimSlash(patch.backend.openaiBaseUrl.trim());
            }
            if (typeof patch.backend.model === 'string' && patch.backend.model.trim()) {
              defaultModel = patch.backend.model.trim();
            }
            if (typeof patch.backend.routerUrl === 'string' && patch.backend.routerUrl.trim()) {
              routerUrl = trimSlash(patch.backend.routerUrl.trim());
            }
            runtimeConfig.backend = { mode: backendMode, dshBaseUrl, ownerPreset, nonOwnerPreset, workspaceCwd, openaiBaseUrl, model: defaultModel, routerUrl };
          }
          if (patch.owners || patch.allow || patch.accountPolicies) {
            sessions.updateWhitelist({
              owners: patch.owners,
              allow: patch.allow,
              accountPolicies: patch.accountPolicies,
            });
            const wl = sessions.getWhitelist();
            runtimeConfig.owners = wl.owners;
            runtimeConfig.allow = wl.allow;
            runtimeConfig.accountPolicies = wl.accountPolicies;
          }
          if (patch.channels && typeof patch.channels === 'object') {
            runtimeConfig.channels = runtimeConfig.channels || {};
            if (patch.channels.qqOfficial && typeof patch.channels.qqOfficial === 'object') {
              const prevQq = runtimeConfig.channels.qqOfficial || {};
              const nextQq = { ...prevQq, ...patch.channels.qqOfficial };
              // 留空 clientSecret 时保留已有密钥，不误清空
              if (!patch.channels.qqOfficial.clientSecret) {
                nextQq.clientSecret = prevQq.clientSecret || '';
              }
              runtimeConfig.channels.qqOfficial = nextQq;
            }
            if (patch.channels.qqOneBot && typeof patch.channels.qqOneBot === 'object') {
              const prevOb = runtimeConfig.channels.qqOneBot || {};
              const nextOb = { ...prevOb, ...patch.channels.qqOneBot };
              if (!patch.channels.qqOneBot.accessToken) {
                nextOb.accessToken = prevOb.accessToken || '';
              }
              runtimeConfig.channels.qqOneBot = nextOb;
            }
            if (patch.channels.wechatIlink && typeof patch.channels.wechatIlink === 'object') {
              const prevWx = runtimeConfig.channels.wechatIlink || {};
              runtimeConfig.channels.wechatIlink = { ...prevWx, ...patch.channels.wechatIlink };
              if (Array.isArray(runtimeConfig.channels.wechatBots)) {
                const def = runtimeConfig.channels.wechatBots.find((/** @type {any} */ b) => b.id === 'default');
                if (def) Object.assign(def, patch.channels.wechatIlink);
              }
            }
            if (Array.isArray(patch.channels.wechatBots)) {
              const cleaned = patch.channels.wechatBots
                .filter((/** @type {any} */ b) => b && typeof b === 'object')
                .map((/** @type {any} */ b, /** @type {number} */ idx) => ({
                  id: String(b.id || (idx === 0 ? 'default' : `bot-${idx + 1}`)).trim().replace(/[^a-zA-Z0-9_-]/g, '') || `bot-${idx + 1}`,
                  name: String(b.name || `微信 Bot #${idx + 1}`).trim() || `微信 Bot #${idx + 1}`,
                  enabled: Boolean(b.enabled),
                  officialLevel: 'semi-official',
                  acknowledgeRisk: Boolean(b.acknowledgeRisk),
                  baseUrl: String(b.baseUrl || 'https://ilinkai.weixin.qq.com'),
                  pollTimeoutMs: Number(b.pollTimeoutMs || 35000),
                }));
              runtimeConfig.channels.wechatBots = cleaned.length ? cleaned : normalizeWechatBots({});
              const def = runtimeConfig.channels.wechatBots.find((/** @type {any} */ b) => b.id === 'default') || runtimeConfig.channels.wechatBots[0];
              if (def) {
                runtimeConfig.channels.wechatIlink = {
                  enabled: def.enabled,
                  officialLevel: 'semi-official',
                  acknowledgeRisk: def.acknowledgeRisk,
                  baseUrl: def.baseUrl,
                  pollTimeoutMs: def.pollTimeoutMs,
                };
              }
            }
          }
          if (configPath) {
            writeJsonAtomic(configPath, runtimeConfig);
          }
          if (typeof opts.onReconcileChannels === 'function') {
            await Promise.resolve(opts.onReconcileChannels(runtimeConfig));
          }
          sendJson(res, 200, {
            ok: true,
            backendMode,
            channels: [...adapters.values()].map((a) => a.getStatus()),
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/agents/probe') {
          sendJson(res, 200, { ok: true, agents: localAgents.probe() });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/dsh/probe') {
          const info = await dshEngine.probeAndListPresets();
          if (info.online && info.baseUrl && info.baseUrl !== dshBaseUrl) {
            dshBaseUrl = info.baseUrl;
            runtimeConfig.backend = { ...(runtimeConfig.backend || {}), dshBaseUrl };
            if (configPath) writeJsonAtomic(configPath, runtimeConfig);
          }
          sendJson(res, 200, { ok: true, ...info });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/onebot/test') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const obCfg = runtimeConfig.channels?.qqOneBot || {};
          const httpUrl = trimSlash(String(body.httpUrl || obCfg.httpUrl || 'http://127.0.0.1:3000'));
          const token = String(body.accessToken || obCfg.accessToken || '').trim();
          try {
            /** @type {Record<string, string>} */
            const h = { 'content-type': 'application/json' };
            if (token) h.authorization = `Bearer ${token}`;
            const r = await fetchFn(`${httpUrl}/get_login_info`, {
              method: 'POST',
              headers: h,
              body: '{}',
              signal: AbortSignal.timeout(3000),
            });
            /** @type {Record<string, any>} */
            const data = await r.json().catch(() => ({}));
            const d = data?.data || data;
            if (r.ok && d?.user_id) {
              sendJson(res, 200, { ok: true, userId: String(d.user_id), nickname: String(d.nickname || '') });
            } else {
              sendJson(res, 400, { ok: false, error: `OneBot HTTP 返回异常（HTTP ${r.status}）` });
            }
          } catch (err) {
            sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/qq/test') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const qqCfg = runtimeConfig.channels?.qqOfficial || {};
          const appId = String(body.appId || qqCfg.appId || process.env[qqCfg.appIdEnv || 'QQ_BOT_APP_ID'] || '').trim();
          const clientSecret = String(body.clientSecret || qqCfg.clientSecret || process.env[qqCfg.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET'] || '').trim();
          if (!appId || !clientSecret) {
            sendJson(res, 400, { ok: false, error: '请先填写 QQ 开放平台 AppID 与 ClientSecret' });
            return;
          }
          try {
            const r = await fetchFn('https://bots.qq.com/app/getAppAccessToken', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ appId, clientSecret }),
            });
            /** @type {Record<string, any>} */
            const data = await r.json().catch(() => ({}));
            if (r.ok && data?.access_token) {
              sendJson(res, 200, { ok: true, expiresIn: Number(data.expires_in || 7200) });
            } else {
              sendJson(res, 400, { ok: false, error: data?.message || `鉴权失败（HTTP ${r.status}）` });
            }
          } catch (err) {
            sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/pair/start') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const code = String(Math.floor(1000 + Math.random() * 9000));
          const ttlMs = Math.max(30_000, Math.min(600_000, Number(body.ttlMs ?? 120_000)));
          const purpose = body.purpose === 'allow_user' || body.purpose === 'allow_group' ? body.purpose : 'owner';
          const targetAccount = String(body.targetAccount || '__global__').trim() || '__global__';
          pairingState = {
            active: true,
            code,
            roleId: String(body.roleId || 'default').trim() || 'default',
            targetAccount,
            purpose,
            expiresAt: Date.now() + ttlMs,
            paired: [],
          };
          sendJson(res, 200, {
            ok: true,
            code,
            roleId: pairingState.roleId,
            targetAccount,
            purpose,
            expiresAt: new Date(pairingState.expiresAt).toISOString(),
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/status') {
          const pairActive = pairingState.active && Date.now() <= pairingState.expiresAt;
          if (!pairActive) pairingState.active = false;
          sendJson(res, 200, {
            ok: true,
            backendMode,
            channels: [...adapters.values()].map((a) => a.getStatus()),
            bindings: sessions.listBindings(),
            whitelist: sessions.getWhitelist(),
            audit: sessions.listAudit(),
            pairing: {
              active: pairActive,
              code: pairActive ? pairingState.code : '',
              roleId: pairingState.roleId,
              targetAccount: pairingState.targetAccount,
              purpose: pairingState.purpose,
              expiresAt: pairActive ? new Date(pairingState.expiresAt).toISOString() : '',
              paired: pairingState.paired,
            },
            recentUnpaired,
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/bindings') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const platform = String(body.platform || '').trim();
          const channelId = String(body.channelId || '').trim();
          if (!platform || !channelId) {
            sendJson(res, 400, { ok: false, error: '缺少必填字段 platform 与 channelId' });
            return;
          }
          const envStub = {
            platform,
            channelType: /** @type {'dm' | 'group'} */ (body.channelType === 'group' ? 'group' : 'dm'),
            channelId,
            isOwner: true,
          };
          let updated = sessions.getBinding(envStub);
          if (typeof body.activeRoleId === 'string' && body.activeRoleId.trim()) {
            updated = sessions.switchRole(envStub, body.activeRoleId.trim());
          }
          if (typeof body.shareFacts === 'boolean') {
            updated = sessions.setShareFacts(envStub, body.shareFacts);
          }
          if (typeof body.peerLabel === 'string' || typeof body.botName === 'string') {
            updated = sessions.setDisplayMeta(envStub, {
              botName: body.botName,
              peerLabel: body.peerLabel,
            });
          }
          if (typeof body.clientEngine === 'string') {
            updated = sessions.setClientEngine(envStub, body.clientEngine);
          }
          sendJson(res, 200, { ok: true, binding: updated });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/wechat/qr') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const botId = String(body.botId || 'default').trim() || 'default';
          const adapterKey = botId === 'default' ? 'wechat-ilink' : `wechat-ilink:${botId}`;
          let wx = adapters.get(adapterKey);
          if (!wx) {
            const bots = normalizeWechatBots(runtimeConfig.channels);
            let target = bots.find((b) => b.id === botId);
            const ack = body.acknowledgeRisk === true || target?.acknowledgeRisk === true || (botId === 'default' && runtimeConfig.channels?.wechatIlink?.acknowledgeRisk === true);
            if (!ack) {
              sendJson(res, 400, { ok: false, error: '请先勾选“我已明确了解半官方风险并同意启用”，再获取扫码二维码' });
              return;
            }
            if (!target) {
              target = {
                id: botId,
                name: String(body.botName || `微信 Bot (${botId})`),
                enabled: true,
                officialLevel: 'semi-official',
                acknowledgeRisk: true,
                baseUrl: 'https://ilinkai.weixin.qq.com',
                pollTimeoutMs: 35000,
              };
              bots.push(target);
            } else {
              target.enabled = true;
              target.acknowledgeRisk = true;
            }
            runtimeConfig.channels = runtimeConfig.channels || {};
            runtimeConfig.channels.wechatBots = bots;
            if (botId === 'default') {
              runtimeConfig.channels.wechatIlink = {
                ...(runtimeConfig.channels.wechatIlink || {}),
                enabled: true,
                officialLevel: 'semi-official',
                acknowledgeRisk: true,
              };
            }
            if (configPath) writeJsonAtomic(configPath, runtimeConfig);
            if (typeof opts.onReconcileChannels === 'function') {
              await Promise.resolve(opts.onReconcileChannels(runtimeConfig));
            }
            wx = adapters.get(adapterKey);
          }
          if (!wx) {
            sendJson(res, 500, { ok: false, error: `${adapterKey} 适配器初始化失败` });
            return;
          }
          const qr = await wx.requestQrCode();
          sendJson(res, 200, { ok: true, botId, adapter: adapterKey, qr });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/wechat/qr/status') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const botId = String(body.botId || 'default').trim() || 'default';
          const adapterKey = botId === 'default' ? 'wechat-ilink' : `wechat-ilink:${botId}`;
          const wx = adapters.get(adapterKey);
          if (!wx) {
            sendJson(res, 404, { ok: false, error: `${adapterKey} 适配器未启用` });
            return;
          }
          const status = await wx.pollQrStatus(String(body.qrcode || ''));
          if (status?.bot_token) {
            wx.start();
          }
          sendJson(res, 200, { ok: true, botId, status });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/webhooks/qq') {
          const qq = adapters.get('qq-official');
          if (!qq) {
            sendJson(res, 404, { ok: false, error: 'qq-official 适配器未启用' });
            return;
          }
          const rawBody = await readRawBody(req);
          const out = await qq.handleWebhookRequest({ rawBody, headers: req.headers });
          sendJson(res, out.status, out.body);
          return;
        }

        sendJson(res, 404, { ok: false, error: 'not found' });
      } catch (err) {
        logger.error('[im-gateway] control server error:', err instanceof Error ? err.message : String(err));
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });

    return {
      server,
      async start() {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, host, () => {
            server.off('error', reject);
            resolve(undefined);
          });
        });
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        return { host, port: actualPort, url: `http://${host}:${actualPort}` };
      },
      async stop() {
        if (!server.listening) return;
        await new Promise((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve(undefined)));
        });
      },
    };
  }

  return {
    sessions,
    adapters,
    roomEngine,
    pendingConfirmTasks,
    registerAdapter,
    handleEnvelope,
    createControlServer,
  };
}
