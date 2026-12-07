import { request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { socketPath } from './config.mjs';

const server = new McpServer({ name: 'codex-channels', version: '1.0.0' });
const view = 'ui://codex-channels/settings.html';

function control(args) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/control', method: 'POST' }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(JSON.parse(Buffer.concat(chunks).toString()));
      } catch {
        reject(new Error('无法读取 Channels 服务响应'));
      }
    });
    req.once('error', () => reject(new Error('Channels 后台未连接，请先启动服务')));
    req.setTimeout(40000, () => req.destroy());
    req.end(JSON.stringify(args));
  });
}

registerAppTool(server, 'open_channels', {
  title: 'Channels · 钉钉与飞书',
  description: 'Open the Channels settings panel for DingTalk and Feishu.',
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: view } },
}, async () => ({ content: [{ type: 'text', text: '已打开 Channels 配置界面。' }] }));

registerAppTool(server, 'manage_channels', {
  description: 'Handle explicit operations from the Channels settings panel.',
  inputSchema: z.object({
    action: z.enum(['status', 'save', 'test', 'pair', 'confirm', 'enable', 'disable']),
    platform: z.enum(['dingtalk', 'feishu']).optional(),
    appId: z.string().optional(), robotCode: z.string().optional(),
    encryptedSecret: z.string().optional(), workspace: z.string().optional(), code: z.string().optional(),
  }),
  _meta: { ui: { resourceUri: view, visibility: ['app'] } },
}, async (args) => {
  try {
    return { content: [], _meta: { state: await control(args) } };
  } catch (error) {
    return { content: [], _meta: { state: { error: error.message } } };
  }
});

registerAppResource(server, 'Channels settings', view, { _meta: { ui: { csp: {} } } }, async () => ({
  contents: [{
    uri: view, mimeType: RESOURCE_MIME_TYPE,
    text: await readFile(new URL('./channels.html', import.meta.url), 'utf8'),
  }],
}));
await server.connect(new StdioServerTransport());
