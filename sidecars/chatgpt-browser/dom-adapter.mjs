import { IMAGES_URL, isImagesUrl, isResultUrl } from './images.mjs';
import { cleanComposer, checkComposer } from './reference.mjs';
import { allowedImageUrl } from './artifacts.mjs';

const editorSelector = 'textarea#prompt-textarea, textarea[data-id="root"], #prompt-textarea[contenteditable="true"], [contenteditable="true"][role="textbox"]';
const sendSelector = ['button[data-testid="send-button"]',
  ...['Send prompt', 'Send message', 'Send', '发送提示', '发送提示词', '发送消息', '发送', '傳送提示', '傳送訊息', '傳送']
    .map(text => `button[aria-label="${text}"]`)].join(',');
const stopSelector = 'button[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label="停止生成"], button[aria-label="停止流式传输"]';
const imageIntent = [
  /^describe (?:a new |an |the )image(?: you (?:want|would like) to create| to create)?$/i,
  /^(?:create|generate) (?:an? |a new )?image$/i,
  /^描述(?:一张|一張|一幅|一个|一個|你想(?:要|生成|创建|建立)的)?(?:新的?)?(?:图片|图像|圖像|圖片)$/u,
  /^(?:创建|生成|建立)(?:一张|一張|一幅)?(?:新的?)?(?:图片|图像|圖像|圖片)$/u
];
const cleanLabel = text => (text ?? '').trim().replace(/[.。…]+$/u, '').trim();
const imageLabel = text => imageIntent.some(pattern => pattern.test(cleanLabel(text)));
const labelOf = element => element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent || '';
const disabled = element => element.disabled || element.readOnly || element.getAttribute('aria-disabled') === 'true';
const scopeFor = editor => editor.closest('form, [data-testid="composer"], [data-testid="composer-container"]') ?? editor.parentElement;
const loginLabels = ['Log in', 'Sign in', 'Sign up', 'Sign up for free', '登录', '注册', '免费注册', '登入', '註冊', '免費註冊'];
const loginSelector = ['[data-testid="login-button"]', '[data-testid="signup-button"]',
  ...loginLabels.flatMap(label => ['button', 'a', '[role="button"]'].map(tag => `${tag}[aria-label="${label}"]`))].join(',');
const loginTextXPath = `//*[self::button or self::a or @role="button"][not(@aria-label) and (${loginLabels.map(label => `normalize-space(.)="${label}"`).join(' or ')})]`;
const normalize = text => text.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ');
export class ChatGptPage {
  constructor(window, { now = () => Date.now() } = {}) {
    this.window = window; this.document = window.document; this.now = now; this.run = null;
  }
  visible(element) {
    if (!element.isConnected || element.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = this.window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  }
  one(selector, root = this.document) {
    const elements = [...root.querySelectorAll(selector)].filter(e => this.visible(e));
    if (elements.length !== 1) throw new Error(elements.length ? 'controls_ambiguous' : 'controls_unavailable');
    return elements[0];
  }
  assertOrigin() {
    if (this.window.location.origin !== 'https://chatgpt.com') throw new Error('wrong_origin');
  }
  assertNoLoginControls() {
    const controls = [...this.document.querySelectorAll(loginSelector)];
    // Match only fixed auth-control labels, without collecting account or chat text.
    const matches = this.document.evaluate(loginTextXPath, this.document, null, this.window.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < matches.snapshotLength; i++) controls.push(matches.snapshotItem(i));
    if (controls.some(control => this.visible(control))) throw new Error('login_required');
  }
  imageEditor(bound = null) {
    this.assertOrigin();
    if (!isImagesUrl(this.window.location.href)) throw new Error('images_page_required');
    this.assertNoLoginControls();
    if (this.document.querySelector('[data-message-author-role="user"], [data-message-author-role="assistant"], [data-turn="user"], [data-turn="assistant"]')) {
      throw new Error('conversation_changed');
    }
    const editor = this.one(editorSelector);
    const scope = scopeFor(editor);
    if (disabled(editor)) throw new Error('controls_unavailable');
    if (bound && (editor !== bound.editor || scope !== bound.scope)) throw new Error('composer_changed');
    const labels = [editor.getAttribute('placeholder'), editor.getAttribute('aria-placeholder'), editor.getAttribute('data-placeholder'),
      ...[...editor.querySelectorAll('[data-placeholder]')].map(node => node.getAttribute('data-placeholder'))].filter(Boolean);
    const ariaLabel = editor.getAttribute('aria-label');
    const selectedMode = [...(scope?.querySelectorAll('[aria-pressed="true"],[aria-checked="true"],[data-state="on"],[data-state="checked"]') ?? [])]
      .some(node => this.visible(node) && !disabled(node) && imageLabel(labelOf(node)));
    // The rich editor drops its placeholder when filled. Only carry this evidence
    // across typing on the same editor, form and entry URL, with no replacement hint.
    const placeholder = labels.some(imageLabel);
    const filled = bound?.placeholder && !labels.length && ariaLabel === bound.ariaLabel && this.text(editor) === bound.prompt;
    if (!placeholder && !filled && !selectedMode && !imageLabel(ariaLabel)) throw new Error('image_intent_unverified');
    return { editor, scope, placeholder, ariaLabel };
  }
  probe({ imagesOnly = false } = {}) {
    try {
      if (imagesOnly) {
        this.imageEditor();
        return { available: true, origin: 'https://chatgpt.com', adapter: 'chatgpt-browser', reason: 'images_composer_detected' };
      }
      this.assertOrigin(); this.assertNoLoginControls(); this.one(editorSelector);
      return { available: true, origin: 'https://chatgpt.com', adapter: 'chatgpt-browser', reason: 'composer_detected' };
    } catch (error) { return { available: false, adapter: 'chatgpt-browser', reason: error.message }; }
  }
  text(editor) {
    if (editor.tagName === 'TEXTAREA') return normalize(editor.value);
    const children = [...editor.childNodes];
    if (children.length && children.every(node => node.tagName === 'P')) {
      return normalize(children.map(p => p.textContent ? (p.innerText ?? p.textContent) : '').join('\n'));
    }
    return normalize(editor.innerText ?? editor.textContent ?? '');
  }
  prepare({ run_id, prompt }) {
    if (this.run) throw new Error('run_active');
    const evidence = this.imageEditor();
    const { editor } = evidence;
    if (this.text(editor) || !cleanComposer(this, evidence.scope)) throw new Error('composer_not_empty');
    editor.focus();
    this.imageEditor(evidence);
    if (this.text(editor) || !cleanComposer(this, evidence.scope)) throw new Error('composer_not_empty');
    if (editor.tagName === 'TEXTAREA') {
      Object.getOwnPropertyDescriptor(this.window.HTMLTextAreaElement.prototype, 'value').set.call(editor, prompt);
      editor.dispatchEvent(new this.window.Event('input', { bubbles: true }));
    } else {
      const selection = this.window.getSelection();
      const range = this.document.createRange(); range.selectNodeContents(editor);
      selection.removeAllRanges(); selection.addRange(range);
      if (!this.document.execCommand?.('insertText', false, prompt)) throw new Error('input_unavailable');
      editor.dispatchEvent(new this.window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
    }
    if (this.text(editor) !== normalize(prompt)) throw new Error('input_verification_failed');
    this.run = { run_id, prompt: normalize(prompt), ...evidence,
      entry: this.window.location.href, submitted: false, response: null, stable: null };
    return { prepared: true };
  }
  requireRun(run_id) {
    this.assertOrigin();
    if (!this.run || this.run.run_id !== run_id) throw new Error('unknown_run');
    return this.run;
  }
  sendFor(run_id) {
    const run = this.requireRun(run_id);
    if (run.submitted) throw new Error('already_submitted');
    if (this.window.location.href !== run.entry) throw new Error('conversation_changed');
    this.imageEditor(run);
    if (this.text(run.editor) !== run.prompt) throw new Error('composer_changed');
    checkComposer(this, run);
    const send = this.one(sendSelector, run.scope);
    if (disabled(send)) throw new Error('submit_unavailable');
    return send;
  }
  async waitForSend(run_id) {
    // Only readiness checks retry. Writing and sending each happen once.
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        this.sendFor(run_id);
        return { prepared: true, entry_url: IMAGES_URL };
      } catch (error) {
        if (!['controls_unavailable', 'submit_unavailable'].includes(error.message)) throw error;
        await new Promise(resolve => this.window.setTimeout(resolve, 120));
      }
    }
    throw new Error('submit_unavailable');
  }
  submit(run_id) {
    const send = this.sendFor(run_id);
    const run = this.requireRun(run_id);
    run.submitted = true; run.started = this.now();
    run.attachment?.release();
    delete run.attachment;
    send.click();
    return { submitted: true };
  }
  checkConversation(run) {
    const url = this.window.location.href;
    if (url !== (run.resultUrl ?? run.entry)) {
      if (run.resultUrl || !isResultUrl(url)) throw new Error('conversation_changed');
      run.resultUrl = url;
    }
    const users = this.turns('user');
    if (users.length > 1) throw new Error('conversation_changed');
    const user = users[0];
    if (run.user && run.user !== user) throw new Error('conversation_changed');
    if (!user) return false;
    // Inspect only this new turn, never prior conversation text. A route change
    // alone cannot bind an existing conversation's image to this submission.
    const body = user.querySelector('.whitespace-pre-wrap') ?? user;
    if (normalize(body.innerText ?? body.textContent ?? '') !== run.prompt) throw new Error('submitted_prompt_mismatch');
    run.user = user;
    return true;
  }
  turns(role) {
    const messages = this.document.querySelectorAll(`[data-message-author-role="${role}"]`);
    return messages.length ? messages : this.document.querySelectorAll(`[data-turn="${role}"]`);
  }
  downloadButton(response) {
    const buttons = [...response.querySelectorAll('button,a[download]')].filter(button => {
      const label = labelOf(button).trim();
      return this.visible(button) && (/^(?:download(?: original)?(?: image)?|save image|(?:下载|保存)(?:图片|图像|原图)?|(?:下載|儲存)(?:圖片|圖像|原圖)?)$/i.test(label) || button.hasAttribute('download'));
    });
    if (buttons.length > 1) throw new Error('images_ambiguous');
    return buttons[0];
  }
  observe(run_id) {
    const run = this.requireRun(run_id);
    if (!run.submitted) throw new Error('not_submitted');
    if (this.now() - run.started > 10 * 60 * 1000) throw new Error('generation_timeout');
    if (!this.checkConversation(run)) return { phase: 'generating' };
    const responses = this.turns('assistant');
    if (responses.length > 1) throw new Error('response_changed');
    if (!run.response) run.response = responses[0] ?? null;
    if (!run.response) return { phase: 'generating' };
    const output = run.response.closest('[data-turn="assistant"], article[data-testid^="conversation-turn-"]') ?? run.response;
    if (run.response !== responses[0] || output.contains(run.user) || !(run.user.compareDocumentPosition(output) & this.window.Node.DOCUMENT_POSITION_FOLLOWING)) throw new Error('response_changed');
    if ([...this.document.querySelectorAll(stopSelector)].some(e => this.visible(e)) || output.matches('[aria-busy="true"]') || output.querySelector('[aria-busy="true"]')) {
      run.stable = null; return { phase: 'generating' };
    }
    const images = [...output.querySelectorAll('img')].filter(img => this.visible(img) && img.complete && img.naturalWidth >= 128 && img.naturalHeight >= 128);
    if (images.length > 1) throw new Error('images_ambiguous');
    const image = images[0], button = this.downloadButton(output);
    if (!image || !button || disabled(button)) { run.stable = null; return { phase: 'generating' }; }
    if (image.naturalWidth * image.naturalHeight > 64_000_000) throw new Error('image_too_large');
    const downloadUrl = button.tagName === 'A' && button.hasAttribute('download') ? button.href : null;
    if (downloadUrl !== null && !allowedImageUrl(downloadUrl)) throw new Error('image_origin_rejected');
    const fingerprint = `${image.currentSrc || image.src}|${image.naturalWidth}|${image.naturalHeight}|${downloadUrl}`;
    if (run.stable?.fingerprint !== fingerprint || run.stable.image !== image || run.stable.button !== button) {
      run.stable = { fingerprint, image, button, since: this.now() };
    }
    if (this.now() - run.stable.since < 1500) return { phase: 'generating' };
    return { phase: 'image_ready', conversation_url: this.window.location.href,
      download_url: downloadUrl };
  }
  download(run_id) {
    if (this.observe(run_id).phase !== 'image_ready') throw new Error('image_not_ready');
    const run = this.requireRun(run_id);
    if (run.downloadClicked) throw new Error('already_downloading');
    run.downloadClicked = true;
    run.stable.button.click();
    return { downloading: true };
  }
  canClose() {
    if (this.run || !isImagesUrl(this.window.location.href)) return false;
    return !this.document.querySelector('[data-message-author-role],[data-turn]') &&
      ![...this.document.querySelectorAll(editorSelector)].some(editor => this.text(editor) || !cleanComposer(this, scopeFor(editor)));
  }
  cancel(run_id) {
    const run = this.requireRun(run_id);
    const current = [...this.document.querySelectorAll(editorSelector)];
    // An interrupted upload may have left a draft. Keep it for review.
    const canClose = !run.attachment && this.window.location.href === (run.resultUrl ?? run.entry) &&
      current.every(editor => !this.text(editor) || (!run.submitted && editor === run.editor && this.text(editor) === run.prompt));
    run.attachment?.release();
    this.run = null;
    return { cancelled: true, canClose, external_generation_stopped: false };
  }
}
