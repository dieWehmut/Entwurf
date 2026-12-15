import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { BrowserTransport } from '../browser-transport.mjs';
import { RunExecutor, sha256 } from '../executor.mjs';
import { runStore } from '../persistence.mjs';

// Run the shipped content listener, transport and executor together. The DOM,
// browser APIs, image decoder and download bytes are entirely local fixtures.
test('one Images submission delivers one attributed original and closes only after import', { timeout: 10000 }, async t => {
  const dom = new JSDOM(`<main><form><textarea id="prompt-textarea" placeholder="描述新图片"></textarea>
    <button type="button" aria-label="发送">发送</button></form></main>`, { url: 'https://chatgpt.com/images' });
  const { document, history, navigator } = dom.window;
  const locks = new Set(), downloads = new Set(), removed = [], messages = [];
  const url = 'blob:https://chatgpt.com/fixture';
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  let now = Date.now(), sends = 0, clicks = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async resource => {
    assert.equal(resource, url);
    return new Response(bytes);
  });
  navigator.locks = { async request(name, options, fn) {
    locks.add(name);
    try { return await fn({ name }); } finally { locks.delete(name); }
  } };
  document.querySelector('button').onclick = () => {
    sends++;
    const editor = document.querySelector('textarea');
    const user = document.createElement('div');
    user.dataset.messageAuthorRole = 'user';
    user.textContent = editor.value;
    editor.value = '';
    history.pushState({}, '', '/c/fixture');
    const reply = document.createElement('article');
    reply.dataset.turn = 'assistant';
    reply.innerHTML = '<div data-message-author-role="assistant"><img></div><button aria-label="下载图片"></button>';
    for (const [key, value] of Object.entries({ complete: true, naturalWidth: 512, naturalHeight: 512 })) {
      Object.defineProperty(reply.querySelector('img'), key, { value });
    }
    reply.querySelector('button').onclick = () => {
      clicks++;
      for (const fn of downloads) fn({ id: 3, referrer: dom.window.location.href, url });
    };
    document.querySelector('main').append(user, reply);
  };
  let register;
  const registered = new Promise(resolve => { register = resolve; });
  globalThis.window = dom.window;
  globalThis.chrome = { runtime: { id: 'fixture', getURL: name => new URL('../' + name, import.meta.url).href,
    onMessage: { addListener: register } } };
  globalThis.createImageBitmap = async () => ({ width: 1024, height: 1024, close() {} });
  let executor;
  t.after(async () => {
    if (locks.size) await executor.cancel('fixture');
    dom.window.close();
    delete globalThis.window;
    delete globalThis.chrome;
    delete globalThis.createImageBitmap;
  });
  await import('../content.js');
  const listener = await registered;
  const tab = { id: 2, active: true, windowId: 9 };
  const browser = {
    windows: { async create(options) {
      assert.deepEqual(options, { url: 'https://chatgpt.com/images', focused: false });
      return { id: 9, tabs: [tab] };
    } },
    tabs: {
      query: async opts => opts.windowId ? [tab] : [{ id: 1 }],
      update: async () => {},
      get: async () => ({ ...tab, url: dom.window.location.href }),
      remove: async id => removed.push(id),
      async sendMessage(id, message) {
        if (id === 1) {
          assert.equal(message.type, 'probe');
          return { ok: true, result: { available: true } };
        }
        assert.equal(id, tab.id);
        return new Promise(resolve => listener(message, { id: 'fixture' }, resolve));
      }
    },
    downloads: { onCreated: { addListener: fn => downloads.add(fn), removeListener: fn => downloads.delete(fn) } }
  };
  const storage = {}, artifacts = new Map();
  const store = runStore({ get: async () => structuredClone(storage), set: async value => Object.assign(storage, structuredClone(value)) });
  const artifactStore = { put: async item => artifacts.set(item.run_id, structuredClone(item)),
    get: async id => artifacts.get(id), remove: async id => artifacts.delete(id) };
  executor = new RunExecutor({ store, artifactStore, transport: new BrowserTransport(browser), emit: msg => messages.push(msg) });
  const prompt = '仅供离线测试\n课堂图片';
  const run = { run_id: 'fixture', task_id: 'task', base_version_id: 'page_2', prompt,
    prompt_sha256: await sha256(new TextEncoder().encode(prompt)) };
  assert.equal((await executor.start(run)).phase, 'submitted');
  assert.equal(locks.size, 1);
  assert.equal((await executor.tick(run.run_id)).phase, 'generating');
  now += 1600;
  assert.equal((await executor.tick(run.run_id)).phase, 'awaiting_import');
  assert.equal(downloads.size, 0);
  const image = messages.at(-1);
  assert.equal(image.type, 'artifact');
  assert.equal(image.sha256, await sha256(bytes));
  assert.deepEqual(Buffer.from(image.bytes_base64, 'base64'), Buffer.from(bytes));
  assert.equal(image.attribution.provider, 'chatgpt-web-images');
  assert.equal(image.attribution.entry_url, 'https://chatgpt.com/images');
  assert.equal(image.attribution.width, 1024);
  assert.equal(image.attribution.base_version_id, 'page_2');
  assert.deepEqual(removed, []);
  assert.equal(artifacts.size, 1);
  await executor.accept(run.run_id);
  assert.deepEqual(removed, [tab.id]);
  assert.equal(locks.size, 0);
  assert.equal(artifacts.size, 0);
  assert.deepEqual((await store.get(run.run_id)).attribution, image.attribution);
  assert.equal((await executor.start(run)).phase, 'completed');
  assert.equal(sends, 1);
  assert.equal(clicks, 1);
});
