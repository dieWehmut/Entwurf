import { allowedImageUrl } from './artifacts.mjs';
import { isImagesUrl, isResultUrl } from './images.mjs';
export async function captureDownload(downloads, conversationUrl, click, read, { settleMs = 750, timeoutMs = 60000, expectedUrl = null, tabId } = {}) {
  const conversation = new URL(conversationUrl);
  if (conversation.origin !== 'https://chatgpt.com') throw new Error('wrong_origin');
  if (!isImagesUrl(conversationUrl) && !isResultUrl(conversationUrl)) throw new Error('conversation_changed');
  if (expectedUrl !== null && !allowedImageUrl(expectedUrl)) throw new Error('image_origin_rejected');
  let settle, deadline, listener;
  const pending = new Map();
  try {
    return await new Promise((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('download_timeout')), timeoutMs);
      let clickStarted = false;
      listener = item => {
        if (!clickStarted || (Number.isInteger(tabId) && Number.isInteger(item.tabId) && item.tabId !== tabId)) return;
        let referrer;
        try { referrer = new URL(item.referrer); } catch { /* Blob downloads may omit referrer. */ }
        const exactLink = expectedUrl && item.url === expectedUrl;
        // A gallery referrer alone can also name the user's own Images tab.
        const sameTab = Number.isInteger(tabId) && item.tabId === tabId;
        const sameConversation = referrer?.origin === conversation.origin && referrer?.pathname === conversation.pathname &&
          (isResultUrl(conversationUrl) || sameTab);
        if (!(expectedUrl ? exactLink : sameConversation) || pending.has(item.id)) return;
        const url = item.finalUrl || item.url;
        if (!allowedImageUrl(url)) { reject(new Error('image_origin_rejected')); return; }
        // Start consuming a short-lived browser blob immediately. No local download paths are read.
        if (pending.size) { reject(new Error('download_ambiguous')); return; }
        const bytes = Promise.resolve().then(() => read(url));
        const outcome = bytes.then(value => ({ value }), error => ({ error }));
        pending.set(item.id, outcome);
        settle = setTimeout(async () => {
          const result = await outcome;
          try { await clickResult; } catch (error) { reject(error); return; }
          if (result.error) reject(result.error); else resolve(result.value);
        }, settleMs);
      };
      downloads.onCreated.addListener(listener);
      const clickResult = Promise.resolve().then(() => { clickStarted = true; return click(); });
      clickResult.catch(reject);
    });
  } finally {
    clearTimeout(settle); clearTimeout(deadline);
    if (listener) downloads.onCreated.removeListener(listener);
  }
}
