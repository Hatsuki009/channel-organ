// @ts-check
// im-gateway / src/room-engine.mjs —— 多模型自主讨论室核心引擎（零外部依赖）
//
// 特性：
//   1. 异构多模型 × 多角色席位：每个席位独立绑定 ModelHub 模型别名 + memory-core 角色 + shareFacts 隔离开关；
//   2. 三种发言仲裁模式：round-robin（有序轮询）/ moderator（动态点名）/ free-debate（交锋反驳优先）；
//   3. 实时 SSE 事件流 + 磁盘持久化（state/rooms/*.json）；
//   4. 人类随时插话（支持 @席位名 定向点名）、随时暂停/继续/终止、达到 [CONSENSUS] 自动提前收口；
//   5. 严格记忆卫生：辩论过程不污染 memory-core，仅人工「记住这条」或「生成共识并写入记忆」才经公开 HTTP 写入。

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createLocalAgentRunner } from './backends/local-agents.mjs';

const THINK_BLOCK_RE = /<\s*(?:think|thinking|thought|reasoning)\s*>([\s\S]*?)<\s*\/\s*(?:think|thinking|thought|reasoning)\s*>/gi;

/**
 * @typedef {'idle' | 'running' | 'paused' | 'completed' | 'stopped' | 'error'} RoomStatus
 * @typedef {'round-robin' | 'moderator' | 'free-debate'} ArbitrationMode
 *
 * @typedef {object} RoomSeat
 * @property {string} id
 * @property {string} name
 * @property {string} avatar
 * @property {string} color
 * @property {string} model
 * @property {string} personaId
 * @property {boolean} shareFacts
 * @property {string} rolePrompt
 *
 * @typedef {object} RoomMessage
 * @property {string} id
 * @property {number} seq
 * @property {'human' | 'seat' | 'system' | 'consensus'} role
 * @property {string} senderName
 * @property {string} [seatId]
 * @property {string} [avatar]
 * @property {string} [color]
 * @property {string} [model]
 * @property {string} [personaId]
 * @property {boolean} [shareFacts]
 * @property {string} content
 * @property {string} [thought]
 * @property {number} [latencyMs]
 * @property {number} [promptTokens]
 * @property {number} [completionTokens]
 * @property {boolean} [remembered]
 * @property {string} at
 *
 * @typedef {object} RoomRecord
 * @property {string} id
 * @property {string} title
 * @property {string} topic
 * @property {RoomStatus} status
 * @property {ArbitrationMode} mode
 * @property {number} maxTurns
 * @property {number} turnCount
 * @property {string} [nextSeatId]
 * @property {RoomSeat[]} seats
 * @property {RoomMessage[]} messages
 * @property {{ promptTokens: number, completionTokens: number, totalTokens: number }} usage
 * @property {string} [consensus]
 * @property {string} [lastError]
 * @property {string} createdAt
 * @property {string} updatedAt
 */

export const ROOM_TEMPLATES = Object.freeze({
  'architecture-review': {
    id: 'architecture-review',
    label: '🏗️ 架构评审局',
    desc: '架构师主方案 × 挑刺审查员找漏洞 × 裁判收口共识',
    mode: /** @type {ArbitrationMode} */ ('round-robin'),
    maxTurns: 6,
    seats: [
      {
        id: 'architect',
        name: '架构师',
        avatar: '🏗️',
        color: '#58a6ff',
        model: 'chat-pro',
        personaId: 'default',
        shareFacts: true,
        rolePrompt: '你是主架构师：提出清晰、可落地的系统方案，直指核心取舍，每次发言控制在 220 字以内。',
      },
      {
        id: 'critic',
        name: '审查员',
        avatar: '🔍',
        color: '#f85149',
        model: 'chat-fast',
        personaId: 'default',
        shareFacts: false,
        rolePrompt: '你是苛刻的技术审查员：专门找边界漏洞、安全风险、性能瓶颈和过度设计，敢于直接反驳，每次发言控制在 200 字以内。',
      },
      {
        id: 'judge',
        name: '综合裁判',
        avatar: '⚖️',
        color: '#3fb950',
        model: 'chat-pro',
        personaId: 'default',
        shareFacts: true,
        rolePrompt: '你是技术裁判：吸收双方论点、裁决分歧、给出可执行结论。若讨论已收敛，请在末尾附上 [CONSENSUS] 标记结束讨论。',
      },
    ],
  },
  brainstorm: {
    id: 'brainstorm',
    label: '🧠 深度脑暴局',
    desc: '发散创意 × 工程落地 × 毒舌用户视角',
    mode: /** @type {ArbitrationMode} */ ('free-debate'),
    maxTurns: 6,
    seats: [
      {
        id: 'visionary',
        name: '产品脑洞',
        avatar: '💡',
        color: '#d29922',
        model: 'chat-pro',
        personaId: 'default',
        shareFacts: true,
        rolePrompt: '你是产品创意总监：提出高辨识度、惊艳用户的产品构想，避免平庸套路，每次发言控制在 200 字以内。',
      },
      {
        id: 'builder',
        name: '极客工程',
        avatar: '🛠️',
        color: '#58a6ff',
        model: 'chat-fast',
        personaId: 'default',
        shareFacts: true,
        rolePrompt: '你是务实工程师：把脑洞拆解成最小可行实现，指出开发成本与技术捷径，每次发言控制在 200 字以内。',
      },
      {
        id: 'user_voice',
        name: '毒舌用户',
        avatar: '🗣️',
        color: '#bc8cff',
        model: 'chat-fast',
        personaId: 'default',
        shareFacts: false,
        rolePrompt: '你是挑剔的真实用户：直接吐槽不好用、太复杂或伪需求的地方，只保留真正爽的点，每次发言控制在 180 字以内。',
      },
    ],
  },
  debate: {
    id: 'debate',
    label: '⚖️ 正反辩论局',
    desc: '正方立论 × 反方拆台 × 主持总结',
    mode: /** @type {ArbitrationMode} */ ('round-robin'),
    maxTurns: 6,
    seats: [
      {
        id: 'pro',
        name: '正方辩手',
        avatar: '🔵',
        color: '#58a6ff',
        model: 'chat-pro',
        personaId: 'default',
        shareFacts: false,
        rolePrompt: '你是正方辩手：坚定支持议题立场，用事实和逻辑给出有力论据，直接回应反方质疑，控制在 200 字以内。',
      },
      {
        id: 'con',
        name: '反方辩手',
        avatar: '🔴',
        color: '#f85149',
        model: 'chat-fast',
        personaId: 'default',
        shareFacts: false,
        rolePrompt: '你是反方辩手：坚定反对议题立场，精准打击正方漏洞与隐含前提，控制在 200 字以内。',
      },
      {
        id: 'moderator',
        name: '主持人',
        avatar: '🎙️',
        color: '#3fb950',
        model: 'chat-pro',
        personaId: 'default',
        shareFacts: true,
        rolePrompt: '你是中立主持人：提炼双方交锋焦点、推动讨论深入；若核心论点已充分交锋，输出总结并在末尾加 [CONSENSUS]。',
      },
    ],
  },
  'agent-council': {
    id: 'agent-council',
    label: '🤖 三大 Agent 会诊',
    desc: 'Codex CLI × WorkBuddy × Qoder CLI 真实本地 Agent 同窗协同评审',
    mode: /** @type {ArbitrationMode} */ ('round-robin'),
    maxTurns: 6,
    seats: [
      {
        id: 'codex_seat',
        name: 'Codex',
        avatar: '⚡',
        color: '#f59e0b',
        model: 'agent:codex',
        personaId: 'default',
        shareFacts: true,
        rolePrompt: '你是 Codex 工程专家：从代码结构、边界条件与可测试性出发给出硬核方案，控制在 220 字以内。',
      },
      {
        id: 'workbuddy_seat',
        name: 'WorkBuddy',
        avatar: '🐟',
        color: '#10b981',
        model: 'agent:workbuddy',
        personaId: 'default',
        shareFacts: true,
        rolePrompt: '你是 WorkBuddy 协作搭档：从工程落地、用户体验与潜在踩坑点补充或反驳，控制在 220 字以内。',
      },
      {
        id: 'qoder_seat',
        name: 'Qoder',
        avatar: '🧭',
        color: '#38bdf8',
        model: 'agent:qoder',
        personaId: 'default',
        shareFacts: false,
        rolePrompt: '你是 Qoder 审校员：聚焦代码质量与架构简洁性，若讨论已达成可执行方案则在末尾输出 [CONSENSUS]。',
      },
    ],
  },
});

/**
 * 分离 <think>/<thinking> 思考块与正式正文。
 * @param {string} raw
 * @returns {{ thought: string, content: string }}
 */
export function splitThoughtAndContent(raw) {
  const str = String(raw ?? '');
  /** @type {string[]} */
  const thoughts = [];
  const cleaned = str
    .replace(THINK_BLOCK_RE, (_m, inner) => {
      const t = String(inner || '').trim();
      if (t) thoughts.push(t);
      return '';
    })
    .trim();
  return { thought: thoughts.join('\n\n'), content: cleaned };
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
 * @param {string} rawId
 */
function sanitizeRoomId(rawId) {
  const s = String(rawId ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!s || s === '.' || s === '..') throw new Error(`非法 roomId：${rawId}`);
  return s.slice(0, 64);
}

/**
 * 估算文本 Token 数（兜底：上游未返回 usage 时使用）。
 * @param {string} text
 */
function estimateTokens(text) {
  const s = String(text ?? '');
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

/**
 * 创建多模型自主讨论室引擎。
 *
 * @param {{
 *   stateDir: string,
 *   openaiBaseUrl?: string,
 *   modelHubUrl?: string,
 *   organUrl?: string,
 *   apiKey?: string,
 *   localAgents?: ReturnType<typeof createLocalAgentRunner>,
 *   fetchFn?: typeof fetch,
 *   now?: () => string
 * }} opts
 */
export function createRoomEngine(opts) {
  const roomsDir = path.join(path.resolve(opts.stateDir), 'rooms');
  const templatesFile = path.join(path.resolve(opts.stateDir), 'room-templates.json');
  mkdirSync(roomsDir, { recursive: true });
  const openaiBaseUrl = String(opts.openaiBaseUrl || 'http://127.0.0.1:3740/v1').replace(/\/+$/, '');
  const modelHubUrl = String(opts.modelHubUrl || 'http://127.0.0.1:3738/v1').replace(/\/+$/, '');
  const organUrl = String(opts.organUrl || 'http://127.0.0.1:3737').replace(/\/+$/, '');
  const apiKey = String(opts.apiKey || process.env.IM_GATEWAY_API_KEY || '');
  const localAgents = opts.localAgents ?? createLocalAgentRunner();
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? (() => new Date().toISOString());

  /** @returns {Record<string, any>} */
  function readCustomTemplates() {
    if (!existsSync(templatesFile)) return {};
    try {
      const data = JSON.parse(readFileSync(templatesFile, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }

  /** @returns {Record<string, any>} */
  function getAllTemplates() {
    const custom = readCustomTemplates();
    /** @type {Record<string, any>} */
    const merged = {};
    for (const [k, v] of Object.entries(ROOM_TEMPLATES)) {
      merged[k] = custom[k]
        ? { ...JSON.parse(JSON.stringify(v)), ...custom[k], id: k, builtin: true, customized: true }
        : { ...JSON.parse(JSON.stringify(v)), builtin: true, customized: false };
    }
    for (const [k, v] of Object.entries(custom)) {
      if (!merged[k]) {
        merged[k] = { ...v, id: k, builtin: false, customized: true };
      }
    }
    return merged;
  }

  /**
   * 保存或新建讨论模式模板（支持修改内置 3 种模式的提示词，也支持自由新增自定义模式）。
   * @param {{
   *   id?: string,
   *   label: string,
   *   desc?: string,
   *   mode?: ArbitrationMode,
   *   maxTurns?: number,
   *   seats: RoomSeat[]
   * }} input
   */
  function saveTemplate(input) {
    const label = String(input?.label || '').trim();
    if (!label) throw new Error('模式名称不能为空');
    if (!Array.isArray(input?.seats) || input.seats.length < 2) {
      throw new Error('讨论模式至少需要 2 个席位');
    }
    const rawId = String(input?.id || '').trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
    const id = rawId || `tpl_${Date.now().toString(36)}_${randomUUID().slice(0, 4)}`;
    const seats = input.seats.map((s, idx) => ({
      id: String(s.id || `seat_${idx + 1}`).trim(),
      name: String(s.name || `席位 ${idx + 1}`).trim(),
      avatar: String(s.avatar || ['🏗️', '🔍', '⚖️', '💡', '🛠️'][idx % 5]),
      color: String(s.color || ['#58a6ff', '#f85149', '#3fb950', '#d29922', '#bc8cff'][idx % 5]),
      model: String(s.model || 'chat-fast').trim(),
      personaId: String(s.personaId || 'default').trim() || 'default',
      shareFacts: Boolean(s.shareFacts),
      rolePrompt: String(s.rolePrompt || '').trim(),
    }));
    const custom = readCustomTemplates();
    custom[id] = {
      id,
      label,
      desc: String(input?.desc || '').trim(),
      mode: input?.mode === 'free-debate' || input?.mode === 'moderator' ? input.mode : 'round-robin',
      maxTurns: Math.max(2, Math.min(20, Number(input?.maxTurns ?? 6))),
      seats,
      updatedAt: now(),
    };
    writeJsonAtomic(templatesFile, custom);
    return getAllTemplates()[id];
  }

  /**
   * 删除自定义模式，或将已修改的内置模式恢复出厂默认。
   * @param {string} id
   */
  function deleteTemplate(id) {
    const custom = readCustomTemplates();
    delete custom[id];
    writeJsonAtomic(templatesFile, custom);
    return { ok: true, templates: getAllTemplates() };
  }

  /** @type {Map<string, Set<(evt: { type: string, data: any }) => void>>} */
  const subscribers = new Map();
  /** @type {Map<string, { abort: AbortController, paused: boolean, stopRequested: boolean }>} */
  const activeRuns = new Map();

  /**
   * @param {string} roomId
   */
  function roomFileOf(roomId) {
    return path.join(roomsDir, `${sanitizeRoomId(roomId)}.json`);
  }

  /**
   * @param {string} roomId
   * @returns {RoomRecord | null}
   */
  function getRoom(roomId) {
    try {
      const f = roomFileOf(roomId);
      if (!existsSync(f)) return null;
      return /** @type {RoomRecord} */ (JSON.parse(readFileSync(f, 'utf8')));
    } catch {
      return null;
    }
  }

  /**
   * @param {RoomRecord} room
   */
  function saveRoom(room) {
    room.updatedAt = now();
    writeJsonAtomic(roomFileOf(room.id), room);
  }

  /**
   * @param {string} roomId
   * @param {string} type
   * @param {any} data
   */
  function emit(roomId, type, data) {
    const set = subscribers.get(roomId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn({ type, data });
      } catch {
        /* 订阅者异常隔离 */
      }
    }
  }

  /**
   * @param {string} roomId
   * @param {(evt: { type: string, data: any }) => void} listener
   */
  function subscribe(roomId, listener) {
    let set = subscribers.get(roomId);
    if (!set) {
      set = new Set();
      subscribers.set(roomId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) subscribers.delete(roomId);
    };
  }

  function listRooms() {
    if (!existsSync(roomsDir)) return [];
    const files = readdirSync(roomsDir).filter((f) => f.endsWith('.json'));
    /** @type {Array<Record<string, any>>} */
    const rows = [];
    for (const f of files) {
      try {
        const r = /** @type {RoomRecord} */ (JSON.parse(readFileSync(path.join(roomsDir, f), 'utf8')));
        rows.push({
          id: r.id,
          title: r.title,
          topic: r.topic,
          status: activeRuns.has(r.id) ? r.status : (r.status === 'running' ? 'stopped' : r.status),
          mode: r.mode,
          turnCount: r.turnCount,
          maxTurns: r.maxTurns,
          seatCount: r.seats.length,
          totalTokens: r.usage?.totalTokens || 0,
          updatedAt: r.updatedAt,
        });
      } catch {
        /* ignore bad file */
      }
    }
    rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return rows;
  }

  /**
   * 创建新讨论室（支持模板一键初始化或自定义席位）。
   * @param {{
   *   title?: string,
   *   topic: string,
   *   templateId?: string,
   *   mode?: ArbitrationMode,
   *   maxTurns?: number,
   *   seats?: RoomSeat[]
   * }} input
   */
  function createRoom(input) {
    const topic = String(input?.topic || '').trim();
    if (!topic) throw new Error('讨论议题 topic 不能为空');
    const allTemplates = getAllTemplates();
    const tpl = allTemplates[String(input?.templateId || 'architecture-review')]
      || allTemplates['architecture-review']
      || ROOM_TEMPLATES['architecture-review'];
    const seats = Array.isArray(input?.seats) && input.seats.length >= 2
      ? input.seats.map((s, idx) => ({
        id: String(s.id || `seat_${idx + 1}`).trim(),
        name: String(s.name || `席位 ${idx + 1}`).trim(),
        avatar: String(s.avatar || '🤖'),
        color: String(s.color || '#58a6ff'),
        model: String(s.model || 'chat-fast').trim(),
        personaId: String(s.personaId || 'default').trim() || 'default',
        shareFacts: Boolean(s.shareFacts),
        rolePrompt: String(s.rolePrompt || '').trim(),
      }))
      : JSON.parse(JSON.stringify(tpl.seats));

    const ts = now();
    const id = `room_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    /** @type {RoomRecord} */
    const room = {
      id,
      title: String(input?.title || topic.slice(0, 28)).trim(),
      topic,
      status: 'idle',
      mode: input?.mode || tpl.mode || 'round-robin',
      maxTurns: Math.max(2, Math.min(20, Number(input?.maxTurns ?? tpl.maxTurns ?? 6))),
      turnCount: 0,
      seats,
      messages: [
        {
          id: `msg_${randomUUID().slice(0, 8)}`,
          seq: 1,
          role: 'human',
          senderName: '主持人（你）',
          avatar: '👤',
          color: '#e6edf3',
          content: topic,
          at: ts,
        },
      ],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      createdAt: ts,
      updatedAt: ts,
    };
    saveRoom(room);
    return room;
  }

  /**
   * 更新讨论室配置（席位、模式、最大轮次）。
   * @param {string} roomId
   * @param {{ title?: string, mode?: ArbitrationMode, maxTurns?: number, seats?: RoomSeat[] }} patch
   */
  function updateRoom(roomId, patch) {
    const room = getRoom(roomId);
    if (!room) throw new Error(`讨论室不存在：${roomId}`);
    if (typeof patch.title === 'string' && patch.title.trim()) room.title = patch.title.trim();
    if (patch.mode === 'round-robin' || patch.mode === 'moderator' || patch.mode === 'free-debate') {
      room.mode = patch.mode;
    }
    if (Number.isFinite(Number(patch.maxTurns))) {
      room.maxTurns = Math.max(2, Math.min(20, Number(patch.maxTurns)));
    }
    if (Array.isArray(patch.seats) && patch.seats.length >= 2) {
      room.seats = patch.seats;
    }
    saveRoom(room);
    emit(roomId, 'room_state', room);
    return room;
  }

  /**
   * @param {string} roomId
   */
  function deleteRoom(roomId) {
    stopRoom(roomId);
    const f = roomFileOf(roomId);
    if (existsSync(f)) unlinkSync(f);
    return { ok: true };
  }

  /**
   * 从 ModelHub 拉取实时可用模型列表，并在顶部置入本机官方 Coding Agent 别名（agent:codex / workbuddy / qoder）。
   */
  async function listModels() {
    const agentModels = ['agent:codex', 'agent:workbuddy', 'agent:qoder'];
    try {
      const res = await fetchFn(`${modelHubUrl}/models`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return [...agentModels, 'chat-pro', 'chat-fast', 'dsh', 'qq-chat'];
      /** @type {Record<string, any>} */
      const body = await res.json();
      const ids = Array.isArray(body?.data) ? body.data.map((/** @type {any} */ m) => String(m?.id || '')).filter(Boolean) : [];
      return [...agentModels, ...(ids.length ? ids : ['chat-pro', 'chat-fast', 'dsh', 'qq-chat'])];
    } catch {
      return [...agentModels, 'chat-pro', 'chat-fast', 'dsh', 'qq-chat'];
    }
  }

  /**
   * 按席位配置安全召回 memory-core（shareFacts=false 强制收紧隔离）。
   * @param {RoomSeat} seat
   * @param {string} query
   */
  async function recallForSeat(seat, query) {
    try {
      const res = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: query.slice(0, 300),
          personaId: seat.personaId || 'default',
          ...(seat.shareFacts === false ? { shareFactsOverride: false } : {}),
          fidelity: 'essence',
          limit: 4,
        }),
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return '';
      /** @type {Record<string, any>} */
      const data = await res.json().catch(() => ({}));
      const items = Array.isArray(data?.items) ? data.items : [];
      return items.map((/** @type {any} */ it) => `- [${it.kind || 'work'}] ${it.text}`).join('\n');
    } catch {
      return '';
    }
  }

  /**
   * 发言仲裁器：决定下一位发言席位。
   * 优先级：1. 人类 @指定席位 → 2. round-robin / free-debate / moderator 规则。
   * @param {RoomRecord} room
   * @returns {RoomSeat}
   */
  function selectNextSeat(room) {
    if (room.nextSeatId) {
      const forced = room.seats.find((s) => s.id === room.nextSeatId);
      room.nextSeatId = undefined;
      if (forced) return forced;
    }

    const seatMsgs = room.messages.filter((m) => m.role === 'seat');
    const lastSeatMsg = seatMsgs[seatMsgs.length - 1];

    if (room.mode === 'free-debate' && lastSeatMsg && room.seats.length >= 2) {
      // 反驳优先：跳过刚发过言的席位，优先挑不同立场且发言次数最少的席位
      /** @type {Map<string, number>} */
      const counts = new Map(room.seats.map((s) => [s.id, 0]));
      for (const m of seatMsgs) {
        if (m.seatId) counts.set(m.seatId, (counts.get(m.seatId) || 0) + 1);
      }
      const candidates = room.seats.filter((s) => s.id !== lastSeatMsg.seatId);
      candidates.sort((a, b) => (counts.get(a.id) || 0) - (counts.get(b.id) || 0));
      return candidates[0];
    }

    if (room.mode === 'moderator' && lastSeatMsg) {
      // 检查上一条发言是否点名了某个席位
      const mentioned = room.seats.find(
        (s) => s.id !== lastSeatMsg.seatId && lastSeatMsg.content.includes(s.name),
      );
      if (mentioned) return mentioned;
    }

    // 默认 round-robin
    const idx = seatMsgs.length % room.seats.length;
    return room.seats[idx];
  }

  /**
   * 执行单个席位的一轮发言。
   * @param {RoomRecord} room
   * @param {RoomSeat} seat
   * @param {AbortSignal} signal
   */
  async function runOneSeatTurn(room, seat, signal) {
    const t0 = Date.now();
    emit(room.id, 'turn_start', {
      seatId: seat.id,
      seatName: seat.name,
      avatar: seat.avatar,
      model: seat.model,
      turn: room.turnCount + 1,
      maxTurns: room.maxTurns,
    });

    const recentMsgs = room.messages.slice(-10);
    const queryHint = recentMsgs[recentMsgs.length - 1]?.content || room.topic;
    const memBlock = await recallForSeat(seat, queryHint);

    // 静态稳定系统前缀（保 KV Cache 命中）
    const seatRoster = room.seats.map((s) => `${s.name}(${s.model})`).join('、');
    const systemPrompt = [
      `你正在参加一个多模型讨论室「${room.title}」，当前议题：${room.topic}`,
      `参会席位：${seatRoster}。你的席位是「${seat.name}」（模型：${seat.model}）。`,
      seat.rolePrompt || '请基于你的专业视角发表精炼、有信息量的见解，不要客套。',
      '规则：直接回应前序发言的关键分歧或补充实质方案，不要复述别人说过的话；不要写长篇大论。',
      memBlock ? `【你的相关记忆】\n${memBlock}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const transcript = recentMsgs
      .map((m) => `[${m.senderName}${m.model ? ` / ${m.model}` : ''}]: ${m.content}`)
      .join('\n\n');

    let rawContent = '';
    let rawReasoning = '';
    let promptTokens = 0;
    let completionTokens = 0;

    // 若席位绑定了本机官方 Coding Agent（agent:codex / agent:workbuddy / agent:qoder），直连本地 CLI 执行
    const agentMatch = /^agent:(codex|workbuddy|qoder)$/i.exec(seat.model);
    if (agentMatch) {
      const agentId = /** @type {'codex' | 'workbuddy' | 'qoder'} */ (agentMatch[1].toLowerCase());
      const combinedPrompt = `${systemPrompt}\n\n以下是目前的讨论记录，请以「${seat.name}」的身份进行本轮简洁发言（直接给出观点，不要修改本地文件）：\n\n${transcript}`;
      const agentRes = await localAgents.runAgent(agentId, {
        prompt: combinedPrompt,
        isOwner: false, // 讨论室中一律只读沙箱，防止辩论中途误改工作区文件
        signal,
      });
      rawContent = agentRes.content;
      promptTokens = estimateTokens(combinedPrompt);
      completionTokens = estimateTokens(rawContent);
    } else {
      /** @type {Record<string, string>} */
      const headers = {
        'content-type': 'application/json',
        'x-cg-session-id': `room:${room.id}:${seat.id}`,
      };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const res = await fetchFn(`${openaiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: seat.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `以下是目前的讨论记录，请以「${seat.name}」的身份进行本轮发言：\n\n${transcript}` },
          ],
        }),
        signal,
      });

      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        throw new Error(`席位「${seat.name}」(${seat.model}) 请求失败：HTTP ${res.status} ${errTxt.slice(0, 120)}`);
      }
      /** @type {Record<string, any>} */
      const body = await res.json();
      rawContent = String(body?.choices?.[0]?.message?.content ?? '').trim();
      rawReasoning = String(body?.choices?.[0]?.message?.reasoning_content ?? '').trim();
      promptTokens = Number(body?.usage?.prompt_tokens ?? estimateTokens(systemPrompt + transcript));
      completionTokens = Number(body?.usage?.completion_tokens ?? estimateTokens(rawContent));
    }

    const split = splitThoughtAndContent(rawContent);
    const thought = [rawReasoning, split.thought].filter(Boolean).join('\n\n');
    const content = split.content || rawContent || '（本轮无有效输出）';
    const latencyMs = Date.now() - t0;

    const hasConsensusTag = /\[CONSENSUS\]/i.test(content);
    const displayContent = content.replace(/\[CONSENSUS\]/gi, '').trim();

    /** @type {RoomMessage} */
    const msg = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      seq: (room.messages[room.messages.length - 1]?.seq || 0) + 1,
      role: 'seat',
      senderName: seat.name,
      seatId: seat.id,
      avatar: seat.avatar,
      color: seat.color,
      model: seat.model,
      personaId: seat.personaId,
      shareFacts: seat.shareFacts,
      content: displayContent,
      ...(thought ? { thought } : {}),
      latencyMs,
      promptTokens,
      completionTokens,
      at: now(),
    };

    room.messages.push(msg);
    room.turnCount += 1;
    room.usage.promptTokens += promptTokens;
    room.usage.completionTokens += completionTokens;
    room.usage.totalTokens = room.usage.promptTokens + room.usage.completionTokens;
    saveRoom(room);
    emit(room.id, 'message', msg);

    return { msg, reachedConsensus: hasConsensusTag };
  }

  /**
   * 启动或恢复讨论室自主多轮讨论。
   * @param {string} roomId
   * @param {{ additionalTurns?: number }} [runOpts]
   */
  async function startRoom(roomId, runOpts = {}) {
    const room = getRoom(roomId);
    if (!room) throw new Error(`讨论室不存在：${roomId}`);
    if (activeRuns.has(roomId)) {
      const existing = activeRuns.get(roomId);
      if (existing) existing.paused = false;
      room.status = 'running';
      saveRoom(room);
      emit(roomId, 'room_state', room);
      return room;
    }

    if (runOpts.additionalTurns && room.turnCount >= room.maxTurns) {
      room.maxTurns = Math.min(20, room.turnCount + Number(runOpts.additionalTurns));
    }

    const ctl = { abort: new AbortController(), paused: false, stopRequested: false };
    activeRuns.set(roomId, ctl);
    room.status = 'running';
    room.lastError = undefined;
    saveRoom(room);
    emit(roomId, 'room_state', room);

    void (async () => {
      try {
        while (!ctl.stopRequested) {
          const latest = getRoom(roomId);
          if (!latest) break;
          if (ctl.paused) {
            latest.status = 'paused';
            saveRoom(latest);
            emit(roomId, 'room_state', latest);
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          if (latest.turnCount >= latest.maxTurns) {
            latest.status = 'completed';
            saveRoom(latest);
            emit(roomId, 'room_state', latest);
            emit(roomId, 'done', { reason: 'max_turns' });
            break;
          }
          const seat = selectNextSeat(latest);
          const { reachedConsensus } = await runOneSeatTurn(latest, seat, ctl.abort.signal);
          if (reachedConsensus) {
            latest.status = 'completed';
            saveRoom(latest);
            emit(roomId, 'room_state', latest);
            emit(roomId, 'done', { reason: 'consensus' });
            break;
          }
        }
      } catch (err) {
        const latest = getRoom(roomId);
        if (latest) {
          if (ctl.stopRequested) {
            latest.status = 'stopped';
          } else {
            latest.status = 'error';
            latest.lastError = err instanceof Error ? err.message : String(err);
            emit(roomId, 'error', { error: latest.lastError });
          }
          saveRoom(latest);
          emit(roomId, 'room_state', latest);
        }
      } finally {
        activeRuns.delete(roomId);
      }
    })();

    return room;
  }

  /**
   * @param {string} roomId
   */
  function pauseRoom(roomId) {
    const ctl = activeRuns.get(roomId);
    if (ctl) ctl.paused = true;
    const room = getRoom(roomId);
    if (room && room.status === 'running') {
      room.status = 'paused';
      saveRoom(room);
      emit(roomId, 'room_state', room);
    }
    return room;
  }

  /**
   * @param {string} roomId
   */
  function stopRoom(roomId) {
    const ctl = activeRuns.get(roomId);
    if (ctl) {
      ctl.stopRequested = true;
      ctl.abort.abort();
      activeRuns.delete(roomId);
    }
    const room = getRoom(roomId);
    if (room && (room.status === 'running' || room.status === 'paused')) {
      room.status = 'stopped';
      saveRoom(room);
      emit(roomId, 'room_state', room);
      emit(roomId, 'done', { reason: 'stopped' });
    }
    return room;
  }

  /**
   * 人类随时插话（支持 @席位名 定向点名下一位回应）。
   * @param {string} roomId
   * @param {{ text: string, targetSeatId?: string }} input
   */
  function interject(roomId, input) {
    const room = getRoom(roomId);
    if (!room) throw new Error(`讨论室不存在：${roomId}`);
    const text = String(input?.text || '').trim();
    if (!text) throw new Error('插话内容不能为空');

    let targetSeatId = input?.targetSeatId || '';
    if (!targetSeatId) {
      const atMatch = /@([^\s，。！？,!?]+)/.exec(text);
      if (atMatch) {
        const hit = room.seats.find((s) => s.name === atMatch[1] || s.id === atMatch[1]);
        if (hit) targetSeatId = hit.id;
      }
    }
    if (targetSeatId) room.nextSeatId = targetSeatId;

    /** @type {RoomMessage} */
    const msg = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      seq: (room.messages[room.messages.length - 1]?.seq || 0) + 1,
      role: 'human',
      senderName: '主持人（你）',
      avatar: '👤',
      color: '#e6edf3',
      content: text,
      at: now(),
    };
    room.messages.push(msg);
    // 若讨论室已满轮次，自动顺延 2 轮以便模型回应插话
    if (room.turnCount >= room.maxTurns) {
      room.maxTurns = Math.min(20, room.turnCount + 2);
    }
    saveRoom(room);
    emit(roomId, 'message', msg);
    emit(roomId, 'room_state', room);
    return { room, msg };
  }

  /**
   * 汇总整场多模型讨论的最终共识，并可选高纯度写回 memory-core（含隔离席位时自动打 noPromote）。
   * @param {string} roomId
   * @param {{ writeToMemory?: boolean, model?: string }} [synOpts]
   */
  async function synthesizeConsensus(roomId, synOpts = {}) {
    const room = getRoom(roomId);
    if (!room) throw new Error(`讨论室不存在：${roomId}`);
    const transcript = room.messages
      .filter((m) => m.role === 'human' || m.role === 'seat')
      .map((m) => `[${m.senderName}${m.model ? ` / ${m.model}` : ''}]: ${m.content}`)
      .join('\n\n');

    const model = String(synOpts.model || room.seats[0]?.model || 'chat-pro');
    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetchFn(`${openaiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'system',
            content: '请用简洁结构化中文总结这场多模型讨论：1) 核心共识结论（2~3条）；2) 仍存在的分歧/风险；3) 建议的下一步动作。总字数不超过 350 字。',
          },
          { role: 'user', content: `议题：${room.topic}\n\n讨论记录：\n${transcript}` },
        ],
      }),
    });
    if (!res.ok) throw new Error(`共识汇总失败：HTTP ${res.status}`);
    /** @type {Record<string, any>} */
    const body = await res.json();
    const { content } = splitThoughtAndContent(String(body?.choices?.[0]?.message?.content ?? ''));
    const consensusText = content || '（未生成有效共识）';

    let memoryWritten = false;
    if (synOpts.writeToMemory) {
      const hasIsolatedSeat = room.seats.some((s) => s.shareFacts === false);
      const r = await fetchFn(`${organUrl}/api/v1/organ/remember`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: `多模型讨论共识「${room.title}」：${consensusText.replace(/\s+/g, ' ').slice(0, 220)}`,
          kind: 'work',
          tags: ['multi-model-room', 'consensus'],
          organ: 'im-gateway-room',
          ...(hasIsolatedSeat ? { shareFacts: false, noPromote: true } : {}),
        }),
      }).catch(() => null);
      memoryWritten = Boolean(r && r.ok);
    }

    /** @type {RoomMessage} */
    const msg = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      seq: (room.messages[room.messages.length - 1]?.seq || 0) + 1,
      role: 'consensus',
      senderName: memoryWritten ? '✨ 最终共识（已写入 MemoryCore）' : '✨ 最终共识',
      avatar: '✨',
      color: '#3fb950',
      model,
      content: consensusText,
      remembered: memoryWritten,
      at: now(),
    };
    room.consensus = consensusText;
    room.messages.push(msg);
    saveRoom(room);
    emit(roomId, 'message', msg);
    emit(roomId, 'consensus', { consensus: consensusText, memoryWritten });
    return { consensus: consensusText, memoryWritten, msg };
  }

  /**
   * 手动将单条高价值发言写入 memory-core。
   * @param {string} roomId
   * @param {string} msgId
   */
  async function rememberMessage(roomId, msgId) {
    const room = getRoom(roomId);
    if (!room) throw new Error(`讨论室不存在：${roomId}`);
    const msg = room.messages.find((m) => m.id === msgId);
    if (!msg) throw new Error(`消息不存在：${msgId}`);
    const isolated = msg.shareFacts === false;
    const res = await fetchFn(`${organUrl}/api/v1/organ/remember`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: `[${room.title} · ${msg.senderName}] ${msg.content.replace(/\s+/g, ' ').slice(0, 220)}`,
        kind: 'work',
        personaId: msg.personaId || 'default',
        tags: ['multi-model-room', 'pinned-turn'],
        organ: 'im-gateway-room',
        ...(isolated ? { shareFacts: false, noPromote: true } : {}),
      }),
    });
    if (!res.ok) throw new Error(`写入 memory-core 失败：HTTP ${res.status}`);
    msg.remembered = true;
    saveRoom(room);
    emit(roomId, 'room_state', room);
    return { ok: true, msg };
  }

  /**
   * 导出整场讨论为标准 Markdown 文档。
   * @param {string} roomId
   */
  function exportMarkdown(roomId) {
    const room = getRoom(roomId);
    if (!room) throw new Error(`讨论室不存在：${roomId}`);
    const lines = [
      `# ${room.title}`,
      '',
      `- **议题**：${room.topic}`,
      `- **仲裁模式**：${room.mode} | **轮次**：${room.turnCount}/${room.maxTurns} | **总消耗 Token**：${room.usage.totalTokens}`,
      `- **席位**：${room.seats.map((s) => `${s.avatar} ${s.name}（模型: \`${s.model}\`, 角色: \`${s.personaId}\`, shareFacts: ${s.shareFacts}）`).join(' / ')}`,
      '',
      '---',
      '',
    ];
    for (const m of room.messages) {
      lines.push(`### ${m.avatar || ''} ${m.senderName}${m.model ? ` \`${m.model}\`` : ''}`);
      lines.push('');
      lines.push(m.content);
      lines.push('');
    }
    return lines.join('\n');
  }

  /**
   * 供 QQ / 微信 `/room <议题>` 远程一键触发：跑完指定轮次并返回精炼共识文本。
   * @param {{ topic: string, templateId?: string, maxTurns?: number }} input
   */
  async function runHeadlessForIm(input) {
    const room = createRoom({
      topic: input.topic,
      templateId: input.templateId || 'architecture-review',
      maxTurns: Math.min(6, Math.max(2, Number(input.maxTurns ?? 4))),
    });
    const ctl = { abort: new AbortController(), paused: false, stopRequested: false };
    activeRuns.set(room.id, ctl);
    room.status = 'running';
    saveRoom(room);
    try {
      while (!ctl.stopRequested && room.turnCount < room.maxTurns) {
        const seat = selectNextSeat(room);
        const { reachedConsensus } = await runOneSeatTurn(room, seat, ctl.abort.signal);
        if (reachedConsensus) break;
      }
      room.status = ctl.stopRequested ? 'stopped' : 'completed';
      saveRoom(room);
      const syn = await synthesizeConsensus(room.id, { writeToMemory: false });
      return { room, consensus: syn.consensus };
    } finally {
      activeRuns.delete(room.id);
    }
  }

  return {
    templates: ROOM_TEMPLATES,
    getAllTemplates,
    saveTemplate,
    deleteTemplate,
    listRooms,
    getRoom,
    createRoom,
    updateRoom,
    deleteRoom,
    listModels,
    subscribe,
    startRoom,
    pauseRoom,
    stopRoom,
    interject,
    synthesizeConsensus,
    rememberMessage,
    exportMarkdown,
    runHeadlessForIm,
  };
}
