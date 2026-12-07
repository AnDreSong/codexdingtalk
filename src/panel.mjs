import { App } from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Codex Channels', version: '1.0.0' });
const channels = document.querySelector('#channels');
const template = document.querySelector('#channel');
const notice = document.querySelector('#notice');
const refresh = document.querySelector('#refresh');
let publicKey;
let busy = false;
const cards = new Map();

for (const [platform, name, idLabel] of [['dingtalk', '钉钉', 'Client ID / App Key'], ['feishu', '飞书', 'App ID']]) {
  const card = template.content.firstElementChild.cloneNode(true);
  channels.append(card);
  cards.set(platform, card);
  card.querySelector('h2').textContent = name;
  card.querySelector('.identity span').textContent = idLabel;
  card.querySelector('.robot').hidden = platform !== 'dingtalk';
  const form = card.querySelector('form');
  form.addEventListener('input', () => { card.dataset.dirty = 'true'; });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void perform(async () => {
      const { appId, secret, robotCode, workspace } = Object.fromEntries(new FormData(form));
      const encryptedSecret = secret ? await encryptSecret(secret) : undefined;
      form.elements.secret.value = '';
      await send({ action: 'save', platform, appId, robotCode, workspace, encryptedSecret });
      delete card.dataset.dirty;
    });
  });
  for (const button of card.querySelectorAll('[data-action]')) {
    button.onclick = () => void perform(async () => {
      await send({ action: button.dataset.action, platform, code: card.dataset.code });
    });
  }
}

async function encryptSecret(secret) {
  const key = await crypto.subtle.importKey(
    'jwk', publicKey, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'],
  );
  const bytes = new TextEncoder().encode(secret);
  if (bytes.length > 318) throw new Error('App Secret 太长');
  const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, bytes);
  return btoa(String.fromCharCode(...new Uint8Array(encrypted)));
}

async function perform(callback) {
  if (busy) return;
  busy = true;
  channels.inert = true;
  refresh.disabled = true;
  notice.textContent = '正在处理…';
  try {
    await callback();
  } catch (error) {
    notice.textContent = error.message;
  } finally {
    busy = false;
    channels.inert = false;
    refresh.disabled = false;
  }
}

async function send(args) {
  const result = await app.callServerTool({ name: 'manage_channels', arguments: args });
  const state = result._meta?.state;
  if (!state || state.error) throw new Error(state?.error || '桌面端未返回配置数据');
  publicKey = state.publicKey;
  for (const channel of state.channels) render(channel);
  notice.textContent = state.notice || '配置服务在线';
}

function render(settings) {
  const card = cards.get(settings.platform);
  const form = card.querySelector('form');
  const claim = settings.pairing;
  card.dataset.code = claim?.code || '';
  if (!card.dataset.dirty) {
    for (const name of ['appId', 'robotCode', 'workspace']) form.elements[name].value = settings[name] || '';
  }
  form.elements.secret.placeholder = settings.appId ? '留空使用已保存的凭证' : '输入 App Secret';
  card.querySelector('.connection').textContent = (settings.enabled ? '已启用 · ' : '') + settings.connection;
  const owner = claim?.candidate || settings.owner;
  card.querySelector('.owner').textContent = owner
    ? (claim?.candidate ? '待确认身份 ' : '已绑定 ') + owner.tenant + ' / ' + owner.user : '尚未绑定账号';
  card.querySelector('.claim').hidden = !claim || Boolean(claim.candidate);
  card.querySelector('code').textContent = claim ? '/bind ' + claim.code : '';
  card.querySelector('[data-action=confirm]').hidden = !claim?.candidate;
  card.querySelector('[data-action=pair]').disabled = !settings.appId;
  card.querySelector('[data-action=test]').disabled = !settings.appId;
  card.querySelector('[data-action=enable]').disabled = !settings.owner || settings.enabled;
  card.querySelector('[data-action=disable]').disabled = !settings.enabled && !claim;
}

refresh.onclick = () => void perform(() => send({ action: 'status' }));
await app.connect();
refresh.click();
