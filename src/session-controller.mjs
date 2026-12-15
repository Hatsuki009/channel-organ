// @ts-check

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} ChannelBinding
 * @property {string} activeRoleId
 * @property {boolean} shareFacts
 * @property {number} epoch
 * @property {string} updatedAt
 * @property {string} [botName]
 * @property {string} [peerLabel]
 * @property {'dm' | 'group'} [channelType]
 * @property {string} [clientEngine]
 *
 * @typedef {object} AuditEntry
 * @property {string} at
 * @property {string} platform
 * @property {string} channelType
 * @property {string} channelId
 * @property {string} senderId
 * @property {string} roleId
 * @property {boolean} shareFacts
 * @property {string} action
 * @property {string} summary
 */

const MAX_AUDIT_ENTRIES = 50;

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
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {T}
 */
function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return /** @type {T} */ (JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

/**
 * @param {{
 *   stateDir: string,
 *   owners?: { qq?: string[], wechat?: string[] },
 *   allow?: { qq?: { users?: string[], groups?: string[] }, wechat?: { users?: string[] } },
 *   now?: () => string
 * }} input
 */
export function createSessionController(input) {
  const stateDir = path.resolve(input.stateDir);
  const bindingsFile = path.join(stateDir, 'channel-bindings.json');
  const auditFile = path.join(stateDir, 'audit-log.json');
  const now = input.now ?? (() => new Date().toISOString());

  /** @type {Record<string, ChannelBinding>} */
  const bindings = readJsonSafe(bindingsFile, {});
  /** @type {AuditEntry[]} */
  const auditLog = readJsonSafe(auditFile, []);

  const owners = {
    qq: new Set((input.owners?.qq || []).map((x) => String(x).trim()).filter(Boolean)),
    wechat: new Set((input.owners?.wechat || []).map((x) => String(x).trim()).filter(Boolean)),
  };
  const allow = {
    qqUsers: new Set((input.allow?.qq?.users || []).map((x) => String(x).trim()).filter(Boolean)),
    qqGroups: new Set((input.allow?.qq?.groups || []).map((x) => String(x).trim()).filter(Boolean)),
    wechatUsers: new Set((input.allow?.wechat?.users || []).map((x) => String(x).trim()).filter(Boolean)),
  };

  /**
   * @param {string} platform
   * @param {string} channelId
   */
  function keyOf(platform, channelId) {
    return `${platform}:${channelId}`;
  }

  function persistBindings() {
    writeJsonAtomic(bindingsFile, bindings);
  }

  function persistAudit() {
    writeJsonAtomic(auditFile, auditLog);
  }

  /**
   * 严格按唯一 ID 鉴权（fail-closed：空白名单一律拒绝，owner 默认放行私聊）。
   *
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, senderId: string }} env
   */
  function isAllowed(env) {
    if (env.platform === 'qq') {
      if (owners.qq.has(env.senderId)) return true;
      if (env.channelType === 'group') return allow.qqGroups.has(env.channelId);
      return allow.qqUsers.has(env.senderId);
    }
    if (env.platform === 'wechat') {
      if (owners.wechat.has(env.senderId)) return true;
      return allow.wechatUsers.has(env.senderId);
    }
    return false;
  }

  /**
   * @param {string} platform
   * @param {string} senderId
   */
  function isOwner(platform, senderId) {
    if (platform === 'qq') return owners.qq.has(senderId);
    if (platform === 'wechat') return owners.wechat.has(senderId);
    return false;
  }

  /**
   * 获取或初始化通道绑定（群聊默认 shareFacts=false，私聊仅 owner 默认 shareFacts=true）。
   *
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, isOwner?: boolean, botName?: string, peerLabel?: string }} env
   * @returns {ChannelBinding}
   */
  function getBinding(env) {
    const k = keyOf(env.platform, env.channelId);
    const defaultBotName = env.platform === 'qq'
      ? 'QQ 官方机器人'
      : (env.platform === 'wechat' ? '微信 iLink 机器人' : `${env.platform} Bot`);
    const defaultPeerLabel = env.channelType === 'group'
      ? (env.platform === 'qq' ? 'QQ 群聊' : '群聊')
      : (env.isOwner ? '管理员私聊' : (env.platform === 'wechat' ? '微信好友' : '私聊用户'));

    if (!bindings[k]) {
      const defaultShareFacts = env.channelType === 'dm' && env.isOwner === true;
      bindings[k] = {
        activeRoleId: 'default',
        shareFacts: defaultShareFacts,
        epoch: 1,
        botName: env.botName || defaultBotName,
        peerLabel: env.peerLabel || defaultPeerLabel,
        channelType: env.channelType,
        updatedAt: now(),
      };
      persistBindings();
    } else {
      let dirty = false;
      if (!bindings[k].botName) {
        bindings[k].botName = env.botName || defaultBotName;
        dirty = true;
      }
      if (!bindings[k].peerLabel) {
        bindings[k].peerLabel = env.peerLabel || defaultPeerLabel;
        dirty = true;
      }
      if (!bindings[k].channelType && env.channelType) {
        bindings[k].channelType = env.channelType;
        dirty = true;
      }
      if (dirty) persistBindings();
    }
    return bindings[k];
  }

  /**
   * 更新会话显示名（Bot 名称 / 聊天对象备注），仅影响控制台直观展示，不改变底层 ID 鉴权。
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, isOwner?: boolean }} env
   * @param {{ botName?: string, peerLabel?: string }} meta
   */
  function setDisplayMeta(env, meta) {
    const b = getBinding(env);
    if (typeof meta.botName === 'string' && meta.botName.trim()) b.botName = meta.botName.trim();
    if (typeof meta.peerLabel === 'string' && meta.peerLabel.trim()) b.peerLabel = meta.peerLabel.trim();
    b.updatedAt = now();
    persistBindings();
    return { ...b };
  }

  /**
   * 为单条 IM 会话指定接入的本地客户端引擎（'' / 'default' 表示跟随全局默认；否则可独立绑定 dsh / codex / workbuddy / qoder / openai-compat / strategy-router）。
   * 切换客户端引擎时自动递增 epoch，避免旧上下文串台。
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, isOwner?: boolean }} env
   * @param {string} engine
   */
  function setClientEngine(env, engine) {
    const b = getBinding(env);
    const cleaned = String(engine || '').trim().toLowerCase();
    b.clientEngine = (!cleaned || cleaned === 'default') ? '' : cleaned;
    b.epoch += 1;
    b.updatedAt = now();
    persistBindings();
    return { ...b };
  }

  /**
   * 切换角色并递增 epoch（零串戏 + 保护 context-governor 静态前缀缓存）。
   *
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, isOwner?: boolean }} env
   * @param {string} roleId
   * @param {{ defaultShareFacts?: boolean }} [opts]
   */
  function switchRole(env, roleId, opts = {}) {
    const b = getBinding(env);
    b.activeRoleId = roleId;
    if (env.channelType === 'group') {
      b.shareFacts = false;
    } else if (opts.defaultShareFacts === false) {
      b.shareFacts = false;
    }
    b.epoch += 1;
    b.updatedAt = now();
    persistBindings();
    return { ...b };
  }

  /**
   * 切换 shareFacts 开关并递增 epoch。
   *
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, isOwner?: boolean }} env
   * @param {boolean} enabled
   */
  function setShareFacts(env, enabled) {
    const b = getBinding(env);
    b.shareFacts = Boolean(enabled);
    b.epoch += 1;
    b.updatedAt = now();
    persistBindings();
    return { ...b };
  }

  /**
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, isOwner?: boolean }} env
   */
  function resetSession(env) {
    const b = getBinding(env);
    b.epoch += 1;
    b.updatedAt = now();
    persistBindings();
    return { ...b };
  }

  /**
   * 生成符合契约的 sessionId 与 sessionTag。
   *
   * @param {{ platform: string, channelType: 'dm' | 'group', channelId: string, isOwner?: boolean }} env
   */
  function resolveSessionCoords(env) {
    const b = getBinding(env);
    return {
      binding: { ...b },
      sessionId: `im:${env.platform}:${env.channelId}:${b.activeRoleId}:e${b.epoch}`,
      sessionTag: `session:${env.platform}:${env.channelId}`,
    };
  }

  /**
   * @param {Omit<AuditEntry, 'at'>} entry
   */
  function recordAudit(entry) {
    auditLog.push({ at: now(), ...entry });
    if (auditLog.length > MAX_AUDIT_ENTRIES) {
      auditLog.splice(0, auditLog.length - MAX_AUDIT_ENTRIES);
    }
    persistAudit();
  }

  /**
   * 热更新白名单与管理员列表（由可视化控制台调用，立即生效）。
   * @param {{ owners?: { qq?: string[], wechat?: string[] }, allow?: { qq?: { users?: string[], groups?: string[] }, wechat?: { users?: string[] } } }} next
   */
  function updateWhitelist(next) {
    if (next?.owners) {
      if (Array.isArray(next.owners.qq)) {
        owners.qq.clear();
        for (const x of next.owners.qq) { const v = String(x).trim(); if (v) owners.qq.add(v); }
      }
      if (Array.isArray(next.owners.wechat)) {
        owners.wechat.clear();
        for (const x of next.owners.wechat) { const v = String(x).trim(); if (v) owners.wechat.add(v); }
      }
    }
    if (next?.allow) {
      if (Array.isArray(next.allow.qq?.users)) {
        allow.qqUsers.clear();
        for (const x of next.allow.qq.users) { const v = String(x).trim(); if (v) allow.qqUsers.add(v); }
      }
      if (Array.isArray(next.allow.qq?.groups)) {
        allow.qqGroups.clear();
        for (const x of next.allow.qq.groups) { const v = String(x).trim(); if (v) allow.qqGroups.add(v); }
      }
      if (Array.isArray(next.allow.wechat?.users)) {
        allow.wechatUsers.clear();
        for (const x of next.allow.wechat.users) { const v = String(x).trim(); if (v) allow.wechatUsers.add(v); }
      }
    }
  }

  return {
    isAllowed,
    isOwner,
    getBinding,
    switchRole,
    setShareFacts,
    setDisplayMeta,
    setClientEngine,
    resetSession,
    resolveSessionCoords,
    recordAudit,
    updateWhitelist,
    listBindings: () => ({ ...bindings }),
    listAudit: () => auditLog.slice().reverse(),
    getWhitelist: () => ({
      owners: { qq: [...owners.qq], wechat: [...owners.wechat] },
      allow: {
        qq: { users: [...allow.qqUsers], groups: [...allow.qqGroups] },
        wechat: { users: [...allow.wechatUsers] },
      },
    }),
  };
}
