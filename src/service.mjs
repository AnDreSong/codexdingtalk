import { constants, createHash, generateKeyPairSync, privateDecrypt, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Codex } from '@openai/codex-sdk';
import { createPlatform } from './platforms.mjs';
import { platforms, socketPath, stateDir } from './config.mjs';

process.umask(0o077);
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
chmodSync(stateDir, 0o700);
if (existsSync(socketPath)) {
  const active = await new Promise((done, reject) => {
    const connection = connect(socketPath);
    connection.once('connect', () => { connection.destroy(); done(true); });
    connection.once('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') done(false);
      else reject(error);
    });
  });
  if (active) throw new Error('Channels service is already running');
  if (existsSync(socketPath)) unlinkSync(socketPath);
}

const db = new DatabaseSync(join(stateDir, 'channels.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS channels (platform TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL, generation TEXT NOT NULL, data TEXT NOT NULL,
    status TEXT NOT NULL, answer TEXT
  );
  CREATE TABLE IF NOT EXISTS threads (key TEXT PRIMARY KEY, thread TEXT NOT NULL);
`);
const runtime = new Map();
const pairing = new Map();
const keys = generateKeyPairSync('rsa', { modulusLength: 3072 });
const publicKey = keys.publicKey.export({ format: 'jwk' });
const codexEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'CODEX_HOME',
    'OPENAI_API_KEY', 'CODEX_API_KEY'].includes(name)));
const codex = new Codex({ env: codexEnv });

function load(platform) {
  const row = db.prepare('SELECT data FROM channels WHERE platform = ?').get(platform);
  return row && JSON.parse(row.data);
}

function save(platform, settings) {
  db.prepare('INSERT OR REPLACE INTO channels VALUES (?, ?)').run(platform, JSON.stringify(settings));
}

function stop(platform) {
  const entry = runtime.get(platform);
  runtime.delete(platform);
  entry?.abort.abort();
  entry?.adapter.stop();
}

function start(platform, settings) {
  stop(platform);
  const adapter = createPlatform(platform, settings, (message) => {
    if (runtime.get(platform) === entry) receive(platform, message);
  });
  const entry = { adapter, state: '正在连接', abort: new AbortController() };
  runtime.set(platform, entry);
  Promise.resolve().then(() => {
    if (!entry.abort.signal.aborted) return adapter.start();
  }).then(() => {
    entry.state = '监听已启动，等待平台消息';
  }).catch(() => { entry.state = '启动异常，请检查凭证和长连接设置'; });
}

function receive(platform, message) {
  const settings = load(platform);
  const entry = runtime.get(platform);
  entry.state = '已收到平台私聊事件';
  const claim = pairing.get(platform);
  const text = message.text.trim();
  if (text.startsWith('/bind ')) {
    if (claim && !claim.candidate && claim.expires > Date.now() && text === '/bind ' + claim.code) {
      claim.candidate = { tenant: message.tenant, user: message.user, chat: message.chat };
      void entry.adapter.reply(message, '账号已识别，请回到 Codex 面板核对并确认。', randomUUID()).catch(() => {});
    }
    return;
  }
  const owner = settings.owner;
  if (!settings.enabled || !owner || owner.tenant !== message.tenant ||
      owner.user !== message.user || owner.chat !== message.chat || !text || text.length > 16000) return;
  const id = JSON.stringify([platform, settings.appId, message.tenant, message.id]);
  db.prepare("INSERT OR IGNORE INTO jobs VALUES (?, ?, ?, ?, 'queued', NULL)")
    .run(id, platform, settings.generation, JSON.stringify({ ...message, text }));
  void drain();
}

function setJob(id, status, answer = null) {
  db.prepare('UPDATE jobs SET status = ?, answer = ? WHERE id = ?').run(status, answer, id);
}

let draining = false;
let closing = false;
async function drain() {
  if (draining || closing) return;
  draining = true;
  try {
    let job;
    while (!closing && (job = db.prepare(
      "SELECT * FROM jobs WHERE status IN ('queued', 'ready', 'interrupted') ORDER BY rowid LIMIT 1"
    ).get())) {
      const settings = load(job.platform);
      const entry = runtime.get(job.platform);
      if (!settings?.enabled || settings.generation !== job.generation || !entry) {
        setJob(job.id, 'cancelled');
        continue;
      }
      const message = JSON.parse(job.data);
      let answer = job.answer;
      if (job.status === 'queued') {
        setJob(job.id, 'running');
        try {
          const key = JSON.stringify([job.platform, settings.generation, message.chat]);
          const saved = db.prepare('SELECT thread FROM threads WHERE key = ?').get(key);
          const options = {
            workingDirectory: settings.workspace, sandboxMode: 'read-only',
            approvalPolicy: 'never', networkAccessEnabled: false, webSearchMode: 'disabled',
          };
          if (realpathSync(settings.workspace) !== settings.workspace) throw new Error('Workspace path changed');
          const thread = saved ? codex.resumeThread(saved.thread, options) : codex.startThread(options);
          const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(15 * 60 * 1000)]);
          const { events } = await thread.runStreamed(message.text, { signal });
          const replies = [];
          for await (const event of events) {
            if (event.type === 'thread.started') {
              db.prepare('INSERT OR REPLACE INTO threads VALUES (?, ?)').run(key, event.thread_id);
            }
            if (event.type === 'turn.failed' || event.type === 'error') throw new Error('Codex failed');
            if (event.type === 'item.completed' && event.item.type === 'agent_message') replies.push(event.item.text);
          }
          answer = replies.at(-1) || 'Codex 已完成，未生成文本回复。';
        } catch {
          answer = 'Codex 执行失败或超时，请检查服务账号的 Codex 登录及仓库权限。';
        }
        setJob(job.id, 'ready', answer);
      }
      if (entry.abort.signal.aborted || !load(job.platform)?.enabled) {
        setJob(job.id, 'cancelled');
        continue;
      }
      try {
        const parts = Array.from(answer);
        for (let offset = 0; offset < parts.length; offset += 450) {
          if (entry.abort.signal.aborted) break;
          const uuid = createHash('sha256').update(job.id + ':' + offset).digest('hex').slice(0, 32);
          await entry.adapter.reply(message, parts.slice(offset, offset + 450).join(''), uuid);
        }
        setJob(job.id, entry.abort.signal.aborted ? 'cancelled' : 'done');
      } catch {
        entry.state = '回复失败，请检查机器人发送权限';
        setJob(job.id, 'delivery_failed');
      }
    }
  } finally {
    draining = false;
  }
}

function connectionLabel(entry) {
  if (!entry) return '未启用';
  if (entry.state.startsWith('回复失败') || entry.state.startsWith('启动异常')) return entry.state;
  return entry.adapter.connected() ? '长连接在线' : '正在连接或重连';
}

function status() {
  return { publicKey, channels: platforms.map((platform) => {
    const settings = load(platform);
    const claim = pairing.get(platform);
    return {
      platform, appId: settings?.appId, robotCode: settings?.robotCode,
      workspace: settings?.workspace, enabled: settings?.enabled || false, owner: settings?.owner,
      connection: connectionLabel(runtime.get(platform)),
      pairing: claim && claim.expires > Date.now() ? claim : undefined,
    };
  }) };
}

async function control(body) {
  const { action, platform } = body;
  if (action === 'status') return status();
  if (!platforms.includes(platform)) throw new Error('请选择有效渠道');
  let settings = load(platform);
  if (action === 'save') {
    if (typeof body.appId !== 'string' || !body.appId.trim() || typeof body.workspace !== 'string') {
      throw new Error('请填写 App ID 和工作目录');
    }
    const workspace = realpathSync(resolve(body.workspace));
    if (!body.workspace.startsWith('/') || !statSync(workspace).isDirectory()) throw new Error('工作目录无效');
    const appId = body.appId.trim();
    const secret = body.encryptedSecret
      ? privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        Buffer.from(body.encryptedSecret, 'base64')).toString('utf8') : settings?.secret;
    if (!secret || (!body.encryptedSecret && appId !== settings?.appId)) throw new Error('请填写 App Secret');
    const next = { appId, secret, workspace, robotCode: String(body.robotCode || '').trim(),
      enabled: false, generation: randomUUID() };
    await createPlatform(platform, next, () => {}).test();
    stop(platform);
    pairing.delete(platform);
    save(platform, next);
  } else {
    if (!settings) throw new Error('请先保存机器人配置');
    if (action === 'test') {
      await createPlatform(platform, settings, () => {}).test();
      return { ...status(), notice: '平台凭证验证通过，私聊收发请通过绑定步骤验证。' };
    }
    if (action === 'pair') {
      stop(platform);
      settings = { ...settings, enabled: false, owner: undefined, generation: randomUUID() };
      save(platform, settings);
      pairing.set(platform, { code: randomBytes(16).toString('hex'), expires: Date.now() + 300000 });
      start(platform, settings);
    } else if (action === 'confirm') {
      const claim = pairing.get(platform);
      if (!claim?.candidate || claim.expires <= Date.now() || body.code !== claim.code) {
        throw new Error('绑定已过期或身份尚未收到');
      }
      save(platform, { ...settings, owner: claim.candidate, enabled: true });
      pairing.delete(platform);
    } else if (action === 'enable') {
      if (settings.enabled && runtime.has(platform)) return status();
      if (!settings.owner) throw new Error('请先绑定本人');
      save(platform, { ...settings, enabled: true });
      start(platform, settings);
      void drain();
    } else if (action === 'disable') {
      stop(platform);
      pairing.delete(platform);
      save(platform, { ...settings, enabled: false, generation: randomUUID() });
    } else {
      throw new Error('不支持的操作');
    }
  }
  return status();
}

let controls = Promise.resolve();
const server = createServer(async (request, response) => {
  response.setHeader('content-type', 'application/json; charset=utf-8');
  if (request.method !== 'POST' || request.url !== '/control') {
    response.writeHead(404).end('{}');
    return;
  }
  try {
    let data = '';
    for await (const chunk of request) {
      data += chunk;
      if (data.length > 16000) throw new Error('请求过长');
    }
    const operation = controls.then(() => control(JSON.parse(data)));
    controls = operation.catch(() => {});
    response.end(JSON.stringify(await operation));
  } catch (error) {
    const message = error.code === 'ENOENT' ? '找不到指定的工作目录' :
      error.code?.startsWith('ERR_OSSL') ? '凭证加密会话已失效，请刷新后重试' : error.message;
    response.writeHead(400).end(JSON.stringify({ error: message }));
  }
});
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600);
  db.prepare("UPDATE jobs SET status = 'interrupted', answer = ? WHERE status = 'running'")
    .run('服务重启，上一轮执行结果未确认。请重新发送问题。');
  for (const platform of platforms) {
    const settings = load(platform);
    if (settings?.enabled) start(platform, settings);
  }
  void drain();
  console.log('Codex Channels service is ready');
});
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    closing = true;
    for (const platform of platforms) stop(platform);
    server.close(() => process.exit(0));
  });
}
