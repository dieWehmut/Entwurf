import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { ChatGptPage } from '../dom-adapter.mjs';
import { MAX_STYLE_REFERENCE_BYTES } from '../executor.mjs';
import { attachReference } from '../reference.mjs';

const prompt = 'Generate a blue circle.';
const imageBytes = Buffer.from('reference image bytes');
const digest = createHash('sha256').update(imageBytes).digest('hex');

function request(style = {}, reference_sha256 = style.sha256 ?? digest) {
  return {
    run_id: 'r', prompt, reference_sha256,
    style_reference: {
      mime_type: 'image/png', sha256: digest,
      base64: imageBytes.toString('base64'), ...style
    }
  };
}

function fixture(extra = '') {
  const dom = new JSDOM(`<main><form>
    <textarea id="prompt-textarea" placeholder="Describe a new image"></textarea>
    <input id="upload-files" type="file" accept="image/png">
    <button type="button" data-testid="send-button">Send</button>${extra}
  </form></main>`, { url: 'https://chatgpt.com/images' });
  const win = dom.window;
  for (const input of win.document.querySelectorAll('input[type="file"]')) {
    let files = [];
    Object.defineProperty(input, 'files', {
      configurable: true,
      get: () => files,
      set: value => { files = value ?? []; }
    });
  }
  win.DataTransfer = class {
    constructor() {
      this.files = [];
      this.items = { add: file => this.files.push(file) };
    }
  };
  win.setTimeout = callback => { callback(); return 0; };
  let clicks = 0;
  win.document.querySelector('[data-testid="send-button"]').onclick = () => clicks++;
  return { win, page: new ChatGptPage(win), form: win.document.querySelector('form'),
    input: win.document.querySelector('#upload-files'), clicks: () => clicks };
}

function namedPreview(win, input) {
  input.addEventListener('change', () => {
    const name = input.files[0].name;
    input.files = [];
    const image = win.document.createElement('img');
    image.alt = name;
    image.src = 'blob:https://chatgpt.com/reference';
    Object.defineProperties(image, {
      complete: { value: true }, naturalWidth: { value: 32 }, naturalHeight: { value: 32 }
    });
    const remove = win.document.createElement('button');
    remove.dataset.testid = 'remove-file-button';
    win.document.querySelector('form').append(image, remove);
  });
}

test('a named preview binds the reference and permits one send', async () => {
  const { win, page, form, input, clicks } = fixture();
  namedPreview(win, input);
  page.prepare({ run_id: 'r', prompt });
  assert.equal(await attachReference(page, request()), digest);
  assert.equal(form.querySelector('img').alt, `entwurf-${digest.slice(0, 16)}.png`);
  assert.equal(input.files.length, 0);
  assert.deepEqual(await page.waitForSend('r'), { prepared: true, entry_url: 'https://chatgpt.com/images' });
  assert.deepEqual(page.submit('r'), { submitted: true });
  assert.equal(clicks(), 1);
});

test('stale drafts, hidden previews and replaced chips never reach send', async () => {
  {
    const { win, page, input, clicks } = fixture();
    input.files = [new win.File(['draft'], 'draft.png', { type: 'image/png' })];
    assert.throws(() => page.prepare({ run_id: 'r', prompt }), /composer_not_empty/);
    assert.equal(clicks(), 0);
  }
  {
    const { page, form, clicks } = fixture();
    form.insertAdjacentHTML('beforeend', '<img src="blob:https://chatgpt.com/stale" alt="old"><button type="button" data-testid="remove-file-button"></button>');
    assert.throws(() => page.prepare({ run_id: 'r', prompt }), /composer_not_empty/);
    assert.equal(clicks(), 0);
  }
  {
    const { page, form, clicks } = fixture();
    page.prepare({ run_id: 'r', prompt });
    form.insertAdjacentHTML('beforeend', '<img src="blob:https://chatgpt.com/late" alt="late">');
    assert.throws(() => page.submit('r'), /composer_changed/);
    assert.equal(clicks(), 0);
  }
  for (const action of ['hide', 'replace']) {
    const { win, page, form, input, clicks } = fixture();
    namedPreview(win, input);
    page.prepare({ run_id: 'r', prompt });
    assert.equal(await attachReference(page, request()), digest);
    const image = form.querySelector('img');
    if (action === 'hide') image.hidden = true;
    else image.replaceWith(image.cloneNode(true));
    assert.throws(() => page.submit('r'), /reference_changed/);
    assert.equal(page.run.submitted, false);
    assert.equal(clicks(), 0);
  }
});

test('a digest mismatch rejects the reference before any upload or send', async () => {
  const { page, input, clicks } = fixture();
  let changes = 0;
  input.addEventListener('change', () => changes++);
  page.prepare({ run_id: 'r', prompt });
  const wrong = createHash('sha256').update('different bytes').digest('hex');
  await assert.rejects(attachReference(page, request({ sha256: wrong }, wrong)), /reference_hash_mismatch/);
  assert.equal(changes, 0);
  assert.equal(input.files.length, 0);
  assert.equal(clicks(), 0);
});

test('unsupported reference MIME types are rejected before any upload or send', async () => {
  for (const mime_type of ['image/gif', 'text/plain', 'image/svg+xml', 'IMAGE/PNG']) {
    const { win, page, input, clicks } = fixture();
    namedPreview(win, input);
    let changes = 0;
    input.addEventListener('change', () => changes++);
    page.prepare({ run_id: 'r', prompt });
    await assert.rejects(attachReference(page, request({ mime_type })), /invalid_style_reference/);
    assert.equal(changes, 0);
    assert.equal(input.files.length, 0);
    assert.equal(page.run.attachment, undefined);
    assert.equal(clicks(), 0);
  }
});

test('references larger than 4 MiB after decoding are rejected before any upload', async () => {
  assert.equal(MAX_STYLE_REFERENCE_BYTES, 4 * 1024 * 1024);
  for (const size of [MAX_STYLE_REFERENCE_BYTES + 1, MAX_STYLE_REFERENCE_BYTES + 3]) {
    const bytes = Buffer.alloc(size, 0x61);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const base64 = bytes.toString('base64');
    const { win, page, input, clicks } = fixture();
    namedPreview(win, input);
    let changes = 0;
    input.addEventListener('change', () => changes++);
    page.prepare({ run_id: 'r', prompt });
    await assert.rejects(attachReference(page, request({ base64, sha256 })), /invalid_style_reference/);
    assert.equal(changes, 0);
    assert.equal(input.files.length, 0);
    assert.equal(page.run.attachment, undefined);
    assert.equal(clicks(), 0);
  }
});

test('a reference of exactly 4 MiB after decoding still binds and sends once', async () => {
  const bytes = Buffer.alloc(MAX_STYLE_REFERENCE_BYTES, 0x61);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { win, page, form, input, clicks } = fixture();
  namedPreview(win, input);
  page.prepare({ run_id: 'r', prompt });
  assert.equal(await attachReference(page, request({ base64: bytes.toString('base64'), sha256 })), sha256);
  assert.equal(form.querySelector('img').alt, `entwurf-${sha256.slice(0, 16)}.png`);
  assert.deepEqual(await page.waitForSend('r'), { prepared: true, entry_url: 'https://chatgpt.com/images' });
  assert.deepEqual(page.submit('r'), { submitted: true });
  assert.equal(clicks(), 1);
});

test('malformed or non-canonical base64 references are rejected before any upload', async () => {
  // Empty, truncated, over-padded, non-zero trailing bits, whitespace, URL-safe and data-URI forms.
  for (const base64 of ['', 'YQ', 'YQ=', 'YQ===', '====', 'YR==', 'AB==', 'AAB=', 'AA A', 'AA-A', '!!!!',
    'data:image/png;base64,YQ==']) {
    const { win, page, input, clicks } = fixture();
    namedPreview(win, input);
    let changes = 0;
    input.addEventListener('change', () => changes++);
    page.prepare({ run_id: 'r', prompt });
    await assert.rejects(attachReference(page, request({ base64 })), /invalid_style_reference/);
    assert.equal(changes, 0);
    assert.equal(input.files.length, 0);
    assert.equal(page.run.attachment, undefined);
    assert.equal(clicks(), 0);
  }
});

test('extra files and unsupported upload fields block the reference', async () => {
  for (const where of ['same input', 'secondary input']) {
    const { win, page, input, clicks } = fixture(where === 'secondary input'
      ? '<input id="other" type="file" accept="image/png">' : '');
    const other = win.document.querySelector('#other');
    input.addEventListener('change', () => {
      const file = new win.File(['extra'], 'extra.png', { type: 'image/png' });
      if (where === 'same input') input.files = [...input.files, file];
      else other.files = [file];
    });
    page.prepare({ run_id: 'r', prompt });
    await assert.rejects(attachReference(page, request()), /reference_changed/);
    assert.throws(() => page.submit('r'), /reference_upload_unverified/);
    assert.equal(clicks(), 0);
  }
  for (const unsupported of [
    input => { input.accept = 'text/plain'; },
    input => input.setAttribute('capture', ''),
    input => input.setAttribute('webkitdirectory', ''),
    input => { input.disabled = true; }
  ]) {
    const { page, input, clicks } = fixture();
    unsupported(input);
    let changes = 0;
    input.addEventListener('change', () => changes++);
    page.prepare({ run_id: 'r', prompt });
    await assert.rejects(attachReference(page, request()), /reference_upload_unverified/);
    assert.equal(changes, 0);
    assert.equal(input.files.length, 0);
    assert.equal(clicks(), 0);
  }
});

test('an upload failure never sends the prompt', async () => {
  const { win, page, form, input, clicks } = fixture();
  input.addEventListener('change', () => {
    input.files = [];
    form.insertAdjacentHTML('beforeend', '<div role="alert">Upload failed</div>');
  });
  page.prepare({ run_id: 'r', prompt });
  await assert.rejects(attachReference(page, request()), /reference_changed/);
  await assert.rejects(page.waitForSend('r'), /reference_upload_unverified/);
  assert.throws(() => page.submit('r'), /reference_upload_unverified/);
  assert.equal(page.run.submitted, false);
  assert.equal(clicks(), 0);
});
