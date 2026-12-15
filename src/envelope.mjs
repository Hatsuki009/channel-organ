// @ts-check

import { randomUUID } from 'node:crypto';

/**
 * @typedef {'official' | 'semi-official' | 'unofficial'} OfficialLevel
 * @typedef {'qq' | 'wechat' | 'feishu' | 'telegram' | 'discord'} PlatformId
 * @typedef {'dm' | 'group'} ChannelType
 *
 * @typedef {object} ReplyContext
 * @property {string} [contextToken]
 * @property {string} [msgId]
 * @property {string} [groupOpenId]
 * @property {string} [userOpenId]
 *
 * @typedef {object} IngressEnvelope
 * @property {string} envelopeId
 * @property {PlatformId} platform
 * @property {string} adapter
 * @property {OfficialLevel} officialLevel
 * @property {ChannelType} channelType
 * @property {string} channelId
 * @property {string} senderId
 * @property {string} [botName]
 * @property {string} [peerLabel]
 * @property {boolean} isOwner
 * @property {string} text
 * @property {Array<Record<string, any>>} attachments
 * @property {ReplyContext} replyContext
 * @property {number} timestampMs
 */

export const OFFICIAL_LEVELS = Object.freeze(['official', 'semi-official', 'unofficial']);

/**
 * 强校验通道官方合规等级：
 * - `official` 直接放行；
 * - `semi-official` / `unofficial` 必须显式传入 `acknowledgeRisk: true` 且附带风险说明，否则 fail-closed 拒绝启用。
 *
 * @param {{
 *   adapter: string,
 *   officialLevel?: OfficialLevel,
 *   acknowledgeRisk?: boolean,
 *   riskNotice?: string
 * }} cfg
 * @returns {{ ok: boolean, officialLevel: OfficialLevel, riskNotice: string, error?: string }}
 */
export function assertChannelPolicy(cfg) {
  const level = cfg?.officialLevel === 'official'
    ? 'official'
    : (cfg?.officialLevel === 'semi-official' ? 'semi-official' : 'unofficial');
  const riskNotice = String(cfg?.riskNotice || (
    level === 'official'
      ? ''
      : (level === 'semi-official'
        ? `通道 ${cfg?.adapter} 使用受限/半官方协议，存在上游接口变更、限流或会话过期风险。`
        : `通道 ${cfg?.adapter} 使用非官方协议，存在账号风控或封禁风险。`)
  ));

  if (level !== 'official' && cfg?.acknowledgeRisk !== true) {
    return {
      ok: false,
      officialLevel: level,
      riskNotice,
      error: `通道 ${cfg?.adapter} 属于 ${level} 途径，必须明确告知用户并在配置中显式设置 acknowledgeRisk: true 后才可启用。${riskNotice}`,
    };
  }
  return { ok: true, officialLevel: level, riskNotice };
}

/**
 * 将各平台原始消息归一化为统一 IngressEnvelope v1。
 *
 * @param {Partial<IngressEnvelope> & { platform: PlatformId, adapter: string, channelId: string, senderId: string }} raw
 * @returns {IngressEnvelope}
 */
export function createIngressEnvelope(raw) {
  const channelId = String(raw.channelId ?? '').trim();
  const senderId = String(raw.senderId ?? '').trim();
  if (!channelId || !senderId) {
    throw new Error('IngressEnvelope 必须包含非空 channelId 与 senderId（严禁使用昵称替代）');
  }
  return {
    envelopeId: String(raw.envelopeId || `env_${Date.now()}_${randomUUID().slice(0, 8)}`),
    platform: raw.platform,
    adapter: String(raw.adapter),
    officialLevel: raw.officialLevel === 'official'
      ? 'official'
      : (raw.officialLevel === 'semi-official' ? 'semi-official' : 'unofficial'),
    channelType: raw.channelType === 'group' ? 'group' : 'dm',
    channelId,
    senderId,
    ...(raw.botName ? { botName: String(raw.botName).trim() } : {}),
    ...(raw.peerLabel ? { peerLabel: String(raw.peerLabel).trim() } : {}),
    isOwner: raw.isOwner === true,
    text: String(raw.text ?? '').trim(),
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    replyContext: raw.replyContext && typeof raw.replyContext === 'object' ? { ...raw.replyContext } : {},
    timestampMs: Number.isFinite(Number(raw.timestampMs)) ? Number(raw.timestampMs) : Date.now(),
  };
}
