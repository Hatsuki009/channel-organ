// @ts-check

/**
 * 通用斜杠与确认指令解析器（遵守全局红线 #5）：
 * 1. 绝不写死特定桥接前缀或固定时间格式；采用通用括号外壳剥离；
 * 2. 避开 Markdown 代码块（```...```）；
 * 3. 仅检查最后一条非空有效行，防止日常长文/引用/路径误触。
 */

const CODE_FENCE_RE = /```[\s\S]*?```/g;
// 剥离行首任意连续括号/方括号/全角方括号前缀（如 [12:00] 【张三】 (DM) ）
const LEADING_BRACKETS_RE = /^(?:\s*(?:\[[^\]\r\n]{1,48}\]|【[^】\r\n]{1,48}】|\([^)\r\n]{1,48}\)|（[^）\r\n]{1,48}）)\s*)+/;

/**
 * @param {string} rawText
 * @returns {string}
 */
export function extractLastEffectiveLine(rawText) {
  const withoutCode = String(rawText ?? '').replace(CODE_FENCE_RE, ' ');
  const lines = withoutCode
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const last = lines[lines.length - 1];
  return last.replace(LEADING_BRACKETS_RE, '').trim();
}

/**
 * @typedef {
 *   | { kind: 'role', roleId: string }
 *   | { kind: 'facts', enabled: boolean }
 *   | { kind: 'reset' }
 *   | { kind: 'status' }
 *   | { kind: 'room', topic: string }
 *   | { kind: 'stop' }
 *   | { kind: 'agent', agentId: 'codex' | 'workbuddy' | 'qoder', prompt: string }
 *   | { kind: 'engine', engine: string }
 *   | { kind: 'confirm', decision: 'approve' | 'reject', confirmCode: string }
 * } ParsedCommand
 */

/**
 * @param {string} rawText
 * @returns {ParsedCommand | null}
 */
export function parseImCommand(rawText) {
  const line = extractLastEffectiveLine(rawText);
  if (!line) return null;

  const roleMatch = /^(?:\/role|\/角色)\s+([a-z0-9][a-z0-9_-]{0,39})$/i.exec(line);
  if (roleMatch) {
    return { kind: 'role', roleId: roleMatch[1].toLowerCase() };
  }

  const factsMatch = /^(?:\/facts|\/共享事实)\s+(on|off|true|false|开|关|开启|关闭)$/i.exec(line);
  if (factsMatch) {
    const val = factsMatch[1].toLowerCase();
    const enabled = val === 'on' || val === 'true' || val === '开' || val === '开启';
    return { kind: 'facts', enabled };
  }

  if (/^(?:\/reset|\/重置)$/i.test(line)) {
    return { kind: 'reset' };
  }

  if (/^(?:\/status|\/状态)$/i.test(line)) {
    return { kind: 'status' };
  }

  const roomMatch = /^(?:\/room|\/讨论)\s+(.+)$/i.exec(line);
  if (roomMatch) {
    return { kind: 'room', topic: roomMatch[1].trim() };
  }

  if (/^(?:\/stop|\/停止)$/i.test(line)) {
    return { kind: 'stop' };
  }

  const engineMatch = /^(?:\/engine|\/引擎|\/客户端)\s+(default|dsh|codex|workbuddy|buddy|qoder|openai|openai-compat|router|strategy-router)$/i.exec(line);
  if (engineMatch) {
    const raw = engineMatch[1].toLowerCase();
    const map = /** @type {Record<string, string>} */ ({
      buddy: 'workbuddy',
      openai: 'openai-compat',
      router: 'strategy-router',
    });
    return { kind: 'engine', engine: map[raw] || raw };
  }

  const agentMatch = /^\/(codex|buddy|workbuddy|qoder)\s+(.+)$/i.exec(line);
  if (agentMatch) {
    const rawId = agentMatch[1].toLowerCase();
    const agentId = rawId === 'buddy' || rawId === 'workbuddy'
      ? /** @type {'workbuddy'} */ ('workbuddy')
      : /** @type {'codex' | 'qoder'} */ (rawId);
    return { kind: 'agent', agentId, prompt: agentMatch[2].trim() };
  }

  const approveMatch = /^(?:确认|放行|同意|approve)\s+#?([a-f0-9]{3,8})$/i.exec(line);
  if (approveMatch) {
    return { kind: 'confirm', decision: 'approve', confirmCode: approveMatch[1].toUpperCase() };
  }

  const rejectMatch = /^(?:取消|拒绝|终止|reject|cancel)\s+#?([a-f0-9]{3,8})$/i.exec(line);
  if (rejectMatch) {
    return { kind: 'confirm', decision: 'reject', confirmCode: rejectMatch[1].toUpperCase() };
  }

  return null;
}
