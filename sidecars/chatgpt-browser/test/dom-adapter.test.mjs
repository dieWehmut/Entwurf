import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { ChatGptPage } from '../dom-adapter.mjs';

const prompt = 'Generate a blue circle.';
function fixture(url = 'https://chatgpt.com/images') {
  const dom = new JSDOM(`<main><section data-testid="image-gallery"><img id="old-image"></section>
    <form><textarea id="prompt-textarea" placeholder="Describe a new image"></textarea>
    <button type="button" data-testid="send-button">Send</button></form></main>`, { url });
  const win = dom.window;
  let now = 0;
  const adapter = new ChatGptPage(win, { now: () => now });
  const advance = ms => { now += ms; };
  function response() {
    const user = win.document.createElement('div'); user.dataset.messageAuthorRole = 'user';
    user.textContent = prompt;
    win.document.querySelector('main').append(user);
    const message = win.document.createElement('div'); message.dataset.messageAuthorRole = 'assistant';
    message.innerHTML = '<img id="generated" src="blob:https://chatgpt.com/original"><button aria-label="Download image">Download</button>';
    for (const [key, value] of Object.entries({ complete: true, naturalWidth: 1024, naturalHeight: 1024 })) {
      Object.defineProperty(message.querySelector('img'), key, { value });
    }
    win.document.querySelector('main').append(message);
    return message;
  }
  return { win, adapter, advance, response };
}

test('does not overwrite an existing user draft', () => {
  const { win, adapter } = fixture();
  win.document.querySelector('textarea').value = 'An unsent user draft';
  assert.throws(() => adapter.prepare({ run_id: 'r', prompt }), /composer_not_empty/);
  assert.equal(win.document.querySelector('textarea').value, 'An unsent user draft');
});

test('a user edit after preparation prevents submission', () => {
  const { win, adapter } = fixture();
  adapter.prepare({ run_id: 'r', prompt });
  win.document.querySelector('textarea').value = 'Edited by user';
  let clicks = 0; win.document.querySelector('button').onclick = () => clicks++;
  assert.throws(() => adapter.submit('r'), /composer_changed/);
  assert.equal(clicks, 0);
});

test('an old image or a temporarily absent stop button cannot complete a new run', () => {
  const { adapter, advance } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r'); advance(10000);
  assert.equal(adapter.observe('r').phase, 'generating');
});

test('waits for the new response image, generation end and image stability', () => {
  const { win, adapter, advance, response } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  const stop = win.document.createElement('button'); stop.dataset.testid = 'stop-button'; win.document.body.append(stop);
  response(); advance(2000);
  assert.equal(adapter.observe('r').phase, 'generating');
  stop.remove();
  assert.equal(adapter.observe('r').phase, 'generating');
  advance(1600);
  assert.equal(adapter.observe('r').phase, 'image_ready');
});

test('navigation after preparation prevents sending into another conversation', () => {
  const { win, adapter } = fixture();
  adapter.prepare({ run_id: 'r', prompt });
  win.history.pushState({}, '', '/c/other');
  assert.throws(() => adapter.submit('r'), /conversation_changed/);
});

test('a successful run permits one submission only', () => {
  const { win, adapter } = fixture();
  let clicks = 0; win.document.querySelector('button').onclick = () => clicks++;
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  assert.throws(() => adapter.submit('r'), /already_submitted/);
  assert.equal(clicks, 1);
});

test('an old conversation reached after submit cannot provide the generated response', () => {
  const { win, adapter, response } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  win.history.pushState({}, '', '/c/previous-conversation');
  response();
  win.document.querySelector('[data-message-author-role="user"]').textContent = 'An unrelated earlier prompt';
  assert.throws(() => adapter.observe('r'), /submitted_prompt_mismatch/);
});

test('an image cannot complete before the submitted user turn appears', () => {
  const { win, adapter, advance, response } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  response();
  win.document.querySelector('[data-message-author-role="user"]').remove();
  assert.equal(adapter.observe('r').phase, 'generating');
  advance(1600);
  assert.equal(adapter.observe('r').phase, 'generating');
});

test('the bound response must follow the exact submitted user turn', () => {
  const { win, adapter, response } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  const message = response();
  const user = win.document.querySelector('[data-message-author-role="user"]');
  user.before(message);
  assert.throws(() => adapter.observe('r'), /response_changed/);
});

test('new conversation routing preserves binding and replacing its user turn is rejected', () => {
  const { win, adapter, advance, response } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  win.history.pushState({}, '', '/c/new-conversation');
  response();
  assert.equal(adapter.observe('r').phase, 'generating');
  advance(1600);
  assert.equal(adapter.observe('r').phase, 'image_ready');
  const user = win.document.querySelector('[data-message-author-role="user"]');
  user.replaceWith(user.cloneNode(true));
  assert.throws(() => adapter.observe('r'), /conversation_changed/);
});

test('an anonymous composer with a visible login control is unavailable and remains unchanged', () => {
  const { win, adapter } = fixture();
  win.document.body.insertAdjacentHTML('beforeend', '<button data-testid="login-button">Log in</button>');
  assert.deepEqual(adapter.probe(), { available: false, adapter: 'chatgpt-browser', reason: 'login_required' });
  assert.throws(() => adapter.prepare({ run_id: 'r', prompt }), /login_required/);
  assert.equal(win.document.querySelector('textarea').value, '');
});

test('login appearing after discovery prevents prompt preparation', () => {
  const { win, adapter } = fixture();
  assert.equal(adapter.probe().reason, 'composer_detected');
  win.document.body.insertAdjacentHTML('beforeend', '<button aria-label="登录"></button>');
  assert.throws(() => adapter.prepare({ run_id: 'r', prompt }), /login_required/);
  assert.equal(win.document.querySelector('textarea').value, '');
});

test('login expiry before submit blocks the click for known localized auth controls', () => {
  for (const html of [
    '<button data-testid="signup-button">Sign up for free</button>',
    '<button aria-label="Log in"></button>',
    '<a role="button" aria-label="注册"></a>',
    '<button>登录</button>',
    '<button><span>Sign up</span></button>',
    '<button aria-label="註冊"></button>',
  ]) {
    const { win, adapter } = fixture();
    let clicks = 0;
    win.document.querySelector('[data-testid="send-button"]').onclick = () => clicks++;
    adapter.prepare({ run_id: 'r', prompt });
    win.document.body.insertAdjacentHTML('beforeend', html);
    assert.throws(() => adapter.submit('r'), /login_required/, html);
    assert.equal(adapter.run.submitted, false);
    assert.equal(clicks, 0);
  }
});

test('hidden auth controls and unrelated labels do not establish an anonymous state', () => {
  const { win, adapter } = fixture();
  win.document.body.insertAdjacentHTML('beforeend', '<button hidden data-testid="login-button">Log in</button><div style="display:none"><button aria-label="Sign up">Sign up</button></div><div aria-hidden="true"><button>登录</button></div><button>How to log in</button>');
  assert.equal(adapter.probe().reason, 'composer_detected');
  adapter.prepare({ run_id: 'r', prompt });
  assert.deepEqual(adapter.submit('r'), { submitted: true });
});

test('even a matching image prompt field cannot authorize any other entry URL', () => {
  for (const url of ['https://chatgpt.com/', 'https://chatgpt.com/c/chat', 'https://chatgpt.com/codex',
    'https://chatgpt.com/images?query=1', 'https://chatgpt.com/images#new', 'https://other.test/images']) {
    const { win, adapter } = fixture(url);
    assert.equal(adapter.probe({ imagesOnly: true }).available, false);
    assert.throws(() => adapter.prepare({ run_id: 'r', prompt }), /images_page_required|wrong_origin/);
    assert.equal(win.document.querySelector('textarea').value, '');
  }
});

test('a general composer, passive navigation or hidden image toggle never establishes Images intent', () => {
  const { win, adapter } = fixture();
  const form = win.document.querySelector('form');
  form.querySelector('textarea').placeholder = 'Ask anything';
  form.insertAdjacentHTML('beforeend', '<button>Create image</button><button hidden aria-pressed="true">创建图片</button>');
  assert.equal(adapter.probe({ imagesOnly: true }).reason, 'image_intent_unverified');
  assert.throws(() => adapter.prepare({ run_id: 'r', prompt }), /image_intent_unverified/);
  assert.equal(form.querySelector('textarea').value, '');
  const mode = form.querySelector('[aria-pressed]');
  mode.hidden = false;
  adapter.prepare({ run_id: 'r', prompt });
  mode.setAttribute('aria-pressed', 'false');
  assert.throws(() => adapter.submit('r'), /image_intent_unverified/);
});

test('English and Chinese image prompts support a delayed Send button', async () => {
  for (const hint of ['Describe an image...', 'Describe a new image', '描述新图片…', '描述你想生成的图片', '描述新圖像']) {
    const { win, adapter } = fixture();
    const input = win.document.querySelector('textarea');
    input.placeholder = hint;
    const send = win.document.querySelector('button');
    send.removeAttribute('data-testid');
    send.setAttribute('aria-label', '发送提示词');
    send.disabled = true;
    input.oninput = () => win.setTimeout(() => { send.disabled = false; }, 0);
    assert.equal(adapter.probe({ imagesOnly: true }).reason, 'images_composer_detected');
    adapter.prepare({ run_id: 'r', prompt });
    assert.deepEqual(await adapter.waitForSend('r'), { prepared: true, entry_url: 'https://chatgpt.com/images' });
    assert.equal(adapter.submit('r').submitted, true);
  }
});

test('a filled rich text editor can lose its placeholder but cannot switch to another prompt type', () => {
  for (const changed of [true, false]) {
    const { win, adapter } = fixture();
    win.document.querySelector('textarea').outerHTML = '<div id="prompt-textarea" contenteditable="true"><p data-placeholder="描述新图像"><br></p></div>';
    const editor = win.document.querySelector('#prompt-textarea');
    win.document.execCommand = (cmd, _, text) => {
      assert.equal(cmd, 'insertText');
      editor.firstChild.removeAttribute('data-placeholder');
      editor.firstChild.textContent = text;
      return true;
    };
    adapter.prepare({ run_id: 'r', prompt });
    if (changed) {
      editor.dataset.placeholder = 'Ask anything';
      assert.throws(() => adapter.submit('r'), /image_intent_unverified/);
    } else assert.equal(adapter.submit('r').submitted, true);
  }
});

test('no existing transcript or edited draft may be overwritten or silently closed', () => {
  const { win, adapter } = fixture();
  win.document.querySelector('main').insertAdjacentHTML('beforeend', '<article data-turn="assistant"></article>');
  assert.throws(() => adapter.prepare({ run_id: 'r', prompt }), /conversation_changed/);
  assert.equal(adapter.canClose(), false);
  win.document.querySelector('article').remove();
  assert.equal(adapter.canClose(), true);
  adapter.prepare({ run_id: 'r', prompt });
  win.document.querySelector('textarea').value = 'edited';
  assert.equal(adapter.cancel('r').canClose, false);
});

test('a localized sibling download belongs only to its assistant turn and can fire once', () => {
  const { win, adapter, response, advance } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  const message = response();
  const article = win.document.createElement('article');
  article.dataset.turn = 'assistant';
  message.replaceWith(article);
  const download = message.querySelector('button');
  article.append(message, download);
  download.setAttribute('aria-label', '下载图像');
  let clicks = 0;
  download.onclick = () => clicks++;
  assert.equal(adapter.observe('r').phase, 'generating');
  advance(1600);
  assert.equal(adapter.download('r').downloading, true);
  assert.throws(() => adapter.download('r'), /already_downloading/);
  assert.equal(clicks, 1);
});

test('an untrusted download action or ambiguous image never triggers a click', () => {
  const { win, adapter, response } = fixture();
  adapter.prepare({ run_id: 'r', prompt }); adapter.submit('r');
  const message = response();
  message.querySelector('button').outerHTML = '<a href="https://example.org/untrusted" download>Download image</a>';
  assert.throws(() => adapter.observe('r'), /image_origin_rejected/);
  const second = win.document.createElement('img');
  for (const [key, value] of Object.entries({ complete: true, naturalWidth: 512, naturalHeight: 512 })) {
    Object.defineProperty(second, key, { value });
  }
  message.append(second);
  assert.throws(() => adapter.observe('r'), /images_ambiguous/);
});
