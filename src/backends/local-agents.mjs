// @ts-check
// im-gateway / src/backends/local-agents.mjs —— 本机 Coding Agent 持久化会话调度器（Codex / WorkBuddy / Qoder）
//
// 接入方式（全部走各家官方 CLI 持久化会话模式，保留多轮上下文与客户端完整工具能力）：
//   · codex     : 首轮 `codex exec --json --skip-git-repo-check -s <workspace-write|read-only> -C <cwd> <prompt>`
//                 续轮 `codex exec resume --json <thread_id> <prompt>`
//   · workbuddy : 首轮 `codebuddy -p --output-format json --permission-mode <acceptEdits|plan> <prompt>`
//                 续轮 `codebuddy -p --output-format json --resume <session_id> --permission-mode <acceptEdits|plan> <prompt>`
//   · qoder     : 首轮 `qodercli -p -w <cwd> -o json <prompt>`
//                 续轮 `qodercli -p -w <cwd> -o json -r <session_id> <prompt>`

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKAREA_DIR = path.resolve(THIS_DIR, '..', '..', '..');
const IS_WIN = process.platform === 'win32';
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

/**
 * @typedef {'codex' | 'workbuddy' | 'qoder'} LocalAgentId
 */

export const LOCAL_AGENT_IDS = Object.freeze(/** @type {LocalAgentId[]} */ (['codex', 'workbuddy', 'qoder']));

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
 * @returns {Record<string, { clientSessionId: string, cwd: string, updatedAt: string }>}
 */
function readSessionsMap(filePath) {
  if (!existsSync(filePath)) return {};
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

/**
 * 在 PATH 与常见本地安装目录中解析可执行文件。
 * @param {string[]} candidates
 * @returns {string}
 */
function findExecutable(candidates) {
  for (const raw of candidates) {
    const p = String(raw || '').trim();
    if (!p) continue;
    if (p.includes('/') || p.includes('\\')) {
      if (existsSync(p)) return p;
      continue;
    }
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const exts = IS_WIN ? ['.cmd', '.exe', '.bat', ''] : [''];
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = path.join(dir, `${p}${ext}`);
        if (existsSync(full)) return full;
      }
    }
  }
  return '';
}

/**
 * 探测本机 Codex / WorkBuddy / Qoder 可执行文件路径与可用状态。
 * @param {Record<string, string | undefined>} [env]
 */
export function probeLocalAgents(env = process.env) {
  const npmBin = env.APPDATA ? path.join(env.APPDATA, 'npm') : path.join(os.homedir(), 'AppData', 'Roaming', 'npm');

  const codexBin = findExecutable([
    env.IM_GATEWAY_CODEX_BIN || '',
    env.STRATEGY_ROUTER_CODEX_BIN || '',
    path.join(npmBin, 'codex.cmd'),
    'codex',
  ]);

  const workbuddyBin = findExecutable([
    env.IM_GATEWAY_WORKBUDDY_BIN || '',
    path.join(WORKAREA_DIR, 'codebuddy-cli', 'node_modules', '.bin', IS_WIN ? 'codebuddy.cmd' : 'codebuddy'),
    path.join(npmBin, 'codebuddy.cmd'),
    'codebuddy',
  ]);

  const qoderBin = findExecutable([
    env.IM_GATEWAY_QODER_BIN || '',
    env.STRATEGY_ROUTER_QODER_BIN || '',
    path.join(npmBin, 'qodercli.cmd'),
    'qodercli',
  ]);

  return [
    {
      id: /** @type {LocalAgentId} */ ('codex'),
      modelAlias: 'agent:codex',
      label: 'Codex CLI',
      officialLevel: 'official',
      installed: Boolean(codexBin),
      executable: codexBin,
      commandHint: '/engine codex 或 /codex <任务>',
      note: '支持持久化会话（codex exec resume）；Owner 享 workspace-write，非 Owner 锁定 read-only',
    },
    {
      id: /** @type {LocalAgentId} */ ('workbuddy'),
      modelAlias: 'agent:workbuddy',
      label: 'WorkBuddy (CodeBuddy CLI)',
      officialLevel: 'official',
      installed: Boolean(workbuddyBin),
      executable: workbuddyBin,
      commandHint: '/engine workbuddy 或 /buddy <任务>',
      note: '支持持久化会话（--resume）；Owner 享 acceptEdits，非 Owner 锁定 plan 只读模式',
    },
    {
      id: /** @type {LocalAgentId} */ ('qoder'),
      modelAlias: 'agent:qoder',
      label: 'Qoder CLI',
      officialLevel: 'official',
      installed: Boolean(qoderBin),
      executable: qoderBin,
      commandHint: '/engine qoder 或 /qoder <任务>',
      note: '支持持久化会话（qodercli -p -r <id>）与工作区完整工具能力',
    },
  ];
}

/**
 * 解析 Codex `--json` JSONL 事件流，提取 `thread_id` 与最终助手正文。
 * @param {string} stdout
 * @returns {{ sessionId: string, content: string }}
 */
export function parseCodexJsonl(stdout) {
  const clean = String(stdout || '').replace(ANSI_RE, '').trim();
  if (!clean) return { sessionId: '', content: '' };
  let sessionId = '';
  let lastText = '';
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let parsedAnyJson = false;

  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      parsedAnyJson = true;
      if (typeof ev.thread_id === 'string' && ev.thread_id) sessionId = ev.thread_id;
      if (typeof ev.session_id === 'string' && ev.session_id) sessionId = ev.session_id;
      const item = ev.item && typeof ev.item === 'object' ? ev.item : null;
      if (item && (item.type === 'agent_message' || item.type === 'assistant_message' || item.type === 'message')) {
        if (typeof item.text === 'string' && item.text.trim()) lastText = item.text.trim();
        else if (typeof item.content === 'string' && item.content.trim()) lastText = item.content.trim();
      } else if (typeof ev.result === 'string' && ev.result.trim()) {
        lastText = ev.result.trim();
      }
    } catch {
      /* ignore non-json line */
    }
  }
  return {
    sessionId,
    content: lastText || (parsedAnyJson ? '' : clean),
  };
}

/**
 * 解析 WorkBuddy / Qoder `-o json` / `--output-format json` 输出，提取 `session_id` 与正文。
 * @param {string} stdout
 * @returns {{ sessionId: string, content: string }}
 */
export function parseJsonAgentOutput(stdout) {
  const clean = String(stdout || '').replace(ANSI_RE, '').trim();
  if (!clean) return { sessionId: '', content: '' };
  if (/Authentication required|Please use \/login/i.test(clean)) {
    throw new Error('WorkBuddy CLI 尚未登录，请先在终端完成 WorkBuddy CLI 授权登录后重试');
  }
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const candidate of [clean, lines[lines.length - 1] || '']) {
    if (!candidate.startsWith('{')) continue;
    try {
      const obj = JSON.parse(candidate);
      const sid = String(obj.session_id || obj.sessionId || obj.conversation_id || obj.thread_id || '').trim();
      const txt = obj.result ?? obj.content ?? obj.text ?? obj.message ?? obj.output;
      if (typeof txt === 'string' && txt.trim()) {
        return { sessionId: sid, content: txt.trim() };
      }
      if (sid) return { sessionId: sid, content: clean };
    } catch {
      /* fall back */
    }
  }
  return { sessionId: '', content: clean };
}

/** 兼容旧单测导出 */
export function parseWorkbuddyOutput(stdout) {
  return parseJsonAgentOutput(stdout).content;
}

/**
 * 安全执行子进程（兼容 Windows .cmd/.bat）。
 * @param {string} executable
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function execSafe(executable, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const isBatch = IS_WIN && /\.(?:cmd|bat)$/i.test(executable);
    const child = spawn(executable, args, {
      cwd: opts.cwd || process.cwd(),
      shell: isBatch,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeoutMs = Math.max(5_000, Number(opts.timeoutMs ?? 240_000));

    const finish = (/** @type {Error | null} */ err, /** @type {number | null} */ code = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ code, stdout, stderr });
    };

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    };

    const onAbort = () => {
      killChild();
      finish(new Error('Agent 执行已取消'));
    };
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(new Error(`Agent 执行超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.length > 512_000) stdout = stdout.slice(-512_000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
    });
    child.once('error', (err) => finish(err));
    child.once('close', (code) => finish(null, code));
  });
}

/**
 * 创建本机 Agent 持久化会话调度器。
 *
 * @param {{
 *   stateDir?: string,
 *   defaultCwd?: string,
 *   timeoutMs?: number,
 *   runner?: (executable: string, args: string[], opts?: { cwd?: string, timeoutMs?: number, signal?: AbortSignal }) => Promise<{ code: number | null, stdout: string, stderr: string }>
 * }} [opts]
 */
export function createLocalAgentRunner(opts = {}) {
  let defaultCwd = opts.defaultCwd || WORKAREA_DIR;
  const defaultTimeoutMs = Math.max(10_000, Number(opts.timeoutMs ?? 240_000));
  const runner = opts.runner ?? execSafe;
  const sessionsFile = opts.stateDir ? path.join(path.resolve(opts.stateDir), 'agent-sessions.json') : '';
  const sessionMap = sessionsFile ? readSessionsMap(sessionsFile) : {};

  function persistSessions() {
    if (sessionsFile) writeJsonAtomic(sessionsFile, sessionMap);
  }

  /**
   * 构造 CLI 参数（支持首轮建会话与后续 --resume 持久化续聊）。
   * @param {LocalAgentId} agentId
   * @param {{ prompt: string, cwd: string, isOwner: boolean, resumeSessionId?: string }} params
   */
  function buildArgs(agentId, params) {
    if (agentId === 'codex') {
      if (params.resumeSessionId) {
        return ['exec', 'resume', '--json', params.resumeSessionId, params.prompt];
      }
      const sandbox = params.isOwner ? 'workspace-write' : 'read-only';
      return ['exec', '--json', '--skip-git-repo-check', '-s', sandbox, '-C', params.cwd, params.prompt];
    }
    if (agentId === 'workbuddy') {
      const perm = params.isOwner ? 'acceptEdits' : 'plan';
      const args = ['-p', '--output-format', 'json', '--permission-mode', perm];
      if (params.resumeSessionId) args.push('--resume', params.resumeSessionId);
      args.push(params.prompt);
      return args;
    }
    if (agentId === 'qoder') {
      const args = ['-p', '-w', params.cwd, '-o', 'json'];
      if (params.resumeSessionId) args.push('-r', params.resumeSessionId);
      args.push(params.prompt);
      return args;
    }
    throw new Error(`不支持的本地 Agent：${agentId}`);
  }

  /**
   * 单轮无状态执行（供多模型讨论室或一次性指令使用）。
   * @param {LocalAgentId} agentId
   * @param {{ prompt: string, cwd?: string, isOwner?: boolean, timeoutMs?: number, signal?: AbortSignal }} req
   */
  async function runAgent(agentId, req) {
    return await sendSessionTurn(agentId, { ...req, imSessionId: '' });
  }

  /**
   * 持久化多轮会话执行（将 QQ/微信会话绑定到真实 Codex / WorkBuddy / Qoder 会话并复用其完整客户端能力）。
   * @param {LocalAgentId} agentId
   * @param {{
   *   imSessionId: string,
   *   prompt: string,
   *   cwd?: string,
   *   isOwner?: boolean,
   *   timeoutMs?: number,
   *   signal?: AbortSignal
   * }} req
   */
  async function sendSessionTurn(agentId, req) {
    const t0 = Date.now();
    const list = probeLocalAgents();
    const info = list.find((a) => a.id === agentId);
    if (!info || !info.installed || !info.executable) {
      throw new Error(`未检测到本机 ${agentId} 可执行文件，请确认已安装并在 PATH 中`);
    }

    const cwd = req.cwd || defaultCwd;
    const prompt = String(req.prompt || '').trim();
    if (!prompt) throw new Error('执行指令不能为空');

    const mapKey = req.imSessionId ? `${agentId}:${req.imSessionId}` : '';
    const existingId = mapKey ? (sessionMap[mapKey]?.clientSessionId || '') : '';

    const runOnce = async (/** @type {string} */ resumeSessionId) => {
      const args = buildArgs(agentId, {
        prompt,
        cwd,
        isOwner: req.isOwner === true,
        resumeSessionId: resumeSessionId || undefined,
      });
      const res = await runner(info.executable, args, {
        cwd,
        timeoutMs: req.timeoutMs ?? defaultTimeoutMs,
        signal: req.signal,
      });
      const rawOut = String(res.stdout || '').replace(ANSI_RE, '').trim();
      const rawErr = String(res.stderr || '').replace(ANSI_RE, '').trim();
      if (res.code !== 0 && !rawOut) {
        throw new Error(`${info.label} 退出码 ${res.code}：${rawErr.slice(0, 240) || '无输出'}`);
      }
      const parsed = agentId === 'codex' ? parseCodexJsonl(rawOut) : parseJsonAgentOutput(rawOut);
      return {
        sessionId: parsed.sessionId || resumeSessionId,
        content: parsed.content || rawErr || '（已完成，无文本输出）',
      };
    };

    let resumed = Boolean(existingId);
    let out;
    try {
      out = await runOnce(existingId);
    } catch (err) {
      // 若续聊失败（旧会话已被客户端清理），自动回退新建会话重试一次
      if (existingId && mapKey) {
        delete sessionMap[mapKey];
        persistSessions();
        resumed = false;
        out = await runOnce('');
      } else {
        throw err;
      }
    }

    if (mapKey && out.sessionId) {
      sessionMap[mapKey] = {
        clientSessionId: out.sessionId,
        cwd,
        updatedAt: new Date().toISOString(),
      };
      persistSessions();
    }

    return {
      ok: true,
      agentId,
      label: info.label,
      executable: info.executable,
      clientSessionId: out.sessionId,
      resumed,
      content: out.content,
      latencyMs: Date.now() - t0,
    };
  }

  return {
    probe: () => probeLocalAgents(),
    runAgent,
    sendSessionTurn,
    setDefaultCwd(/** @type {string} */ nextCwd) {
      if (typeof nextCwd === 'string' && nextCwd.trim()) defaultCwd = nextCwd.trim();
    },
    getDefaultCwd: () => defaultCwd,
    listSessions: () => ({ ...sessionMap }),
  };
}
