#!/usr/bin/env node
// @ts-check

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createImGateway } from '../src/gateway.mjs';
import { createQqOfficialAdapter } from '../src/adapters/qq-official.mjs';
import { createWechatIlinkAdapter } from '../src/adapters/wechat-ilink.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  let configPath = path.join(ROOT_DIR, 'config.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) {
      configPath = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { configPath };
}

export async function main() {
  const { configPath } = parseCliArgs(process.argv.slice(2));
  if (!existsSync(configPath)) {
    console.error(`[im-gateway] 未找到配置文件：${configPath}（请复制 config.example.json 为 config.json 后填写）`);
    process.exitCode = 1;
    return;
  }

  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  const stateDir = path.join(ROOT_DIR, 'state');

  /**
   * 热启停/重载 QQ 官方与微信 iLink 适配器（可视化面板保存配置后立即生效，无需重启进程）。
   * @param {ReturnType<typeof createImGateway>} gateway
   * @param {Record<string, any>} nextCfg
   */
  async function reconcileChannels(gateway, nextCfg) {
    // 1. QQ 官方 API v2
    const prevQq = gateway.adapters.get('qq-official');
    if (prevQq) {
      prevQq.stop();
      gateway.adapters.delete('qq-official');
    }
    const qCfg = nextCfg.channels?.qqOfficial;
    if (qCfg?.enabled) {
      const appId = String(qCfg.appId || process.env[qCfg.appIdEnv || 'QQ_BOT_APP_ID'] || '').trim();
      const clientSecret = String(qCfg.clientSecret || process.env[qCfg.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET'] || '').trim();
      if (!appId || !clientSecret) {
        console.warn('[im-gateway] qqOfficial 已启用，但尚未填写 AppID / ClientSecret');
      } else {
        const qq = createQqOfficialAdapter({
          appId,
          clientSecret,
          sandbox: Boolean(qCfg.sandbox),
          mode: qCfg.mode === 'webhook' ? 'webhook' : 'ws',
          isOwner: (id) => gateway.sessions.isOwner('qq', id),
          onEnvelope: (env) => gateway.handleEnvelope(env, (ctx, text) => qq.sendReply(ctx, text)).then(() => undefined),
        });
        gateway.registerAdapter(qq);
        try {
          await qq.start();
        } catch (err) {
          console.warn('[im-gateway] qq-official 启动失败：', err instanceof Error ? err.message : String(err));
        }
      }
    }

    // 2. 微信 iLink Bot（半官方，必须 acknowledgeRisk === true）
    const prevWx = gateway.adapters.get('wechat-ilink');
    if (prevWx) {
      prevWx.stop();
      gateway.adapters.delete('wechat-ilink');
    }
    const wCfg = nextCfg.channels?.wechatIlink;
    if (wCfg?.enabled) {
      if (wCfg.acknowledgeRisk !== true) {
        console.warn('[im-gateway] wechat-ilink 属于半官方受限通道，未勾选 acknowledgeRisk 拒绝启用。');
      } else {
        const wx = createWechatIlinkAdapter({
          acknowledgeRisk: true,
          baseUrl: wCfg.baseUrl,
          pollTimeoutMs: wCfg.pollTimeoutMs,
          stateDir,
          isOwner: (id) => gateway.sessions.isOwner('wechat', id),
          onEnvelope: (env) => gateway.handleEnvelope(env, (ctx, text) => wx.sendReply(ctx, text)).then(() => undefined),
        });
        gateway.registerAdapter(wx);
        wx.start();
      }
    }
  }

  /** @type {ReturnType<typeof createImGateway>} */
  const gateway = createImGateway({
    stateDir,
    configPath,
    initialConfig: cfg,
    onReconcileChannels: (nextCfg) => reconcileChannels(gateway, nextCfg),
    backendMode: cfg.backend?.mode || 'dsh',
    dshBaseUrl: cfg.backend?.dshBaseUrl || 'http://127.0.0.1:14723',
    ownerPreset: cfg.backend?.ownerPreset || 'standard',
    nonOwnerPreset: cfg.backend?.nonOwnerPreset || 'qq-chat',
    workspaceCwd: cfg.backend?.workspaceCwd || '',
    openaiBaseUrl: cfg.backend?.openaiBaseUrl || 'http://127.0.0.1:3740/v1',
    model: cfg.backend?.model || 'chat-fast',
    routerUrl: cfg.backend?.routerUrl || cfg.routerUrl || 'http://127.0.0.1:3742',
    organUrl: cfg.organUrl || 'http://127.0.0.1:3737',
    routerAccessToken: process.env.ROUTER_ACCESS_TOKEN || '',
    owners: cfg.owners,
    allow: cfg.allow,
  });

  await reconcileChannels(gateway, cfg);

  const control = gateway.createControlServer({
    host: cfg.controlHost || '127.0.0.1',
    port: Number(cfg.controlPort ?? 3743),
  });
  const addr = await control.start();
  console.log(`[im-gateway] 可视化控制台已启动：${addr.url}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[im-gateway] 启动失败：', err);
    process.exitCode = 1;
  });
}
