import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createBackground } from '../background.mjs';

const imageDigest = createHash('sha256').update('image').digest('hex');
const companionConfig = { websocket_url: 'ws://127.0.0.1:48123/api/automation/extension',
  extension_token: 't'.repeat(32) };

function fakeBrowser(initial = {}) {
  const values = new Map(Object.entries(structuredClone(initial)));
  const writes = [];
  const listeners = { message: new Set(), startup: new Set(), installed: new Set(), alarm: new Set() };
  const alarms = new Set();
  const browser = {
    storage: { local: {
      async get(keys) {
        if (keys === null) return Object.fromEntries([...values].map(([key, value]) => [key, structuredClone(value)]));
        if (typeof keys === 'string') return values.has(keys) ? { [keys]: structuredClone(values.get(keys)) } : {};
        if (Array.isArray(keys)) return Object.fromEntries(keys.filter(key => values.has(key))
          .map(key => [key, structuredClone(values.get(key))]));
        if (keys && typeof keys === 'object') return Object.fromEntries(Object.entries(keys)
          .map(([key, fallback]) => [key, values.has(key) ? structuredClone(values.get(key)) : fallback]));
        return {};
      },
      async set(items) {
        for (const [key, value] of Object.entries(items)) {
          values.set(key, structuredClone(value));
          writes.push([key, structuredClone(value)]);
        }
      }
    } },
    runtime: { id: 'fixture', getURL: name => name,
      onMessage: { addListener: fn => listeners.message.add(fn), removeListener: fn => listeners.message.delete(fn) },
      onStartup: { addListener: fn => listeners.startup.add(fn), removeListener: fn => listeners.startup.delete(fn) },
      onInstalled: { addListener: fn => listeners.installed.add(fn), removeListener: fn => listeners.installed.delete(fn) } },
    alarms: {
      async get(name) { return alarms.has(name) ? { name } : undefined; },
      async create(name) { alarms.add(name); },
      onAlarm: { addListener: fn => listeners.alarm.add(fn), removeListener: fn => listeners.alarm.delete(fn) }
    }
  };
  return { browser, values, writes };
}

function timerFixture() {
  const intervals = new Map(), timeouts = new Map();
  let next = 1;
  return {
    intervals, timeouts,
    scheduleInterval(fn, ms) { const id = next++; intervals.set(id, { fn, ms }); return id; },
    clearScheduledInterval(id) { intervals.delete(id); },
    scheduleTimeout(fn, ms) { const id = next++; timeouts.set(id, { fn, ms }); return id; },
    clearScheduledTimeout(id) { timeouts.delete(id); }
  };
}

function socketFixture() {
  const sockets = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
  }
  return { sockets, FakeSocket };
}

function transportFixture() {
  const actions = [];
  return {
    actions,
    async probe() {
      actions.push(['probe']);
      return { available: true, adapter: 'chatgpt-browser', origin: 'https://chatgpt.com', reason: 'composer_detected' };
    },
    async release(target, run_id) { actions.push(['release', target, run_id]); },
    async prepare() { actions.push(['prepare']); throw new Error('unexpected_prepare'); },
    async submit() { actions.push(['submit']); throw new Error('unexpected_submit'); },
    async observe() { actions.push(['observe']); return { phase: 'generating' }; },
    async capture() { actions.push(['capture']); throw new Error('unexpected_capture'); },
    async cancel() { actions.push(['cancel']); throw new Error('unexpected_cancel'); }
  };
}

function artifactStoreFixture(entries = []) {
  const artifacts = new Map(entries.map(([id, item]) => [id, structuredClone(item)]));
  return { artifacts, artifactStore: {
    put: async item => artifacts.set(item.run_id, structuredClone(item)),
    get: async id => structuredClone(artifacts.get(id)),
    remove: async id => { artifacts.delete(id); }
  } };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await flush();
  }
  throw new Error('fixture_timeout');
}
async function authenticate(socket) {
  socket.readyState = 1;
  socket.onopen?.();
  assert.equal(socket.sent.at(-1).type, 'authenticate');
  await socket.onmessage({ data: JSON.stringify({ type: 'authenticated' }) });
}

test('background reports a resumed paused run once and leaves idle ticks silent', async () => {
  const record = { run_id: 'run-1', task_id: 'task-1', base_version_id: 'version-1',
    prompt_sha256: 'a'.repeat(64), phase: 'paused', detail: 'generation_timeout', target: 7,
    entry_url: 'https://chatgpt.com/images' };
  const { browser, writes } = fakeBrowser({
    companion_config: companionConfig,
    'entwurf-run-run-1': record
  });
  const { sockets, FakeSocket } = socketFixture();
  const timers = timerFixture();
  const transport = transportFixture();
  const { artifactStore } = artifactStoreFixture();
  const background = createBackground(browser, { WebSocket: FakeSocket, transport, artifacts: artifactStore,
    scheduleInterval: timers.scheduleInterval, clearScheduledInterval: timers.clearScheduledInterval,
    scheduleTimeout: timers.scheduleTimeout, clearScheduledTimeout: timers.clearScheduledTimeout,
    now: () => 1000 });
  try {
    await until(() => sockets.length === 1);
    const socket = sockets[0];
    await authenticate(socket);
    const statuses = socket.sent.filter(message => message.type === 'status');
    assert.deepEqual(statuses.map(message => [message.run_id, message.phase, message.detail]),
      [['run-1', 'paused', 'generation_timeout']]);
    assert.equal(background.executor.active, 'run-1');
    assert.equal(background.executor.polling, false);
    const recordWrites = () => writes.filter(([key]) => key === 'entwurf-run-run-1').length;
    assert.equal(recordWrites(), 0);
    const tick = [...timers.intervals.values()].find(item => item.ms === 1000).fn;
    for (let i = 0; i < 6; i++) { tick(); await flush(); }
    assert.equal(recordWrites(), 0);
    assert.equal(socket.sent.filter(message => message.type === 'status').length, statuses.length);
    assert.equal(transport.actions.filter(action => action[0] === 'observe').length, 0);
    assert.deepEqual(transport.actions, [['probe']]);
  } finally { background.stop(); }
});

test('background replays a pending artifact on reconnect, stays idle, and accepts once', async () => {
  const attribution = { provider: 'chatgpt-web-images', entry_url: 'https://chatgpt.com/images',
    run_id: 'run-1', task_id: 'task-1', base_version_id: 'version-1', prompt_sha256: 'a'.repeat(64),
    image_sha256: imageDigest, mime_type: 'image/png', width: 512, height: 768,
    captured_at: new Date(2000).toISOString() };
  const artifact = { type: 'artifact', run_id: 'run-1', task_id: 'task-1', base_version_id: 'version-1',
    mime_type: 'image/png', bytes_base64: 'aW1hZ2U=', sha256: imageDigest, attribution };
  const record = { run_id: 'run-1', task_id: 'task-1', base_version_id: 'version-1',
    prompt_sha256: 'a'.repeat(64), phase: 'awaiting_import', target: 7,
    entry_url: 'https://chatgpt.com/images', attribution };
  const { browser, values, writes } = fakeBrowser({
    companion_config: companionConfig,
    'entwurf-run-run-1': record
  });
  const { sockets, FakeSocket } = socketFixture();
  const timers = timerFixture();
  const transport = transportFixture();
  const { artifacts, artifactStore } = artifactStoreFixture([['run-1', artifact]]);
  const background = createBackground(browser, { WebSocket: FakeSocket, transport, artifacts: artifactStore,
    scheduleInterval: timers.scheduleInterval, clearScheduledInterval: timers.clearScheduledInterval,
    scheduleTimeout: timers.scheduleTimeout, clearScheduledTimeout: timers.clearScheduledTimeout,
    now: () => 2000 });
  try {
    await until(() => sockets.length === 1);
    const socket = sockets[0];
    await authenticate(socket);
    assert.equal(background.executor.active, 'run-1');
    assert.equal(background.executor.polling, false);
    assert.equal(values.get('entwurf-run-run-1').phase, 'awaiting_import');
    const artifactsSent = () => socket.sent.filter(message => message.type === 'artifact');
    const awaiting = () => socket.sent.filter(message => message.type === 'status' && message.phase === 'awaiting_import');
    assert.equal(artifactsSent().length, 1);
    assert.equal(artifactsSent()[0].sha256, imageDigest);
    assert.equal(awaiting().length, 1);
    assert.equal(artifacts.size, 1);
    const recordWrites = () => writes.filter(([key]) => key === 'entwurf-run-run-1').length;
    assert.equal(recordWrites(), 0);
    const tick = [...timers.intervals.values()].find(item => item.ms === 1000).fn;
    for (let i = 0; i < 6; i++) { tick(); await flush(); }
    assert.equal(recordWrites(), 0);
    assert.equal(artifactsSent().length, 1);
    assert.equal(awaiting().length, 1);
    assert.equal(artifacts.size, 1);
    await background.command({ type: 'status', run_id: 'run-1' });
    assert.equal(artifactsSent().length, 2);
    assert.equal(awaiting().length, 2);
    assert.equal(artifacts.size, 1);
    await background.command({ type: 'artifact_accepted', run_id: 'run-1' });
    assert.equal(values.get('entwurf-run-run-1').phase, 'completed');
    assert.equal(artifacts.size, 0);
    assert.deepEqual(transport.actions.filter(action => action[0] === 'release'), [['release', 7, 'run-1']]);
    assert.equal(background.executor.active, null);
    assert.equal(background.executor.polling, false);
    assert.equal(socket.sent.filter(message => message.type === 'status' && message.phase === 'completed').length, 1);
    await background.restore();
    assert.equal(values.get('entwurf-run-run-1').phase, 'completed');
    assert.equal(artifacts.size, 0);
    assert.equal(artifactsSent().length, 2);
    assert.equal(transport.actions.filter(action =>
      ['prepare', 'submit', 'observe', 'capture', 'cancel'].includes(action[0])).length, 0);
  } finally { background.stop(); }
});
