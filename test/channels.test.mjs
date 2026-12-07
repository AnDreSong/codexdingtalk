import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { publicEncrypt, createPublicKey, constants } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { normalize } from '../src/platforms.mjs';

test('accepts only private user text messages', () => {
  const dingtalk = { conversationType: '1', msgtype: 'text', senderStaffId: 'owner' };
  assert.equal(normalize('dingtalk', dingtalk).user, 'owner');
  assert.equal(normalize('dingtalk', { ...dingtalk, conversationType: '2' }), undefined);
  const feishu = {
    sender: { sender_type: 'user', tenant_key: 'tenant', sender_id: { open_id: 'owner' } },
    message: { chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
  };
  assert.equal(normalize('feishu', feishu).user, 'owner');
  assert.equal(normalize('feishu', { ...feishu, sender: { sender_type: 'app' } }), undefined);
});

async function until(callback) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await callback();
    if (result) return result;
    await delay(30);
  }
  assert.fail('Timed out waiting for service');
}

test('bundled panel controls private pairing and durable thread reuse', { timeout: 25000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'ct-'));
  const env = { ...process.env, CODEX_CHANNELS_STATE: folder };
  const start = async () => {
    const service = spawn(process.execPath, ['--import', './test/fixtures/platforms.mjs', 'src/service.mjs'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => service.kill());
    let output = '';
    service.stdout.on('data', (chunk) => { output += chunk; });
    service.stderr.on('data', (chunk) => { output += chunk; });
    await until(() => {
      if (service.exitCode !== null) assert.fail(output);
      return output.includes('service is ready') && output.includes('test-port=');
    });
    const url = 'http://127.0.0.1:' + /test-port=(\d+)/.exec(output)[1];
    return { service, url };
  };
  let { service, url } = await start();
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['plugins/channels/dist/mcp.mjs'], env,
  });
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  t.after(async () => { await mcp.close(); await rm(folder, { recursive: true, force: true }); });
  await mcp.connect(transport);
  const tools = await mcp.listTools();
  assert.deepEqual(tools.tools.find((item) => item.name === 'manage_channels')._meta.ui.visibility, ['app']);
  const page = await mcp.readResource({ uri: 'ui://codex-channels/settings.html' });
  assert.match(page.contents[0].text, /验证并保存/);
  async function command(action, extra = {}) {
    const result = await mcp.callTool({ name: 'manage_channels', arguments: { action, platform: 'dingtalk', ...extra } });
    assert.equal(result._meta.state.error, undefined);
    return result._meta.state;
  }
  async function message(id, content, overrides = {}) {
    const response = await fetch(url + '/dingtalk', {
      method: 'POST', body: JSON.stringify({
        msgId: id, conversationType: '1', msgtype: 'text', text: { content },
        senderStaffId: 'owner', senderCorpId: 'tenant', conversationId: 'private-chat', ...overrides,
      }),
    });
    assert.equal(response.status, 200);
  }
  const state = await command('status');
  const encryptedSecret = publicEncrypt({
    key: createPublicKey({ key: state.publicKey, format: 'jwk' }),
    padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256',
  }, Buffer.from('test-secret')).toString('base64');
  await command('save', { appId: 'test', workspace: process.cwd(), encryptedSecret });
  const pair = (await command('pair')).channels[0].pairing;
  await message('bind', '/bind ' + pair.code);
  assert.equal((await command('status')).channels[0].pairing.candidate.user, 'owner');
  await command('confirm', { code: pair.code });
  await message('foreign', 'foreign', { senderStaffId: 'other' });
  await message('group', 'group', { conversationType: '2' });
  await message('first', 'first');
  await message('first', 'first');
  const observed = await until(async () => {
    const result = await (await fetch(url)).json();
    return result.replies.includes('Answer: first') && result;
  });
  assert.deepEqual(observed.runs, [{ id: 'thread-mock', text: 'first' }]);
  await new Promise((resolve) => { service.once('exit', resolve); service.kill(); });
  ({ service, url } = await start());
  await message('second', 'second');
  const resumed = await until(async () => {
    const result = await (await fetch(url)).json();
    return result.replies.includes('Answer: second') && result;
  });
  assert.deepEqual(resumed.runs, [{ id: 'thread-mock', text: 'second' }]);
  assert.equal((await command('disable')).channels[0].enabled, false);
});
