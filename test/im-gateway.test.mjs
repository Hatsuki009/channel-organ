import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assertChannelPolicy, createIngressEnvelope } from '../src/envelope.mjs';
import { parseImCommand } from '../src/commands.mjs';
import { formatImReply, redactOutboundText } from '../src/redact.mjs';
import {
  createQqOfficialAdapter,
  deriveQqEd25519KeyPair,
  normalizeQqDispatchEvent,
  signQqWebhookValidation,
  verifyQqWebhookSignature,
} from '../src/adapters/qq-official.mjs';
import { createWechatIlinkAdapter } from '../src/adapters/wechat-ilink.mjs';
import { createQqOneBotAdapter, normalizeOneBotEvent, parseOneBotMessage } from '../src/adapters/qq-onebot.mjs';
import { createDshEngine, extractDshAssistantText, mintDshCookies, resolveDshAccessPolicy } from '../src/backends/dsh-engine.mjs';
import { createLocalAgentRunner, parseWorkbuddyOutput } from '../src/backends/local-agents.mjs';
import { encodeQrMatrix, renderQrSvg } from '../src/qrcode-svg.mjs';
import { createRoomEngine } from '../src/room-engine.mjs';
import { createSessionController } from '../src/session-controller.mjs';
import { createImGateway } from '../src/gateway.mjs';

describe('im-gateway 核心契约、QQ 官方 API v2 与微信 iLink 适配器', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('非官方/半官方通道未显式 acknowledgeRisk 时强制 fail-closed 拒绝启用', () => {
    const okOfficial = assertChannelPolicy({ adapter: 'qq-official', officialLevel: 'official' });
    assert.equal(okOfficial.ok, true);

    const blocked = assertChannelPolicy({ adapter: 'wechat-ilink', officialLevel: 'semi-official', acknowledgeRisk: false });
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.error), /acknowledgeRisk: true/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-wx-deny-'));
    dirs.push(dir);
    assert.throws(
      () => createWechatIlinkAdapter({ acknowledgeRisk: false, stateDir: dir, onEnvelope: () => {} }),
      /acknowledgeRisk: true/,
    );
  });

  it('通用斜杠指令解析：剥离任意括号外壳、仅查最后非空行、避开代码块', () => {
    assert.deepEqual(parseImCommand('[15:30] 【主人】 /role coder'), { kind: 'role', roleId: 'coder' });
    assert.deepEqual(parseImCommand('（DM） /facts off'), { kind: 'facts', enabled: false });
    assert.deepEqual(parseImCommand('/共享事实 开启'), { kind: 'facts', enabled: true });
    assert.deepEqual(parseImCommand('确认 #a3f'), { kind: 'confirm', decision: 'approve', confirmCode: 'A3F' });
    assert.deepEqual(parseImCommand('取消 B2E'), { kind: 'confirm', decision: 'reject', confirmCode: 'B2E' });

    // 代码块内的指令绝不能误触发
    assert.equal(parseImCommand('```bash\n/role coder\n```'), null);
    // 非最后一行绝不能误触发
    assert.equal(parseImCommand('/role coder\n刚才只是举个例子'), null);
  });

  it('出站脱敏与 1500 字长输出折叠：shareFacts=false 彻底遮蔽本机绝对路径与凭据', () => {
    const raw = '配置文件位于 X:\\ExampleWorkspace\\project\\config.json，密钥 Bearer tok_example_secret_1234567890';
    const strict = redactOutboundText(raw, { shareFacts: false, channelType: 'dm' });
    assert.equal(strict.includes('ExampleWorkspace'), false);
    assert.equal(strict.includes('tok_example_secret_1234567890'), false);
    assert.ok(strict.includes('[LOCAL_PATH]'));
    assert.ok(strict.includes('[REDACTED]'));

    const longText = '测试输出内容'.repeat(400);
    const folded = formatImReply(longText, {
      artifacts: ['X:\\ExampleWorkspace\\report.md'],
      maxChars: 1500,
      dashboardUrl: 'http://127.0.0.1:3742',
      shareFacts: false,
      channelType: 'group',
    });
    assert.ok(folded.length <= 1500);
    assert.ok(folded.includes('report.md'));
    assert.equal(folded.includes('ExampleWorkspace'), false);
  });

  it('QQ 官方 API v2：Ed25519 Webhook 验签、op:13 回调验证与群 @ 归一化', async () => {
    const secret = 'test_qq_secret_key_123456';
    const { privateKey } = deriveQqEd25519KeyPair(secret);

    // 1. op:13 回调验证签名
    const val = signQqWebhookValidation({ plainToken: 'tok_abc', eventTs: '1700000000', clientSecret: secret });
    assert.equal(val.plain_token, 'tok_abc');
    assert.equal(val.signature.length, 128);

    // 2. Webhook 请求体签名与篡改拦截
    const payload = JSON.stringify({
      op: 0,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'msg_101',
        group_openid: 'grp_001',
        content: '<@!999888> /status',
        author: { member_openid: 'usr_001' },
      },
    });
    const ts = '1700000001';
    const sigHex = cryptoSign(null, Buffer.from(`${ts}${payload}`, 'utf8'), privateKey).toString('hex');
    assert.equal(verifyQqWebhookSignature({ rawBody: payload, timestamp: ts, signatureHex: sigHex, clientSecret: secret }), true);
    assert.equal(verifyQqWebhookSignature({ rawBody: payload + 'x', timestamp: ts, signatureHex: sigHex, clientSecret: secret }), false);

    // 3. 适配器 Webhook 处理与事件归一化
    /** @type {any[]} */
    const received = [];
    const qq = createQqOfficialAdapter({
      appId: 'app_1',
      clientSecret: secret,
      mode: 'webhook',
      isOwner: (id) => id === 'usr_001',
      onEnvelope: (env) => {
        received.push(env);
      },
    });
    const badRes = await qq.handleWebhookRequest({
      rawBody: payload,
      headers: { 'x-signature-ed25519': '00'.repeat(64), 'x-signature-timestamp': ts },
    });
    assert.equal(badRes.status, 401);

    const okRes = await qq.handleWebhookRequest({
      rawBody: payload,
      headers: { 'x-signature-ed25519': sigHex, 'x-signature-timestamp': ts },
    });
    assert.equal(okRes.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0].platform, 'qq');
    assert.equal(received[0].channelType, 'group');
    assert.equal(received[0].channelId, 'grp_001');
    assert.equal(received[0].senderId, 'usr_001');
    assert.equal(received[0].text, '/status');
    assert.equal(received[0].replyContext.msgId, 'msg_101');

    // 直接校验 normalizeQqDispatchEvent 忽略非消息事件
    assert.equal(normalizeQqDispatchEvent({ t: 'UNKNOWN', d: {} }), null);
  });

  it('微信 iLink Bot：getupdates + context_token 原样回传 + -14 过期立即熔断清游标', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-wx-'));
    dirs.push(dir);
    /** @type {any[]} */
    const received = [];
    /** @type {any[]} */
    const sent = [];
    let reauthReason = '';
    let pollCount = 0;

    /** @type {typeof fetch} */
    const mockFetch = async (url, init) => {
      const u = String(url);
      const headers = /** @type {Record<string, string>} */ (init?.headers || {});
      assert.equal(headers.AuthorizationType, 'ilink_bot_token');
      assert.ok(headers['X-WECHAT-UIN']);

      if (u.endsWith('/ilink/bot/getupdates')) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(
            JSON.stringify({
              ret: 0,
              get_updates_buf: 'cursor_v1',
              msgs: [
                {
                  from_user_id: 'wx_owner_1',
                  context_token: 'ctx_tok_7788',
                  text: '帮我总结今日进度',
                },
              ],
            }),
            { status: 200 },
          );
        }
        // 第二次返回 -14 会话过期
        return new Response(JSON.stringify({ ret: -14, errmsg: 'session expired' }), { status: 200 });
      }
      if (u.endsWith('/ilink/bot/sendmessage')) {
        sent.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const wx = createWechatIlinkAdapter({
      acknowledgeRisk: true,
      stateDir: dir,
      botToken: 'tok_live_123',
      fetchFn: mockFetch,
      onEnvelope: async (env) => {
        received.push(env);
        await wx.sendReply(env.replyContext, '已收到');
      },
      onReauthRequired: (reason) => {
        reauthReason = reason;
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const p1 = await wx.pollOnce();
    assert.equal(p1.ok, true);
    assert.equal(received.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].msg.context_token, 'ctx_tok_7788', '回复必须原样回传 context_token');
    assert.equal(sent[0].msg.item_list[0].text_item.text, '已收到');
    assert.equal(wx.getStatus().hasCursor, true);

    const p2 = await wx.pollOnce();
    assert.equal(p2.ok, false);
    assert.equal(p2.expired, true);
    assert.equal(wx.getStatus().status, 'reauth_required');
    assert.equal(wx.getStatus().hasToken, false);
    assert.equal(wx.getStatus().hasCursor, false);
    assert.match(reauthReason, /-14/);
  });

  it('端到端网关编排：/role 切换 + /facts off 隔离派发 + 高危确认 #A3F + 控制面查询', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-e2e-'));
    dirs.push(dir);
    /** @type {Array<{ url: string, body?: any }>} */
    const httpCalls = [];

    /** @type {typeof fetch} */
    const mockFetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      httpCalls.push({ url: u, body });

      if (u.endsWith('/api/v1/organ/personas')) {
        return new Response(
          JSON.stringify({
            ok: true,
            items: [
              { id: 'default', name: '默认角色', shareFacts: true },
              { id: 'coder', name: '代码搭子', shareFacts: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/api/v1/dispatch')) {
        if (String(body?.instruction).includes('删除')) {
          return new Response(
            JSON.stringify({
              ok: true,
              taskId: 'tsk_del_1',
              pendingConfirm: { confirmCode: 'A3F', confirmPrompt: '即将删除 X:\\ExampleWorkspace\\tmp\\a.txt' },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            content: '已完成检查，路径 X:\\ExampleWorkspace\\secret.txt 已脱敏验证',
            artifacts: ['X:\\ExampleWorkspace\\summary.md'],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/api/v1/tasks/tsk_del_1/confirm')) {
        return new Response(JSON.stringify({ ok: true, decision: body.decision }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const gw = createImGateway({
      stateDir: dir,
      routerUrl: 'http://127.0.0.1:3742',
      organUrl: 'http://127.0.0.1:3737',
      owners: { qq: ['owner_qq'] },
      allow: { qq: { users: [], groups: [] }, wechat: { users: [] } },
      fetchFn: mockFetch,
    });

    /** @type {string[]} */
    const replies = [];
    const sendReply = async (_ctx, text) => {
      replies.push(text);
    };

    // 1. 未授权发送者直接拦截
    const denied = await gw.handleEnvelope(
      createIngressEnvelope({ platform: 'qq', adapter: 'qq-official', officialLevel: 'official', channelType: 'dm', channelId: 'stranger', senderId: 'stranger', text: 'hello' }),
      sendReply,
    );
    assert.equal(denied.handled, false);
    assert.equal(replies.length, 0);

    // 2. Owner 切换角色 /role coder（epoch 1 -> 2）
    await gw.handleEnvelope(
      createIngressEnvelope({ platform: 'qq', adapter: 'qq-official', officialLevel: 'official', channelType: 'dm', channelId: 'owner_qq', senderId: 'owner_qq', text: '/role coder' }),
      sendReply,
    );
    assert.match(replies[0], /代码搭子/);
    assert.match(replies[0], /epoch=2/);

    // 3. Owner 关闭共享事实 /facts off（epoch 2 -> 3）
    await gw.handleEnvelope(
      createIngressEnvelope({ platform: 'qq', adapter: 'qq-official', officialLevel: 'official', channelType: 'dm', channelId: 'owner_qq', senderId: 'owner_qq', text: '/facts off' }),
      sendReply,
    );
    assert.match(replies[1], /关闭/);
    assert.match(replies[1], /epoch=3/);

    // 4. 派发常规任务：透传 personaId=coder, shareFacts=false, sessionId 含 e3，且回复路径被脱敏
    await gw.handleEnvelope(
      createIngressEnvelope({ platform: 'qq', adapter: 'qq-official', officialLevel: 'official', channelType: 'dm', channelId: 'owner_qq', senderId: 'owner_qq', text: '检查构建状态' }),
      sendReply,
    );
    const dispatchCall = httpCalls.find((c) => c.url.endsWith('/api/v1/dispatch'));
    assert.equal(dispatchCall?.body.personaId, 'coder');
    assert.equal(dispatchCall?.body.shareFacts, false);
    assert.equal(dispatchCall?.body.sessionId, 'im:qq:owner_qq:coder:e3');
    assert.equal(replies[2].includes('ExampleWorkspace'), false, 'shareFacts=false 出站回复绝不能泄漏绝对路径');
    assert.ok(replies[2].includes('summary.md'));

    // 5. 高危任务触发确认 + 回复「确认 #A3F」放行
    await gw.handleEnvelope(
      createIngressEnvelope({ platform: 'qq', adapter: 'qq-official', officialLevel: 'official', channelType: 'dm', channelId: 'owner_qq', senderId: 'owner_qq', text: '删除临时目录' }),
      sendReply,
    );
    assert.match(replies[3], /确认 #A3F/);
    assert.equal(replies[3].includes('ExampleWorkspace'), false);

    await gw.handleEnvelope(
      createIngressEnvelope({ platform: 'qq', adapter: 'qq-official', officialLevel: 'official', channelType: 'dm', channelId: 'owner_qq', senderId: 'owner_qq', text: '确认 #a3f' }),
      sendReply,
    );
    assert.match(replies[4], /已确认放行/);

    // 6. 控制面 HTTP /api/v1/im/status 可查询绑定与审计日志
    const ctrl = gw.createControlServer({ port: 0, host: '127.0.0.1' });
    const addr = await ctrl.start();
    try {
      const res = await fetch(`${addr.url}/api/v1/im/status`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.bindings['qq:owner_qq'].activeRoleId, 'coder');
      assert.equal(data.bindings['qq:owner_qq'].shareFacts, false);
      assert.ok(Array.isArray(data.audit) && data.audit.length >= 3);
    } finally {
      await ctrl.stop();
    }
  });

  it('独立运行模式（openai-compat）：零依赖 strategy-router，直连 memory-core + OpenAI 兼容端并支持可视化配置热更新', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-standalone-'));
    dirs.push(dir);
    const cfgPath = path.join(dir, 'config.json');
    /** @type {Array<{ url: string, body?: any, headers?: any }>} */
    const calls = [];

    /** @type {typeof fetch} */
    const mockFetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, body, headers: init?.headers });
      if (u.endsWith('/api/v1/organ/recall')) {
        return new Response(JSON.stringify({ ok: true, items: [{ kind: 'work', text: '测试记忆锚点' }] }), { status: 200 });
      }
      if (u.endsWith('/chat/completions')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '独立模式回复正常' } }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const gw = createImGateway({
      stateDir: dir,
      configPath: cfgPath,
      backendMode: 'openai-compat',
      openaiBaseUrl: 'http://127.0.0.1:3740/v1',
      model: 'chat-fast',
      organUrl: 'http://127.0.0.1:3737',
      owners: { qq: ['u_standalone'] },
      fetchFn: mockFetch,
    });

    /** @type {string[]} */
    const replies = [];
    await gw.handleEnvelope(
      createIngressEnvelope({
        platform: 'qq',
        adapter: 'qq-official',
        officialLevel: 'official',
        channelType: 'group',
        channelId: 'grp_s1',
        senderId: 'u_standalone',
        text: '你好',
      }),
      async (_ctx, text) => { replies.push(text); },
    );
    assert.equal(replies[0], '独立模式回复正常');
    const recallCall = calls.find((c) => c.url.endsWith('/api/v1/organ/recall'));
    assert.equal(recallCall?.body.shareFactsOverride, false, '群聊独立模式必须强制传 shareFactsOverride=false');
    const chatCall = calls.find((c) => c.url.endsWith('/chat/completions'));
    assert.equal(chatCall?.body.model, 'chat-fast');
    assert.equal(calls.some((c) => c.url.includes('/api/v1/dispatch')), false, '独立模式绝不调用 strategy-router');

    const ctrl = gw.createControlServer({ port: 0, host: '127.0.0.1' });
    const addr = await ctrl.start();
    try {
      const html = await fetch(`${addr.url}/`).then((r) => r.text());
      assert.ok(html.includes('Bot 通道中心'));

      const saveRes = await fetch(`${addr.url}/api/v1/im/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          backend: { mode: 'openai-compat', model: 'chat-pro' },
          owners: { qq: ['u_standalone', 'u_new'], wechat: ['wx_1'] },
        }),
      }).then((r) => r.json());
      assert.equal(saveRes.ok, true);

      const readRes = await fetch(`${addr.url}/api/v1/im/config`).then((r) => r.json());
      assert.equal(readRes.config.backend.model, 'chat-pro');
      assert.ok(readRes.config.owners.qq.includes('u_new'));
    } finally {
      await ctrl.stop();
    }
  });

  it('DSH 会话引擎：Owner/非Owner 权限分级、双 Cookie 铸造与非 Owner 缺失安全预设绝不回退', async () => {
    const ownerPol = resolveDshAccessPolicy({ isOwner: true, channelType: 'dm' });
    assert.equal(ownerPol.mode, 'owner');
    assert.equal(ownerPol.agentPreset, 'standard');
    assert.equal(ownerPol.forwardApprovals, true);

    const groupPol = resolveDshAccessPolicy({ isOwner: true, channelType: 'group' });
    assert.equal(groupPol.mode, 'non-owner');
    assert.equal(groupPol.agentPreset, 'qq-chat');
    assert.equal(groupPol.strictPresetRequired, true);
    assert.equal(groupPol.forwardApprovals, false);

    const cookie = mintDshCookies('http://127.0.0.1:14723', Buffer.alloc(32, 7));
    assert.equal(cookie.split('; ').length, 2, '应同时铸造含端口与去端口两份 Cookie');

    // 非 Owner 建会话时，若 DSH 缺少 qq-chat 安全预设，必须 fail-closed 拦截，绝不回退到 standard
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-dsh-guard-'));
    dirs.push(dir);
    /** @type {typeof fetch} */
    const mockFetch = async (url) => {
      if (String(url).endsWith('/api/agentPresets/list')) {
        return new Response(JSON.stringify({ result: { ok: true, value: { presets: [{ id: 'standard' }] } } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const dsh = createDshEngine({
      stateDir: dir,
      baseUrl: 'http://127.0.0.1:14723',
      nonOwnerPreset: 'qq-chat',
      fetchFn: mockFetch,
    });
    await assert.rejects(
      () => dsh.sendTurn({
        imSessionId: 'im:qq:grp1:default:e1',
        platform: 'qq',
        channelId: 'grp1',
        senderId: 'guest_1',
        roleId: 'default',
        isOwner: false,
        channelType: 'group',
        text: '帮我执行 rm -rf',
      }),
      /安全守卫拦截/,
    );
  });

  it('Tobs 风格快速配对认主：开启配对码 → 陌生账号发送「配对 <code>」自动成为 Owner 并绑定角色', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-pair-'));
    dirs.push(dir);
    const cfgPath = path.join(dir, 'config.json');
    const gw = createImGateway({
      stateDir: dir,
      configPath: cfgPath,
      organUrl: 'http://127.0.0.1:3737',
      owners: { qq: [], wechat: [] },
      allow: { qq: { users: [], groups: [] }, wechat: { users: [] } },
    });

    const ctrl = gw.createControlServer({ port: 0, host: '127.0.0.1' });
    const addr = await ctrl.start();
    try {
      const pStart = await fetch(`${addr.url}/api/v1/im/pair/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roleId: 'coder' }),
      }).then((r) => r.json());
      assert.equal(pStart.ok, true);
      assert.match(String(pStart.code), /^\d{4}$/);

      /** @type {string[]} */
      const replies = [];
      const pairOut = await gw.handleEnvelope(
        createIngressEnvelope({
          platform: 'wechat',
          adapter: 'wechat-ilink',
          officialLevel: 'semi-official',
          channelType: 'dm',
          channelId: 'wx_new_owner',
          senderId: 'wx_new_owner',
          text: `配对 ${pStart.code}`,
        }),
        async (_ctx, text) => { replies.push(text); },
      );
      assert.equal(pairOut.paired, true);
      assert.match(replies[0], /快速配对成功/);
      assert.equal(gw.sessions.isOwner('wechat', 'wx_new_owner'), true);
      assert.equal(gw.sessions.getBinding({ platform: 'wechat', channelType: 'dm', channelId: 'wx_new_owner', isOwner: true }).activeRoleId, 'coder');
    } finally {
      await ctrl.stop();
    }
  });

  it('零依赖 QR Code SVG 编码器：正确生成标准定位符与微信登录链接 SVG', () => {
    const sampleUrl = 'https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=946b97141a4a65fee835b9d0d53b6cd1&bot_type=3';
    const { size, version, modules } = encodeQrMatrix(sampleUrl);
    assert.ok(version >= 4 && version <= 6);
    assert.equal(size, version * 4 + 17);
    // 左上角 7x7 定位符中心与外框必须为暗模块
    assert.equal(modules[0][0], true);
    assert.equal(modules[3][3], true);
    assert.equal(modules[1][1], false);
    const svg = renderQrSvg(sampleUrl);
    assert.ok(svg.startsWith('<svg ') && svg.includes('<path d="M'));
  });

  it('DSH 回复正文提取严格过滤 thinking/reasoning 思考块，绝不泄漏到 IM 端', () => {
    const out = extractDshAssistantText({
      data: {
        content: [
          { type: 'thinking', text: 'The user asks "你在干嘛呢" — casual chat.' },
          { type: 'reasoning', text: 'No tool needed.' },
          { type: 'text', text: '刚游了一圈回来 正趴在桌边等你消息呢' },
        ],
      },
    });
    assert.equal(out, '刚游了一圈回来 正趴在桌边等你消息呢');
  });

  it('多模型自主讨论室：异构模型轮询、shareFacts 隔离、[CONSENSUS] 提前收敛、@插话与共识安全写回', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-room-'));
    dirs.push(dir);
    /** @type {Array<{ url: string, body: any }>} */
    const calls = [];
    let turnIdx = 0;

    /** @type {typeof fetch} */
    const mockFetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url: u, body });
      if (u.endsWith('/api/v1/organ/recall')) {
        return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
      }
      if (u.endsWith('/api/v1/organ/remember')) {
        return new Response(JSON.stringify({ ok: true, id: 'mem_1' }), { status: 200 });
      }
      if (u.endsWith('/chat/completions')) {
        turnIdx += 1;
        if (turnIdx === 1) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: '<thinking>先分析架构</thinking>建议采用薄网关+独立讨论室。' } }],
            usage: { prompt_tokens: 100, completion_tokens: 30 },
          }), { status: 200 });
        }
        if (turnIdx === 2) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: '同意，但必须限制最大轮次并避免污染记忆。[CONSENSUS]' } }],
            usage: { prompt_tokens: 120, completion_tokens: 35 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: '1) 采用薄网关+本地讨论室；2) 严格限轮次与隔离回流。' } }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const engine = createRoomEngine({
      stateDir: dir,
      openaiBaseUrl: 'http://127.0.0.1:3740/v1',
      organUrl: 'http://127.0.0.1:3737',
      fetchFn: mockFetch,
    });

    const room = engine.createRoom({
      topic: '评审多模型讨论室设计',
      templateId: 'architecture-review',
      maxTurns: 6,
    });
    assert.equal(room.seats.length, 3);

    // 运行两轮并在第 2 轮命中 [CONSENSUS] 提前收口
    const { consensus } = await engine.runHeadlessForIm({ topic: '评审多模型讨论室设计', maxTurns: 6 });
    assert.match(consensus, /薄网关/);

    // 校验第 2 位审查员（shareFacts=false）召回时强制传 shareFactsOverride=false
    const recalls = calls.filter((c) => c.url.endsWith('/api/v1/organ/recall'));
    assert.equal(recalls.length, 2);
    assert.equal(recalls[1].body.shareFactsOverride, false);

    // 校验人类 @审查员 插话定向点名
    const inter = engine.interject(room.id, { text: '@审查员 请补充安全边界' });
    assert.equal(inter.room.nextSeatId, 'critic');

    // 校验共识写回 memory-core（因含 shareFacts=false 席位，必须带 noPromote=true）
    const syn = await engine.synthesizeConsensus(room.id, { writeToMemory: true });
    assert.equal(syn.memoryWritten, true);
    const remCall = calls.find((c) => c.url.endsWith('/api/v1/organ/remember'));
    assert.equal(remCall?.body.noPromote, true);

    // 校验 Markdown 导出包含议题与席位
    const md = engine.exportMarkdown(room.id);
    assert.ok(md.includes('评审多模型讨论室设计') && md.includes('架构师'));

    // 校验自定义讨论模式的新增、覆盖、删除与内置恢复默认
    const customTpl = engine.saveTemplate({
      label: '🧪 红蓝安全对抗',
      desc: '红队找洞 × 蓝队修补',
      mode: 'free-debate',
      maxTurns: 4,
      seats: [
        { id: 'red', name: '红队', avatar: '🔴', color: '#ff5c6c', model: 'chat-pro', personaId: 'default', shareFacts: false, rolePrompt: '找漏洞' },
        { id: 'blue', name: '蓝队', avatar: '🔵', color: '#0099ff', model: 'chat-fast', personaId: 'default', shareFacts: true, rolePrompt: '给修复' },
      ],
    });
    assert.equal(customTpl.builtin, false);
    assert.ok(engine.getAllTemplates()[customTpl.id]);
    engine.deleteTemplate(customTpl.id);
    assert.equal(engine.getAllTemplates()[customTpl.id], undefined);
  });

  it('本机 Coding Agent 集成：/codex /buddy /qoder 指令解析、WorkBuddy JSON 提取与三大 Agent 会诊', async () => {
    assert.deepEqual(parseImCommand('/codex 检查测试'), { kind: 'agent', agentId: 'codex', prompt: '检查测试' });
    assert.deepEqual(parseImCommand('/buddy 帮我总结'), { kind: 'agent', agentId: 'workbuddy', prompt: '帮我总结' });
    assert.deepEqual(parseImCommand('/qoder 重构路由'), { kind: 'agent', agentId: 'qoder', prompt: '重构路由' });

    assert.equal(parseWorkbuddyOutput('{"result":"WorkBuddy 分析完成"}'), 'WorkBuddy 分析完成');
    assert.throws(() => parseWorkbuddyOutput('Authentication required. Please use /login'), /WorkBuddy CLI 尚未登录/);

    /** @type {Array<{ exe: string, args: string[] }>} */
    const spawned = [];
    const fakeAgents = createLocalAgentRunner({
      runner: async (exe, args) => {
        spawned.push({ exe, args });
        if (args.includes('--output-format')) {
          return { code: 0, stdout: JSON.stringify({ result: 'WorkBuddy 视角：建议保持零依赖。[CONSENSUS]' }), stderr: '' };
        }
        return { code: 0, stdout: 'Codex 视角：建议采用只读沙箱。', stderr: '' };
      },
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-agent-room-'));
    dirs.push(dir);
    const roomEng = createRoomEngine({
      stateDir: dir,
      localAgents: fakeAgents,
      fetchFn: async (url) => {
        if (String(url).endsWith('/chat/completions')) {
          return new Response(JSON.stringify({ choices: [{ message: { content: '共识：Codex 与 WorkBuddy 一致同意只读沙箱。' } }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
      },
    });
    const { room, consensus } = await roomEng.runHeadlessForIm({
      topic: '评审插件安全策略',
      templateId: 'agent-council',
      maxTurns: 4,
    });
    assert.equal(room.seats[0].model, 'agent:codex');
    assert.equal(room.seats[1].model, 'agent:workbuddy');
    assert.equal(room.seats[2].model, 'agent:qoder');
    assert.ok(spawned.length >= 2);
    assert.ok(spawned[0].args.includes('read-only'), '讨论室调用 Codex 必须锁定 read-only 沙箱');
    assert.match(consensus, /只读沙箱/);
  });

  it('客户端持久化多轮会话：/engine 切换 Codex / WorkBuddy / Qoder 并自动 --resume 续聊', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-client-sess-'));
    dirs.push(dir);
    /** @type {Array<{ args: string[] }>} */
    const calls = [];
    const runner = createLocalAgentRunner({
      stateDir: dir,
      runner: async (_exe, args) => {
        calls.push({ args });
        if (args[0] === 'exec' && args[1] === 'resume') {
          return { code: 0, stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 续聊回复' } }), stderr: '' };
        }
        if (args[0] === 'exec') {
          return {
            code: 0,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 'thr_codex_99' }),
              JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 首轮回复' } }),
            ].join('\n'),
            stderr: '',
          };
        }
        if (args.includes('--output-format')) {
          return { code: 0, stdout: JSON.stringify({ session_id: 'wb_sess_77', result: args.includes('--resume') ? 'WB 续聊回复' : 'WB 首轮回复' }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ session_id: 'qd_sess_55', result: args.includes('-r') ? 'Qoder 续聊回复' : 'Qoder 首轮回复' }), stderr: '' };
      },
    });

    const gw = createImGateway({
      stateDir: dir,
      organUrl: 'http://127.0.0.1:3737',
      localAgents: runner,
      owners: { qq: ['owner_1'] },
      fetchFn: async () => new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 }),
    });

    /** @type {string[]} */
    const replies = [];
    const send = async (_ctx, text) => { replies.push(text); };
    const mkEnv = (/** @type {string} */ text) => createIngressEnvelope({
      platform: 'qq', adapter: 'qq-official', officialLevel: 'official',
      channelType: 'dm', channelId: 'owner_1', senderId: 'owner_1', text,
    });

    // 1. 切到 Codex，连续两轮对话验证首轮建会话 + 次轮自动 resume
    await gw.handleEnvelope(mkEnv('/engine codex'), send);
    await gw.handleEnvelope(mkEnv('帮我看下代码'), send);
    await gw.handleEnvelope(mkEnv('继续优化刚才那个函数'), send);
    assert.equal(replies[1], 'Codex 首轮回复');
    assert.equal(replies[2], 'Codex 续聊回复');
    assert.ok(calls[0].args.includes('workspace-write'), 'Owner 私聊 Codex 应享有 workspace-write');
    assert.equal(calls[1].args[1], 'resume');
    assert.equal(calls[1].args[3], 'thr_codex_99');

    // 2. 切到 WorkBuddy，连续两轮验证 --permission-mode acceptEdits + --resume
    await gw.handleEnvelope(mkEnv('/engine workbuddy'), send);
    await gw.handleEnvelope(mkEnv('打开任务'), send);
    await gw.handleEnvelope(mkEnv('接着做'), send);
    assert.equal(replies[4], 'WB 首轮回复');
    assert.equal(replies[5], 'WB 续聊回复');
    assert.ok(calls[2].args.includes('acceptEdits'));
    assert.ok(calls[3].args.includes('--resume') && calls[3].args.includes('wb_sess_77'));

    // 3. 切到 Qoder，连续两轮验证 -r 续聊
    await gw.handleEnvelope(mkEnv('/engine qoder'), send);
    await gw.handleEnvelope(mkEnv('分析目录'), send);
    await gw.handleEnvelope(mkEnv('继续'), send);
    assert.equal(replies[7], 'Qoder 首轮回复');
    assert.equal(replies[8], 'Qoder 续聊回复');
    assert.ok(calls[5].args.includes('-r') && calls[5].args.includes('qd_sess_55'));
  });

  it('普通 QQ (OneBot v11)：非官方风险门禁、CQ 码/@自身解析、真实 QQ/群号归一化与 HTTP 回复', async () => {
    assert.throws(
      () => createQqOneBotAdapter({ acknowledgeRisk: false, onEnvelope: () => {} }),
      /acknowledgeRisk: true/,
    );

    const parsed = parseOneBotMessage('[CQ:at,qq=10001] 你好呀', '10001');
    assert.equal(parsed.mentionedSelf, true);
    assert.equal(parsed.text, '你好呀');

    // 群聊未 @ 自身时默认忽略
    assert.equal(
      normalizeOneBotEvent({ post_type: 'message', message_type: 'group', self_id: 10001, group_id: 88888, user_id: 514000655, message: '普通水群' }, { groupRequireAt: true }),
      null,
    );

    // 群聊 @ 自身时正常归一化，保留真实 QQ 群号与发送者 QQ 号
    const grpEnv = normalizeOneBotEvent(
      { post_type: 'message', message_type: 'group', self_id: 10001, group_id: 88888, user_id: 514000655, message: '[CQ:at,qq=10001] /status' },
      { groupRequireAt: true, isOwner: (id) => id === '514000655' },
    );
    assert.equal(grpEnv?.channelId, '88888');
    assert.equal(grpEnv?.senderId, '514000655');
    assert.equal(grpEnv?.officialLevel, 'unofficial');
    assert.equal(grpEnv?.text, '/status');

    /** @type {any[]} */
    const sent = [];
    const ob = createQqOneBotAdapter({
      acknowledgeRisk: true,
      httpUrl: 'http://127.0.0.1:3000',
      accessToken: 'tok_ob',
      onEnvelope: () => {},
      fetchFn: async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      },
    });
    await ob.sendReply({ groupOpenId: '88888' }, '收到群消息');
    assert.equal(sent[0].url, 'http://127.0.0.1:3000/send_group_msg');
    assert.equal(sent[0].body.group_id, 88888);
  });

  it('微信 iLink Bot 多实例并发：各自独立 adapterId、botName 与 session 文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-multi-wx-'));
    dirs.push(dir);
    const wx1 = createWechatIlinkAdapter({
      acknowledgeRisk: true,
      botId: 'default',
      botName: '工作微信',
      stateDir: dir,
      onEnvelope: () => {},
    });
    const wx2 = createWechatIlinkAdapter({
      acknowledgeRisk: true,
      botId: 'life',
      botName: '生活微信',
      stateDir: dir,
      onEnvelope: () => {},
    });
    assert.equal(wx1.id, 'wechat-ilink');
    assert.equal(wx2.id, 'wechat-ilink:life');
    assert.equal(wx1.getStatus().botName, '工作微信');
    assert.equal(wx2.getStatus().botName, '生活微信');
    assert.equal(wx2.getStatus().botId, 'life');
  });

  it('按 Bot 账号独立设置管理员、白名单、默认角色与客户端引擎（inheritGlobal=false 完全隔离）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-acc-pol-'));
    dirs.push(dir);
    const sc = createSessionController({
      stateDir: dir,
      owners: { qq: ['qq_global_owner'], wechat: ['wx_global_owner'] },
      accountPolicies: {
        'wechat-ilink:work': {
          owners: ['wx_work_boss'],
          allowUsers: ['wx_colleague'],
          defaultRoleId: 'architect',
          defaultClientEngine: 'codex',
          inheritGlobal: false,
        },
      },
    });
    assert.equal(sc.isOwner('wechat', 'wx_work_boss', 'wechat-ilink:work'), true);
    assert.equal(sc.isOwner('wechat', 'wx_global_owner', 'wechat-ilink:work'), false);
    assert.equal(sc.isAllowed({ platform: 'wechat', channelType: 'dm', channelId: 'wx_colleague', senderId: 'wx_colleague', adapterId: 'wechat-ilink:work' }), true);
    assert.equal(sc.isAllowed({ platform: 'wechat', channelType: 'dm', channelId: 'wx_global_owner', senderId: 'wx_global_owner', adapterId: 'wechat-ilink:work' }), false);
    const binding = sc.getBinding({ platform: 'wechat', channelType: 'dm', channelId: 'wx_work_boss', isOwner: true, adapterId: 'wechat-ilink:work' });
    assert.equal(binding.activeRoleId, 'architect');
    assert.equal(binding.clientEngine, 'codex');
  });
});
