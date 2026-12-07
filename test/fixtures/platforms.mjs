import { createServer } from 'node:http';
import { DWClient } from 'dingtalk-stream';
import { WSClient } from '@larksuiteoapi/node-sdk';
import { Codex } from '@openai/codex-sdk';

const inbound = new Map();
const replies = [];
const runs = [];
DWClient.prototype.registerCallbackListener = function (_topic, callback) {
  inbound.set('dingtalk', (message) => callback({ data: JSON.stringify(message), headers: { messageId: 'ack' } }));
  return this;
};
DWClient.prototype.connect = async function () { this.connected = true; };
DWClient.prototype.disconnect = function () { inbound.delete('dingtalk'); };
DWClient.prototype.socketCallBackResponse = () => {};
WSClient.prototype.start = async ({ eventDispatcher }) => {
  inbound.set('feishu', (message) => eventDispatcher.invoke({ ...message, event_type: 'im.message.receive_v1' }));
};
WSClient.prototype.close = () => inbound.delete('feishu');
globalThis.fetch = async (url, options) => {
  const destination = String(url);
  if (destination.endsWith('accessToken')) return Response.json({ accessToken: 'test' });
  if (destination.endsWith('tenant_access_token/internal')) {
    return Response.json({ code: 0, tenant_access_token: 'test', expire: 7200 });
  }
  if (destination.endsWith('batchSend')) {
    replies.push(JSON.parse(JSON.parse(options.body).msgParam).content);
    return Response.json({});
  }
  throw new Error('Unexpected fetch ' + destination);
};
function thread(id) {
  return {
    async runStreamed(text) {
      runs.push({ id, text });
      async function* events() {
        yield { type: 'thread.started', thread_id: id };
        yield { type: 'item.completed', item: { type: 'agent_message', text: 'Answer: ' + text } };
      }
      return { events: events() };
    },
  };
}
Codex.prototype.startThread = () => thread('thread-mock');
Codex.prototype.resumeThread = (id) => thread(id);
createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.method === 'POST') {
    const platform = req.url.slice(1);
    if (!inbound.has(platform)) return res.writeHead(409).end();
    await inbound.get(platform)(JSON.parse(Buffer.concat(chunks)));
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ runs, replies }));
}).listen(0, '127.0.0.1', function () {
  console.log('test-port=' + this.address().port);
});
