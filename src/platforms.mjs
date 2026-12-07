import * as lark from '@larksuiteoapi/node-sdk';
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';

async function post(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Platform HTTP ' + response.status);
  const result = await response.json();
  if (result.code && result.code !== '0') throw new Error('Platform API rejected the request');
  return result;
}

export function normalize(platform, data) {
  if (platform === 'dingtalk') {
    if (data.conversationType !== '1' || data.msgtype !== 'text') return;
    return {
      tenant: data.senderCorpId, user: data.senderStaffId, chat: data.conversationId,
      id: data.msgId, text: data.text?.content,
    };
  }
  const { sender, message } = data;
  if (sender?.sender_type !== 'user' || message?.chat_type !== 'p2p' || message.message_type !== 'text') return;
  return {
    tenant: sender.tenant_key, user: sender.sender_id?.open_id, chat: message.chat_id,
    id: message.message_id, text: JSON.parse(message.content).text,
  };
}

export function createPlatform(platform, settings, receive) {
  const { appId, secret } = settings;
  const onMessage = (data) => {
    const message = normalize(platform, data);
    if (message && Object.values(message).every((value) => typeof value === 'string' && value)) {
      receive(message);
    }
  };

  if (platform === 'dingtalk') {
    const client = new DWClient({ clientId: appId, clientSecret: secret, debug: false });
    client.registerCallbackListener(TOPIC_ROBOT, (event) => {
      try {
        onMessage(JSON.parse(event.data));
        client.socketCallBackResponse(event.headers.messageId, { success: true });
      } catch {
        client.socketCallBackResponse(event.headers.messageId, { success: false });
      }
    });
    const token = async () => {
      const result = await post('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
        appKey: appId, appSecret: secret,
      });
      if (!result.accessToken) throw new Error('Missing DingTalk access token');
      return result.accessToken;
    };
    return {
      start: () => client.connect(),
      stop: () => client.disconnect(),
      connected: () => client.connected,
      test: token,
      async reply(message, text) {
        await post('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', {
          robotCode: settings.robotCode || appId, userIds: [message.user],
          msgKey: 'sampleText', msgParam: JSON.stringify({ content: text }),
        }, { 'x-acs-dingtalk-access-token': await token() });
      },
    };
  }

  const options = { appId, appSecret: secret, loggerLevel: lark.LoggerLevel.fatal };
  const client = new lark.Client(options);
  const ws = new lark.WSClient(options);
  const dispatcher = new lark.EventDispatcher({}).register({
    'im.message.receive_v1': onMessage,
  });
  return {
    start: () => ws.start({ eventDispatcher: dispatcher }),
    stop: () => ws.close({ force: true }),
    connected: () => ws.getConnectionStatus().state === 'connected',
    test: () => post('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', optionsBody()),
    async reply(message, text, uuid) {
      const result = await client.im.message.reply({
        path: { message_id: message.id },
        data: { msg_type: 'text', content: JSON.stringify({ text }), uuid },
      });
      if (result.code !== 0) throw new Error('Feishu reply rejected');
    },
  };

  function optionsBody() {
    return { app_id: appId, app_secret: secret };
  }
}
