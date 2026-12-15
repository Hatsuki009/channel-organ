// @ts-check

import path from 'node:path';

// Windows 盘符绝对路径（含中文/空格常见片段）
const WIN_ABS_PATH_RE = /[A-Za-z]:\\(?:[^\s"'`<>|*?]+\\)*[^\s"'`<>|*?]+/g;
// POSIX 敏感家目录路径
const POSIX_HOME_PATH_RE = /\/(?:Users|home|root)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|]+)*/g;
// 常见凭据与令牌模式
const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._-]{8,}/gi,
  /\b(?:sk|pk|ghp|gho|xoxb|xoxp)-[A-Za-z0-9_-]{8,}\b/g,
  /(?:ilink_bot_token|clientSecret|access_token|api[_-]?key|ROUTER_ACCESS_TOKEN)\s*[:=]\s*[^\s"'`,;]+/gi,
];

/**
 * 出站确定性脱敏：
 * - 任何通道都遮蔽明显凭据/令牌；
 * - 当 `shareFacts === false` 或 `channelType === 'group'` 时，额外遮蔽所有本机绝对路径，防个人路径/锚点泄漏。
 *
 * @param {string} text
 * @param {{ shareFacts?: boolean, channelType?: 'dm' | 'group' }} [opts]
 * @returns {string}
 */
export function redactOutboundText(text, opts = {}) {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  const strict = opts.shareFacts === false || opts.channelType === 'group';
  if (strict) {
    out = out.replace(WIN_ABS_PATH_RE, '[LOCAL_PATH]');
    out = out.replace(POSIX_HOME_PATH_RE, '[LOCAL_PATH]');
  }
  return out;
}

/**
 * 格式化 QQ/微信单条回复：脱敏 + 1500 字硬上限折叠 + 仅附交付产物 basename。
 *
 * @param {string} rawText
 * @param {{
 *   artifacts?: string[],
 *   maxChars?: number,
 *   dashboardUrl?: string,
 *   shareFacts?: boolean,
 *   channelType?: 'dm' | 'group'
 * }} [opts]
 * @returns {string}
 */
export function formatImReply(rawText, opts = {}) {
  const maxChars = Math.max(200, Number(opts.maxChars ?? 1500));
  const cleaned = redactOutboundText(String(rawText ?? '').trim(), {
    shareFacts: opts.shareFacts,
    channelType: opts.channelType,
  });

  const artifactNames = Array.from(
    new Set(
      (Array.isArray(opts.artifacts) ? opts.artifacts : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean)
        .map((p) => path.basename(p)),
    ),
  ).slice(0, 8);

  const footerParts = [];
  if (artifactNames.length > 0) {
    footerParts.push(`交付文件：${artifactNames.join('、')}`);
  }
  const footer = footerParts.length ? `\n\n${footerParts.join('\n')}` : '';

  if (cleaned.length + footer.length <= maxChars) {
    return `${cleaned}${footer}`.trim();
  }

  const hint = opts.channelType === 'dm' && opts.dashboardUrl
    ? `\n…（内容已折叠，完整结果请查看 ${opts.dashboardUrl}）`
    : '\n…（内容已折叠）';
  const budget = Math.max(80, maxChars - footer.length - hint.length);
  const clipped = [...cleaned].slice(0, budget).join('');
  return `${clipped}${hint}${footer}`.trim();
}
