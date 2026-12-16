import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CompanionConnection, validateConnection } from '../connection.mjs';
import { RunExecutor } from '../executor.mjs';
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

test('reference start frames reach the executor, which rejects invalid references without touching the browser', async () => {
  const actions = [], errors = [], emitted = [], records = new Map();
  const store = {
    async get(id) { return structuredClone(records.get(id)); },
    async put(record) { records.set(record.run_id, structuredClone(record)); }
  };
  const transport = {
    async prepare() { actions.push(['prepare']); return { target: 7, entry_url: 'https://chatgpt.com/images' }; },
    async submit() { actions.push(['submit']); }
  };
  const executor = new RunExecutor({ store, transport, emit: event => emitted.push(event) });
  const client = new CompanionConnection(config, { WebSocket: Socket,
    onCommand: message => executor.start(message.run), onError: error => errors.push(error) });
  const socket = Socket.latest;
  socket.onopen();
  const send = body => socket.onmessage({ data: JSON.stringify(body) });
  await send({ type: 'authenticated' });
  const prompt = 'Generate a blue circle.';
  const base = { run_id: 'run-1', task_id: 'task-1', base_version_id: 'version-1', prompt,
    prompt_sha256: createHash('sha256').update(prompt).digest('hex') };
  const reference = (bytes, mime_type = 'image/png') => {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return { ...base, reference_sha256: sha256,
      style_reference: { mime_type, sha256, base64: bytes.toString('base64') } };
  };
  const maximal = Buffer.alloc(4 * 1024 * 1024, 0x61);
  await send({ type: 'start', run: reference(maximal, 'image/gif') });
  const malformedDigest = createHash('sha256').update('a').digest('hex');
  await send({ type: 'start', run: { ...base, reference_sha256: malformedDigest,
    style_reference: { mime_type: 'image/png', sha256: malformedDigest, base64: 'YR==' } } });
  await send({ type: 'start', run: reference(Buffer.alloc(4 * 1024 * 1024 + 1, 0x61)) });
  await send({ type: 'start', run: { ...base,
    style_reference: { mime_type: 'image/png', sha256: 'a'.repeat(64), base64: maximal.toString('base64').repeat(2) } } });
  assert.deepEqual(errors, ['invalid_style_reference', 'invalid_style_reference', 'invalid_style_reference',
    'invalid_companion_message']);
  assert.deepEqual(actions, []);
  assert.equal(records.size, 0);
  assert.equal(emitted.length, 0);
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
