import { captureDownload } from './download-capture.mjs';
import { captureOriginal } from './artifacts.mjs';
import { IMAGES_URL, isImagesUrl, isResultUrl } from './images.mjs';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export class BrowserTransport {
  constructor(browser, { rpcTimeoutMs = 15000, probeTimeoutMs = 2000, captureTimeoutMs = 60000 } = {}) {
    Object.assign(this, { browser, rpcTimeoutMs, probeTimeoutMs, captureTimeoutMs });
    this.prepared = new Map();
  }
  async call(tabId, type, args = {}) {
    const timeoutMs = type === 'probe' ? this.probeTimeoutMs : type === 'capture' ? this.captureTimeoutMs : this.rpcTimeoutMs;
    const deadline = type === 'prepare' && args.run?.style_reference ? Math.max(50_000, timeoutMs) : timeoutMs;
    let timer;
    let reply;
    try {
      reply = await Promise.race([
        this.browser.tabs.sendMessage(tabId, { scope: 'entwurf-chatgpt', type, ...args }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('content_timeout')), deadline); })
      ]);
    } finally { clearTimeout(timer); }
    if (!reply?.ok) throw new Error(reply?.error || 'content_unavailable');
    return reply.result;
  }
  async probe(existing) {
    const tabs = await this.browser.tabs.query({ url: 'https://chatgpt.com/*' });
    for (const tab of tabs) existing?.add(tab.id);
    let loginRequired = false, responseDelayed = false;
    for (const tab of tabs) {
      try {
        const report = await this.call(tab.id, 'probe');
        if (report.available) return report;
        if (report.reason === 'login_required') loginRequired = true;
      } catch (error) {
        if (error?.message === 'content_timeout') responseDelayed = true;
        // An existing tab may predate installation or be frozen while locked.
      }
    }
    // Availability permits preparation, not an assertion about authentication.
    // A new owned page must verify its live login controls and composer before
    // submission. Never require a frozen user's tab to be activated or reloaded.
    if (!loginRequired && responseDelayed) return { available: true, adapter: 'chatgpt-browser', origin: 'https://chatgpt.com', reason: 'existing_session_requires_verification' };
    return { available: false, adapter: 'chatgpt-browser', reason: loginRequired ? 'login_required' : tabs.length ? 'reload_chatgpt_tab' : 'open_existing_chatgpt_session' };
  }
  async prepare(run) {
    const existing = new Set();
    const report = await this.probe(existing);
    if (report.reason === 'login_required') throw new Error('login_required');
    if (report.reason === 'open_existing_chatgpt_session') throw new Error('existing_session_unavailable');
    // Keep the task tab active without taking OS focus. Windows occlusion still
    // backgrounds this page on lock; the content adapter holds a scoped Web Lock
    // during the run to protect its background work from automatic freezing.
    const taskWindow = await this.browser.windows.create({ url: IMAGES_URL, focused: false });
    const windowId = taskWindow?.id;
    const createdTabs = taskWindow?.tabs;
    if (!Number.isInteger(windowId) || createdTabs?.length !== 1 || !Number.isInteger(createdTabs[0].id)) {
      throw new Error('background_window_unavailable');
    }
    const tabs = await this.browser.tabs.query({ windowId });
    const tab = tabs[0];
    if (tabs.length !== 1 || !tab.active || !Number.isInteger(tab.id) || tab.windowId !== windowId ||
        existing.has(tab.id) || createdTabs[0].id !== tab.id) {
      throw new Error('background_window_unavailable');
    }
    let untouched = true;
    try {
      await this.browser.tabs.update(tab.id, { autoDiscardable: false });
      const deadline = Date.now() + 30_000;
      let reason = 'composer_timeout';
      for (let attempt = 0; attempt < 100; attempt++) {
        if (Date.now() >= deadline) break;
        const current = await this.ownedTab(tab.id, windowId);
        if (!current.url || current.url === 'about:blank' || current.pendingUrl) { await delay(200); continue; }
        if (!isImagesUrl(current.url)) throw new Error('images_page_required');
        let ready;
        try { ready = await this.call(tab.id, 'probe', { imagesOnly: true }); } catch { /* Only readiness checks retry. */ }
        if (ready?.reason === 'login_required') throw new Error('login_required');
        if (ready?.reason === 'conversation_changed' || ready?.reason === 'images_page_required') throw new Error(ready.reason);
        if (ready?.reason === 'image_intent_unverified') reason = ready.reason;
        if (ready?.available) {
          if (ready.reason !== 'images_composer_detected') throw new Error('image_intent_unverified');
          untouched = false;
          const result = await this.call(tab.id, 'prepare', { run });
          if (result?.prepared !== true || result.entry_url !== IMAGES_URL) throw new Error('image_intent_unverified');
          if (run.reference_sha256 !== result.reference_sha256) throw new Error('reference_upload_unverified');
          this.prepared.set(run.run_id, { tabId: tab.id, windowId });
          return { target: tab.id, entry_url: IMAGES_URL,
            ...(result.reference_sha256 ? { reference_sha256: result.reference_sha256 } : {}) };
        }
        await delay(200);
      }
      throw new Error(reason);
    } finally {
      // Never remove a whole window. A user may have moved a tab here, navigated
      // elsewhere, or started editing while the Images page was loading.
      if (untouched) try {
        const current = await this.ownedTab(tab.id, windowId);
        if (isImagesUrl(current.url) && !current.pendingUrl && await this.call(tab.id, 'canClose') === true) {
          await this.browser.tabs.remove(tab.id);
        }
      } catch { /* Leave an unverified tab alone. */ }
    }
  }
  async ownedTab(tabId, windowId) {
    const current = await this.browser.tabs.get(tabId);
    if (current.id !== tabId || current.windowId !== windowId || !current.active ||
        (current.pendingUrl && !isImagesUrl(current.pendingUrl))) throw new Error('conversation_changed');
    return current;
  }
  async submit(tabId, run) {
    const owned = this.prepared.get(run.run_id);
    if (!owned || tabId !== owned.tabId) throw new Error('unknown_run');
    this.prepared.delete(run.run_id);
    const current = await this.ownedTab(tabId, owned.windowId);
    if (!isImagesUrl(current.url) || current.pendingUrl) throw new Error('conversation_changed');
    const result = await this.call(tabId, 'submit', { run_id: run.run_id });
    if (result?.submitted !== true) throw new Error('submission_uncertain');
    return result;
  }
  observe(tabId, run_id) { return this.call(tabId, 'observe', { run_id }); }
  async closeOwned(tabId, run_id) {
    // The content adapter validates the bound run before we remove anything.
    // Therefore a stale/reused tab id can never close an unrelated user tab.
    this.prepared.delete(run_id);
    const result = await this.call(tabId, 'cancel', { run_id });
    if (result?.cancelled === true && result.canClose === true) await this.browser.tabs.remove(tabId);
    return result;
  }
  cancel(tabId, run_id) { return this.closeOwned(tabId, run_id); }
  release(tabId, run_id) { return this.closeOwned(tabId, run_id); }
  capture(tabId, run_id, observation) {
    if (!isImagesUrl(observation.conversation_url) && !isResultUrl(observation.conversation_url)) throw new Error('conversation_changed');
    return captureDownload(this.browser.downloads, observation.conversation_url,
      () => this.call(tabId, 'download', { run_id }),
      url => url.startsWith('blob:') || new URL(url).origin === 'https://chatgpt.com'
        ? this.call(tabId, 'capture', { run_id, url }) : captureOriginal(url),
      { expectedUrl: observation.download_url, tabId });
  }
}
