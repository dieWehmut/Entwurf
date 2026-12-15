// An isolated content world: no cookies, auth tokens, account text or conversation history is exported.
(async () => {
  const { ChatGptPage } = await import(chrome.runtime.getURL('dom-adapter.mjs'));
  const { captureOriginal } = await import(chrome.runtime.getURL('artifacts.mjs'));
  const { BackgroundWork } = await import(chrome.runtime.getURL('background-work.mjs'));
  const { attachReference } = await import(chrome.runtime.getURL('reference.mjs'));
  const page = new ChatGptPage(window);
  const backgroundWork = new BackgroundWork(window.navigator.locks);
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || message?.scope !== 'entwurf-chatgpt') return false;
    const operation = async () => {
      switch (message.type) {
        case 'probe': return page.probe({ imagesOnly: message.imagesOnly === true });
        case 'canClose': return page.canClose();
        case 'prepare':
          await backgroundWork.acquire(message.run?.run_id);
          try {
            page.prepare(message.run);
            const reference = message.run.style_reference ? await attachReference(page, message.run) : null;
            const prepared = await page.waitForSend(message.run.run_id);
            return reference ? { ...prepared, reference_sha256: reference } : prepared;
          }
          catch (error) {
            page.run?.attachment?.release();
            backgroundWork.release(message.run?.run_id);
            throw error;
          }
        case 'submit': return page.submit(message.run_id);
        case 'observe': return page.observe(message.run_id);
        case 'download': return page.download(message.run_id);
        case 'cancel': {
          const result = page.cancel(message.run_id);
          backgroundWork.release(message.run_id);
          return result;
        }
        case 'capture':
          page.requireRun(message.run_id);
          if (!page.run.downloadClicked) throw new Error('download_not_started');
          return captureOriginal(message.url);
        default: throw new Error('unknown_operation');
      }
    };
    operation().then(result => reply({ ok: true, result }), error => reply({ ok: false,
      error: /^[a-z][a-z0-9_]{1,60}$/.test(error.message) ? error.message : 'adapter_failed' }));
    return true;
  });
})();
