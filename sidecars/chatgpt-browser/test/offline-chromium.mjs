// npm run test:chromium -- /path/to/unpacked/entwurf-chatgpt-browser
// Requires the desktop Playwright dependencies and local Chromium. This is a
// disposable local fixture. No signed-in profile, user credentials or remote
// ChatGPT requests are used. Pass --style-reference for a round trip with a local PNG.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

const { chromium } = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url))('@playwright/test');
const origin = 'https://chatgpt.com';
const sha = value => createHash('sha256').update(value).digest('hex');
const prompt = '本机验收样本\n\n静态图片回传';
const id = 'offline-fixture';
const run = { run_id: id, task_id: 'task', base_version_id: 'base', prompt, prompt_sha256: sha(prompt) };
const reference = process.argv[3] === '--style-reference'
  ? await readFile(process.argv[4] || new URL('../../../apps/desktop/public/icon.png', import.meta.url)) : null;
if (reference) {
  run.reference_sha256 = sha(reference);
  run.style_reference = { sha256: sha(reference), mime_type: 'image/png', base64: reference.toString('base64') };
}
const original = await readFile(new URL('../../../fixtures/public/ingestion/bilingual.png', import.meta.url));
assert.ok(process.argv[2], 'Specify the extracted extension folder that contains manifest.json.');
const extension = resolve(process.argv[2]);
assert.deepEqual(await readFile(resolve(extension, 'manifest.json')), await readFile(new URL('../manifest.json', import.meta.url)));

const html = `<!doctype html><meta charset=utf-8><main></main><form>
  <div id="prompt-textarea" role="textbox" contenteditable="true"><p data-placeholder="描述新图像"><br></p></div>
  <input id="upload-files" type="file" accept="image/*" hidden>
  <button disabled type="button" aria-label="发送提示词">发送</button></form>
  <script>
  const editor = document.querySelector('#prompt-textarea'), send = document.querySelector('button');
  if (location.pathname === '/fixture-existing') editor.textContent = 'synthetic draft';
  editor.oninput = () => {
    editor.querySelector('[data-placeholder]')?.removeAttribute('data-placeholder');
    send.disabled = false;
  };
  const field = document.querySelector('#upload-files');
  window.uploads = 0;
  field.onchange = async () => {
    const file = field.files[0];
    if (location.pathname !== '/images' || !file || field.files.length !== 1) throw Error('unexpected attachment');
    window.uploads++;
    const image = document.createElement('img');
    image.alt = file.name;
    image.src = URL.createObjectURL(file);
    const remove = document.createElement('button');
    remove.setAttribute('aria-label', '移除文件');
    field.after(image, remove);
    field.value = '';
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    window.uploadedHash = Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2,'0')).join('');
    window.uploadedName = file.name;
  };
  window.sends = 0;
  send.onclick = () => {
    if (location.pathname !== '/images') throw Error('forbidden fixture tab');
    window.sends++;
    window.submittedHash = window.uploadedHash;
    const user = document.createElement('div');
    user.dataset.messageAuthorRole = 'user';
    user.style.whiteSpace = 'pre-wrap';
    // Serialize the editor document. Rendered paragraph spacing in innerText
    // doubles line breaks, which would correctly fail exact-turn verification.
    user.textContent = [...editor.children].map(child => child.textContent).join('\\n');
    editor.textContent = '';
    history.pushState({}, '', '/c/fixture');
    const reply = document.createElement('article');
    reply.dataset.turn = 'assistant';
    const data = Uint8Array.from(atob("${original.toString('base64')}"), c => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([data], { type: 'image/png' }));
    reply.innerHTML = '<div data-message-author-role="assistant"><img></div><a download="fixture.png">下载图片</a>';
    reply.querySelector('img').src = url;
    reply.querySelector('a').href = url;
    document.querySelector('main').append(user, reply);
  };
  </script>`;

let context, socket, probe, artifact, completed, failed;
const routes = [], phases = [];
const token = randomBytes(32).toString('hex');
const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/api/automation/extension' });
async function until(label, check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (failed) throw Error(failed);
    if (check()) return;
    await delay(80);
  }
  throw Error('Timed out waiting for ' + label + ' after ' + phases.join(', '));
}
try {
  await new Promise((ok, fail) => { server.once('listening', ok); server.once('error', fail); });
  server.on('connection', client => {
    socket = client;
    client.on('message', raw => {
      const event = JSON.parse(raw);
      if (event.type === 'authenticate') {
        if (reference && !event.style_reference_v1) { failed = 'reference_feature_missing'; return; }
        if (event.token !== token) { failed = 'fixture_authentication_failed'; return; }
        client.send(JSON.stringify({ type: 'authenticated' }));
      }
      if (event.type === 'probe') probe = event;
      if (event.type === 'artifact') artifact = event;
      if (event.type === 'status') {
        if (phases.at(-1) !== event.phase) phases.push(event.phase);
        if (['failed', 'paused'].includes(event.phase)) failed = event.detail || event.phase;
        if (event.phase === 'completed') completed = true;
      }
    });
  });
  // Empty profile path tells Playwright to allocate its own temporary directory.
  // Block DNS even if a route fails to match. Only the local socket is needed.
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, acceptDownloads: true, ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--disable-background-networking', '--disable-sync', '--disable-default-apps', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1',
      '--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (['chrome-extension:', 'blob:', 'data:'].includes(url.protocol)) return route.continue();
    if (url.origin === origin && ['/images', '/fixture-existing'].includes(url.pathname)) {
      routes.push(url.pathname);
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    }
    return route.abort();
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 10000 });
  const existing = await context.newPage();
  await existing.goto(origin + '/fixture-existing');
  await existing.waitForSelector('#prompt-textarea');
  const options = await context.newPage();
  await options.goto(new URL('options.html', worker.url()).href);
  await options.fill('#settings', JSON.stringify({
    websocket_url: 'ws://127.0.0.1:' + server.address().port + '/api/automation/extension', extension_token: token,
  }));
  await options.click('button');
  await until('availability probe', () => probe?.available);
  socket.send(JSON.stringify({ type: 'start', run }));
  await until('artifact', () => artifact, 36000);
  assert.equal(artifact.sha256, sha(original));
  assert.deepEqual(Buffer.from(artifact.bytes_base64, 'base64'), original);
  assert.equal(artifact.attribution.provider, 'chatgpt-web-images');
  assert.equal(artifact.attribution.entry_url, origin + '/images');
  assert.equal(artifact.attribution.prompt_sha256, run.prompt_sha256);
  assert.equal(artifact.attribution.width, 1100);
  assert.equal(artifact.attribution.height, 220);
  const task = context.pages().find(page => page.url() === origin + '/c/fixture');
  assert.equal(await task.evaluate(() => window.sends), 1);
  assert.equal(await task.evaluate(() => window.uploads), reference ? 1 : 0);
  if (reference) {
    assert.equal(await task.evaluate(() => window.submittedHash), sha(reference));
    assert.equal(await task.evaluate(() => window.uploadedName), 'entwurf-' + sha(reference).slice(0, 16) + '.png');
    assert.notEqual(artifact.sha256, sha(reference));
  }
  socket.send(JSON.stringify({ type: 'artifact_accepted', run_id: id }));
  await until('completed run and task tab cleanup', () => completed && task.isClosed());
  assert.equal(await existing.textContent('#prompt-textarea'), 'synthetic draft');
  assert.equal(await existing.evaluate(() => window.sends), 0);
  assert.equal(await existing.evaluate(() => window.uploads), 0);
  assert.deepEqual(routes, ['/fixture-existing', '/images']);
  console.log('Offline Chromium extension passed', phases, original.length, 'bytes', reference ? 'with reference ' + reference.length : 'text only');
} finally {
  await context?.close();
  for (const client of server.clients) client.terminate();
  server.close();
}
