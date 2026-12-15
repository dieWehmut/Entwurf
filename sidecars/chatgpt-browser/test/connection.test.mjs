import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CompanionConnection, validateConnection } from '../connection.mjs';
const config = { websocket_url: 'ws://127.0.0.1:48123/api/automation/extension', extension_token: 'a'.repeat(64) };
class Socket {
  static OPEN = 1;
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; Socket.latest = this; }
  send(message) { this.sent.push(JSON.parse(message)); }
  close() { this.closed = true; }
}
test('authentication is the first frame and commands are ignored until authenticated', async () => {
  const commands = [];
  new CompanionConnection(config, { WebSocket: Socket, onCommand: message => commands.push(message) });
  const socket = Socket.latest;
  socket.onopen();
  assert.deepEqual(socket.sent, [{ type: 'authenticate', token: config.extension_token, style_reference_v1: true }]);
  assert.equal(socket.url.includes(config.extension_token), false);
  await socket.onmessage({ data: JSON.stringify({ type: 'start', run: {} }) });
  assert.equal(commands.length, 0);
  await socket.onmessage({ data: JSON.stringify({ type: 'authenticated' }) });
  await socket.onmessage({ data: JSON.stringify({ type: 'status', run_id: 'r' }) });
  assert.deepEqual(commands, [{ type: 'status', run_id: 'r' }]);
  socket.close();
});
test('configuration cannot send the pairing credential to a remote server', () => {
  for (const endpoint of ['wss://evil.test/api/automation/extension', 'ws://127.0.0.1:48123/wrong', 'ws://localhost:48123/api/automation/extension?token=secret']) {
    assert.throws(() => validateConnection({ ...config, websocket_url: endpoint }), /invalid_companion_address/);
  }
});

test('keepalive sends independently of an unfinished discovery command and only after authentication', async () => {
  const client = new CompanionConnection(config, { WebSocket: Socket, onCommand: () => new Promise(() => {}) });
  const socket = Socket.latest;
  socket.onopen();
  assert.equal(client.keepAlive(), false);
  await socket.onmessage({ data: JSON.stringify({ type: 'authenticated' }) });
  void socket.onmessage({ data: JSON.stringify({ type: 'probe' }) });
  assert.equal(client.keepAlive(), true);
  assert.deepEqual(socket.sent.at(-1), { type: 'keepalive' });
  socket.readyState = 3;
  assert.equal(client.keepAlive(), false);
  client.close();
});

test('only an authenticated start can carry a large reference', async () => {
  const seen = [], errors = [];
  const client = new CompanionConnection(config, { WebSocket: Socket, onCommand: m => seen.push(m.type), onError: e => errors.push(e) });
  const socket = Socket.latest;
  socket.onopen();
  const send = body => socket.onmessage({ data: JSON.stringify(body) });
  const reference = { base64: 'A'.repeat(2 * 1024 * 1024) };
  const task = { type: 'start', run: { style_reference: reference } };
  await send(task);
  await send({ type: 'authenticated' });
  await send({ ...task, type: 'probe' });
  await send({ type: 'start', run: { prompt: reference.base64 } });
  await send({ type: 'start', run: { style_reference: { base64: reference.base64.repeat(3) } } });
  await send(task);
  assert.deepEqual(seen, ['start']);
  assert.deepEqual(errors, Array(4).fill('invalid_companion_message'));
  client.close();
});
