import { RunExecutor, safeCode } from './executor.mjs';
import { BrowserTransport } from './browser-transport.mjs';
import { CompanionConnection, validateConnection } from './connection.mjs';
import { artifactStore, runStore } from './persistence.mjs';

export function createBackground(browser, options = {}) {
  const {
    WebSocket,
    store = runStore(browser.storage.local),
    transport = new BrowserTransport(browser),
    artifacts = artifactStore,
    scheduleInterval = setInterval,
    clearScheduledInterval = clearInterval,
    scheduleTimeout = setTimeout,
    clearScheduledTimeout = clearTimeout,
    now
  } = options;
  let connection, reconnect, connecting = false, ticking = false, probing = false;
  const emit = message => connection?.send(message);
  const executor = new RunExecutor({ store, transport, artifactStore: artifacts, emit,
    ...(now ? { now } : {}) });
  const state = (phase, reason = null) => browser.storage.local.set({ connection_status: { phase, reason } });
  async function probe() {
    if (probing) return;
    probing = true;
    try { emit({ type: 'probe', ...await transport.probe() }); }
    finally { probing = false; }
  }
  async function restore() {
    await executor.restore();
    await probe();
  }
  async function command(message) {
    try {
      switch (message.type) {
        case 'start': await executor.start(message.run); break;
        case 'status': await executor.status(message.run_id); break;
        case 'cancel': await executor.cancel(message.run_id); break;
        case 'artifact_accepted': await executor.accept(message.run_id); break;
        case 'probe': await probe(); break;
      }
    } catch (error) {
      const run_id = message.run?.run_id ?? message.run_id;
      if (typeof run_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(run_id)) emit({ type: 'status', run_id, phase: 'failed', detail: safeCode(error) });
    }
  }
  async function connect() {
    if (connecting || [0, 1].includes(connection?.socket.readyState)) return;
    connecting = true;
    try {
      const { companion_config } = await browser.storage.local.get('companion_config');
      if (!companion_config) { await state('unpaired'); return; }
      validateConnection(companion_config);
      await state('connecting');
      connection = new CompanionConnection(companion_config, {
        ...(WebSocket ? { WebSocket } : {}),
        onCommand: command,
        onAuthenticated: async () => { await state('connected'); await restore(); },
        onDisconnected: () => { void state('disconnected'); clearScheduledTimeout(reconnect); reconnect = scheduleTimeout(connect, 3000); },
        onError: reason => { void state('error', reason); }
      });
    } catch (error) { await state('error', safeCode(error)); }
    finally { connecting = false; }
  }
  async function tick() {
    // Only runs waiting on the browser page keep polling. Paused, uncertain and
    // awaiting-import phases already reported their transition and stay silent
    // until an explicit command or reconnection asks for them again.
    if (ticking || !connection?.authenticated || !executor.active || !executor.polling) return false;
    ticking = true;
    try { await executor.tick(executor.active); return true; }
    catch { return false; /* Each run exposes bounded status through its executor. */ }
    finally { ticking = false; }
  }
  const onMessage = (message, sender, reply) => {
    if (sender.id !== browser.runtime.id || sender.url !== browser.runtime.getURL('options.html') || message?.type !== 'configure') return false;
    (async () => {
      const config = validateConnection(message.config);
      await browser.storage.local.set({ companion_config: config });
      if (connection) { connection.socket.onclose = null; connection.close(); }
      clearScheduledTimeout(reconnect); await connect(); reply({ ok: true });
    })().catch(error => reply({ ok: false, error: safeCode(error) }));
    return true;
  };
  browser.runtime.onMessage.addListener(onMessage);
  const tickTimer = scheduleInterval(() => { void tick(); }, 1000);
  // Heartbeats must not wait for a throttled/frozen content page to answer probe.
  // Chrome 116+ resets the worker's 30-second idle timer on WebSocket traffic.
  const heartbeatTimer = scheduleInterval(() => {
    connection?.keepAlive();
    if (connection?.authenticated) void probe();
  }, 20000);
  const reconnectAlarm = 'entwurf-companion-reconnect';
  const onAlarm = alarm => { if (alarm.name === reconnectAlarm) void connect(); };
  browser.alarms.onAlarm.addListener(onAlarm);
  // Alarms wake a stopped/disconnected worker even when its JS timers died. One
  // minute is supported by the minimum Chrome 116; 30 seconds requires Chrome 120.
  void (async () => {
    if (!await browser.alarms.get(reconnectAlarm)) await browser.alarms.create(reconnectAlarm, { periodInMinutes: 1 });
  })();
  const onStartup = () => { void connect(); };
  const onInstalled = () => { void connect(); };
  browser.runtime.onStartup.addListener(onStartup);
  browser.runtime.onInstalled.addListener(onInstalled);
  void connect();
  return { executor, connect, restore, command, probe, tick, stop() {
    clearScheduledInterval(tickTimer);
    clearScheduledInterval(heartbeatTimer);
    clearScheduledTimeout(reconnect);
    browser.runtime.onMessage.removeListener?.(onMessage);
    browser.runtime.onStartup.removeListener?.(onStartup);
    browser.runtime.onInstalled.removeListener?.(onInstalled);
    browser.alarms.onAlarm.removeListener?.(onAlarm);
    if (connection) { connection.socket.onclose = null; connection.close(); }
  } };
}

if (typeof chrome !== 'undefined' && chrome.runtime?.id) createBackground(chrome);
