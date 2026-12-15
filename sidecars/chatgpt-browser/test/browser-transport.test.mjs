import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserTransport } from '../browser-transport.mjs';
import { IMAGES_URL } from '../images.mjs';
const ready = { available: true, reason: 'images_composer_detected' };

function browser(reports) {
  const actions = [], messages = [];
  return { actions, messages, tabs: {
    query: async options => options.windowId === 9
      ? [{ id: 2, windowId: 9, active: true }]
      : [{ id: 1, windowId: 3, active: true }],
    create: async () => { throw new Error('task preparation must use an isolated background window'); },
    update: async (id, options) => { actions.push(['update', id, options]); },
    remove: async id => { actions.push(['tab-remove', id]); },
    get: async id => ({ id, windowId: 9, active: true, url: IMAGES_URL }),
    sendMessage: async (id, message) => {
      actions.push(message.type);
      messages.push({ id, ...message });
      const results = { prepare: { prepared: true, entry_url: IMAGES_URL }, submit: { submitted: true }, canClose: true };
      return { ok: true, result: results[message.type] ?? reports[id] };
    },
  }, windows: {
    create: async options => { actions.push(['window-create', options]); return { id: 9, focused: false, tabs: [{ id: 2 }] }; },
    update: async () => { throw new Error('background preparation must not focus a browser window'); },
    remove: async id => { actions.push(['window-remove', id]); }
  } };
}

test('anonymous existing tabs expose login_required without opening or preparing another tab', async () => {
  const api = browser({ 1: { available: false, reason: 'login_required' } });
  const transport = new BrowserTransport(api);
  assert.equal((await transport.probe()).reason, 'login_required');
  await assert.rejects(transport.prepare({ run_id: 'r' }), /login_required/);
  assert.deepEqual(api.actions, ['probe', 'probe']);
});

test('a newly opened anonymous tab fails preparation promptly without a submit', async () => {
  const api = browser({ 1: { available: true }, 2: { available: false, reason: 'login_required' } });
  const transport = new BrowserTransport(api);
  await assert.rejects(transport.prepare({ run_id: 'r' }), /login_required/);
  assert.deepEqual(api.actions, [
    'probe',
    ['window-create', { url: 'https://chatgpt.com/images', focused: false }],
    ['update', 2, { autoDiscardable: false }],
    'probe',
    'canClose', ['tab-remove', 2]
  ]);
});

test('cancelling a bound background task closes only its owned tab after page validation', async () => {
  const api = browser({ 2: { cancelled: true, canClose: true } });
  const transport = new BrowserTransport(api);
  await transport.cancel(2, 'run-1');
  assert.deepEqual(api.actions, ['cancel', ['tab-remove', 2]]);
});

test('an unresponsive tab cannot hang discovery or observation', { timeout: 250 }, async () => {
  const api = browser({});
  api.tabs.sendMessage = () => new Promise(() => {});
  const transport = new BrowserTransport(api, { rpcTimeoutMs: 5, probeTimeoutMs: 5 });
  assert.equal((await transport.probe()).reason, 'existing_session_requires_verification');
  await assert.rejects(transport.observe(2, 'run-1'), /content_timeout/);
});

test('a frozen existing tab permits preparation only after the new owned page verifies readiness', { timeout: 250 }, async () => {
  const api = browser({ 2: ready });
  const sendMessage = api.tabs.sendMessage;
  api.tabs.sendMessage = (id, message) => id === 1 ? new Promise(() => {}) : sendMessage(id, message);
  const transport = new BrowserTransport(api, { probeTimeoutMs: 5 });
  assert.deepEqual(await transport.probe(), { available: true, adapter: 'chatgpt-browser', origin: 'https://chatgpt.com', reason: 'existing_session_requires_verification' });
  assert.deepEqual(await transport.prepare({ run_id: 'run-1' }), { target: 2, entry_url: IMAGES_URL });
  assert.deepEqual(api.actions, [
    ['window-create', { url: 'https://chatgpt.com/images', focused: false }],
    ['update', 2, { autoDiscardable: false }], 'probe', 'prepare'
  ]);
  assert.equal(api.actions.includes('submit'), false);
});

test('a frozen existing tab never permits Send when the new owned page requires login', { timeout: 250 }, async () => {
  const api = browser({ 2: { available: false, reason: 'login_required' } });
  const sendMessage = api.tabs.sendMessage;
  api.tabs.sendMessage = (id, message) => id === 1 ? new Promise(() => {}) : sendMessage(id, message);
  const transport = new BrowserTransport(api, { probeTimeoutMs: 5 });
  await assert.rejects(transport.prepare({ run_id: 'run-1' }), /login_required/);
  assert.equal(api.actions.includes('prepare'), false);
  assert.equal(api.actions.includes('submit'), false);
  assert.deepEqual(api.actions.at(-1), ['tab-remove', 2]);
});

test('preparation requires an existing ChatGPT browser session tab', async () => {
  const api = browser({});
  api.tabs.query = async () => [];
  await assert.rejects(new BrowserTransport(api).prepare({ run_id: 'run-1' }), /existing_session_unavailable/);
  assert.deepEqual(api.actions, []);
});

test('preparation opens only Images and issues one submission capability for its own tab', async () => {
  const api = browser({ 1: ready, 2: ready });
  const run = { run_id: 'r', prompt: 'fixture' };
  const transport = new BrowserTransport(api);
  await assert.rejects(transport.submit(1, run), /unknown_run/);
  assert.deepEqual(await transport.prepare(run), { target: 2, entry_url: 'https://chatgpt.com/images' });
  await assert.rejects(transport.submit(1, run), /unknown_run/);
  await assert.rejects(transport.submit(2, { run_id: 'other' }), /unknown_run/);
  await transport.submit(2, run);
  await assert.rejects(transport.submit(2, run), /unknown_run/);
  assert.deepEqual(api.messages.map(m => [m.id, m.type]), [[1, 'probe'], [2, 'probe'], [2, 'prepare'], [2, 'submit']]);
  assert.equal(api.messages[1].imagesOnly, true);
  assert.equal('run' in api.messages[0], false);
});

test('a missing, reused or replaced tab identifier never grants task ownership', async () => {
  for (const [created, found] of [[undefined, 2], [[{ id: 1 }], 1], [[{ id: 2 }], 3], [[], 2]]) {
    const api = browser({ 1: ready, 2: ready });
    api.windows.create = async () => ({ id: 9, tabs: created });
    api.tabs.query = async options => options.windowId ? [{ id: found, active: true, windowId: 9 }] : [{ id: 1 }];
    await assert.rejects(new BrowserTransport(api).prepare({ run_id: 'r' }), /background_window_unavailable/);
    assert.deepEqual(api.actions, ['probe']);
  }
});

test('a generic composer probe or missing Images preparation evidence prevents sending', async () => {
  for (const invalid of ['probe', 'prepare']) {
    const api = browser({ 1: ready, 2: ready });
    const original = api.tabs.sendMessage;
    api.tabs.sendMessage = async (id, message) => id === 2 && message.type === invalid
      ? { ok: true, result: { available: true, reason: 'composer_detected', prepared: true } }
      : original(id, message);
    const transport = new BrowserTransport(api);
    await assert.rejects(transport.prepare({ run_id: 'r' }), /image_intent_unverified/);
    await assert.rejects(transport.submit(2, { run_id: 'r' }), /unknown_run/);
    assert.equal(api.actions.includes('submit'), false);
  }
});

test('redirects, moved tabs and inactive tabs cannot be prepared, submitted or removed', async () => {
  for (const changed of [{ url: 'https://chatgpt.com/' }, { pendingUrl: 'https://chatgpt.com/c/old' },
    { url: IMAGES_URL + '?q=foo' }, { windowId: 3 }, { active: false }]) {
    for (const before of ['prepare', 'submit']) {
      const api = browser({ 1: ready, 2: ready });
      const transport = new BrowserTransport(api);
      if (before === 'submit') await transport.prepare({ run_id: 'r' });
      api.tabs.get = async () => ({ id: 2, windowId: 9, active: true, url: IMAGES_URL, ...changed });
      await assert.rejects(before === 'prepare' ? transport.prepare({ run_id: 'r' }) : transport.submit(2, { run_id: 'r' }),
        /images_page_required|conversation_changed/);
      assert.equal(api.actions.includes('submit'), false);
      assert.equal(api.actions.some(action => Array.isArray(action) && action[0].endsWith('-remove')), false);
    }
  }
});

test('cancellation leaves a changed draft or unverified tab open', async () => {
  for (const result of [{ cancelled: true }, { cancelled: true, canClose: false }, { canClose: true }]) {
    const api = browser({ 2: result });
    await new BrowserTransport(api).cancel(2, 'r');
    assert.deepEqual(api.actions, ['cancel']);
  }
});
