import { IMAGES_URL } from './images.mjs';

const identity = ['run_id', 'task_id', 'base_version_id', 'prompt_sha256'];
const terminal = new Set(['completed', 'cancelled', 'failed']);
const generationPhases = new Set(['submitted', 'generating']);
export const MAX_BYTES = 32 * 1024 * 1024;
export const MAX_STYLE_REFERENCE_BYTES = 4 * 1024 * 1024;
const GENERATION_WINDOW_MS = 10 * 60 * 1000;
const STYLE_REFERENCE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}
export async function decodeStyleReference(reference) {
  if (!reference || typeof reference !== 'object' || Array.isArray(reference) ||
      Object.keys(reference).sort().join(',') !== 'base64,mime_type,sha256') throw new Error('invalid_style_reference');
  const { sha256: digest, mime_type, base64 } = reference;
  if (typeof digest !== 'string' || digest.length !== 64 || !/^[0-9a-f]{64}$/.test(digest) ||
      !STYLE_REFERENCE_MIME_TYPES.has(mime_type) || typeof base64 !== 'string' ||
      base64.length < 4 || base64.length % 4 !== 0 ||
      base64.length > Math.ceil(MAX_STYLE_REFERENCE_BYTES / 3) * 4) {
    throw new Error('invalid_style_reference');
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const decodedLength = (base64.length / 4) * 3 - padding;
  if (decodedLength < 1 || decodedLength > MAX_STYLE_REFERENCE_BYTES) throw new Error('invalid_style_reference');
  let content;
  try { content = atob(base64); } catch { throw new Error('invalid_style_reference'); }
  if (content.length !== decodedLength || btoa(content) !== base64) throw new Error('invalid_style_reference');
  const bytes = new Uint8Array(content.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = content.charCodeAt(i);
  if (await sha256(bytes) !== digest) throw new Error('reference_hash_mismatch');
  return bytes;
}
export function safeCode(error) {
  const code = error?.message;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{1,60}$/.test(code) ? code : 'adapter_failed';
}

// Build provenance from our verified run and the decoded download. Never persist
// the prompt text, conversation address or temporary image links in these records.
async function attributedImage(record, artifact, capturedAt) {
  const { mime_type, bytes_base64, sha256: image_sha256, width, height } = artifact;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime_type) || typeof bytes_base64 !== 'string' ||
      bytes_base64.length > Math.ceil(MAX_BYTES / 3) * 4) throw new Error('invalid_artifact');
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      width * height > 64_000_000) throw new Error('image_dimensions_rejected');
  const bytes = Uint8Array.from(atob(bytes_base64), c => c.charCodeAt(0));
  if (!bytes.length || bytes.length > MAX_BYTES || await sha256(bytes) !== image_sha256) throw new Error('invalid_artifact');
  const { run_id, task_id, base_version_id, prompt_sha256, entry_url } = record;
  const attribution = { provider: 'chatgpt-web-images', entry_url, run_id, task_id, base_version_id, prompt_sha256,
    image_sha256, mime_type, width, height, captured_at: new Date(capturedAt).toISOString() };
  return { type: 'artifact', run_id, task_id, base_version_id, mime_type, bytes_base64, sha256: image_sha256, attribution };
}

export class RunExecutor {
  constructor({ store, transport, emit, artifactStore, now = () => Date.now() }) {
    Object.assign(this, { store, transport, emit, artifactStore, now });
    this.queue = Promise.resolve();
    this.active = null;
    this.polling = false;
    this.cancelled = new Set();
  }
  exclusive(action) {
    const next = this.queue.then(action);
    this.queue = next.catch(() => {});
    return next;
  }
  async report(record) {
    if (record.run_id === this.active) this.polling = generationPhases.has(record.phase);
    await this.store.put(record);
    this.emitStatus(record);
    return record;
  }
  emitStatus(record) {
    const aliases = { submit_intent: 'submitting', submitted: 'generating', submission_uncertain: 'paused' };
    this.emit({ type: 'status', run_id: record.run_id, phase: aliases[record.phase] ?? record.phase,
      ...(record.phase === 'submission_uncertain' ? { detail: 'submission_uncertain' } : record.detail ? { detail: record.detail } : {}) });
  }
  async ensureGenerationDeadline(record) {
    if (Number.isFinite(record.generation_deadline_at)) return;
    // Legacy submitted records lack timing. Persist their first observation's
    // bound before contacting the page, so worker restarts never extend it.
    if (!Number.isFinite(record.submitted_at)) record.submitted_at = this.now();
    record.generation_deadline_at = record.submitted_at + GENERATION_WINDOW_MS;
    await this.store.put(record);
  }
  tick(run_id) { return this.exclusive(async () => {
    const record = await this.store.get(run_id);
    if (!record) throw new Error('unknown_run');
    // Only a run still waiting for the browser needs periodic polling. Any other
    // phase already reported its transition and waits for an explicit command.
    if (!generationPhases.has(record.phase)) {
      if (record.run_id === this.active) this.polling = false;
      return record;
    }
    await this.ensureGenerationDeadline(record);
    if (this.now() >= record.generation_deadline_at) {
      record.phase = 'paused'; record.detail = 'generation_timeout';
      return this.report(record);
    }
    try {
      const observation = await this.transport.observe(record.target, run_id);
      if (this.cancelled.has(run_id)) return record;
      if (this.now() >= record.generation_deadline_at) throw new Error('generation_timeout');
      delete record.detail;
      if (observation.phase === 'image_ready') {
        if (record.entry_url !== IMAGES_URL) throw new Error('image_intent_unverified');
        record.phase = 'downloading'; await this.report(record);
        if (this.cancelled.has(run_id)) return record;
        const artifact = await this.transport.capture(record.target, run_id, observation);
        if (this.cancelled.has(run_id)) return record;
        const message = await attributedImage(record, artifact, this.now());
        if (this.cancelled.has(run_id)) return record;
        record.attribution = message.attribution;
        await this.store.put(record);
        await this.artifactStore?.put(message);
        if (this.cancelled.has(run_id)) return record;
        record.phase = 'awaiting_import'; await this.report(record);
        if (!this.cancelled.has(run_id)) this.emit(message);
      } else { record.phase = 'generating'; await this.report(record); }
    } catch (error) {
      // A background renderer can respond late when Windows locks/occludes it.
      // Observation is read-only, so keep the original submitted run and retry.
      // Capture/submit ambiguity must never repeat a download or Send click.
      const detail = ['submitted', 'generating'].includes(record.phase) && this.now() >= record.generation_deadline_at ? 'generation_timeout' : safeCode(error);
      record.phase = detail === 'content_timeout' && ['submitted', 'generating'].includes(record.phase) ? 'generating' : 'paused';
      record.detail = detail; await this.report(record);
    }
    return record;
  }); }
  async cleanupTerminal(record) {
    // A terminal record is never replayed. Finish any tab or artifact cleanup
    // left by a stopped worker, acknowledgement or failed removal.
    if (record.target !== undefined && record.target !== null) {
      try { await this.transport.release?.(record.target, record.run_id); } catch { /* The owned task tab may already be gone or unsafe to close. */ }
    }
    try { await this.artifactStore?.remove(record.run_id); } catch { /* Retried on the next restore or acknowledgement. */ }
  }
  restore() { return this.exclusive(() => this.restoreOnce()); }
  async restoreOnce() {
    for (const snapshot of await this.store.list()) {
      // Re-read inside the exclusive interval: a tick or start that was running
      // during reconnection has already completed and its state must win.
      const record = await this.store.get(snapshot.run_id);
      if (!record) continue;
      if (terminal.has(record.phase)) {
        await this.cleanupTerminal(record);
        continue;
      }
      // These persisted in-flight phases can only be observed here when no
      // browser operation is active in this worker, i.e. after a cold start.
      if (record.phase === 'submit_intent') {
        record.phase = 'submission_uncertain'; record.detail = 'executor_restarted'; await this.store.put(record);
      } else if (record.phase === 'preparing') {
        record.phase = 'failed'; record.detail = 'executor_restarted'; await this.store.put(record);
        if (this.active === record.run_id) { this.active = null; this.polling = false; }
        await this.cleanupTerminal(record);
        continue;
      } else if (record.phase === 'downloading') {
        record.phase = await this.artifactStore?.get(record.run_id) ? 'awaiting_import' : 'paused';
        record.detail = 'capture_interrupted'; await this.store.put(record);
      }
      this.active = record.run_id;
      await this.statusOnce(record.run_id);
    }
  }
  cancel(run_id) {
    this.cancelled.add(run_id);
    return this.exclusive(async () => {
      const record = await this.store.get(run_id);
      if (!record) throw new Error('unknown_run');
      if (record.phase === 'completed') return this.report(record);
      try { await this.transport.cancel(record.target, run_id); } catch { /* The tab may already be closed. */ }
      record.phase = 'cancelled'; delete record.detail;
      if (this.active === run_id) { this.active = null; this.polling = false; }
      await this.report(record);
      await this.artifactStore?.remove(run_id);
      this.emit({ type: 'status', run_id, phase: 'cancelled', external_generation_stopped: false });
      return record;
    });
  }
  accept(run_id) { return this.exclusive(async () => {
    const record = await this.store.get(run_id);
    if (!record || !['awaiting_import', 'completed'].includes(record.phase)) throw new Error('invalid_acknowledgement');
    record.phase = 'completed';
    if (this.active === run_id) { this.active = null; this.polling = false; }
    await this.report(record);
    await this.cleanupTerminal(record);
    return record;
  }); }
  status(run_id) { return this.exclusive(() => this.statusOnce(run_id)); }
  async statusOnce(run_id) {
    const record = await this.store.get(run_id);
    if (!record) throw new Error('unknown_run');
    if (record.run_id === this.active) this.polling = generationPhases.has(record.phase);
    if (record.phase === 'awaiting_import') {
      const artifact = await this.artifactStore?.get(run_id);
      if (record.entry_url !== IMAGES_URL || !record.attribution || !artifact?.attribution ||
          artifact.sha256 !== record.attribution.image_sha256 || artifact.run_id !== run_id ||
          Object.keys(record.attribution).some(key => record.attribution[key] !== artifact.attribution[key])) {
        record.phase = 'paused';
        record.detail = 'artifact_unverified';
        return this.report(record);
      }
      this.emitStatus(record);
      if (!this.cancelled.has(run_id)) this.emit(artifact);
    } else {
      this.emitStatus(record);
    }
    return record;
  }
  start(run) { return this.exclusive(() => this.startOnce(run)); }
  async startOnce(run) {
    for (const key of identity.slice(0, 3)) {
      if (typeof run?.[key] !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(run[key])) throw new Error('invalid_run');
    }
    if (typeof run.prompt !== 'string' || !run.prompt.trim() || new TextEncoder().encode(run.prompt).length > 256 * 1024) throw new Error('invalid_prompt');
    if (await sha256(new TextEncoder().encode(run.prompt)) !== run.prompt_sha256) throw new Error('prompt_hash_mismatch');
    const old = await this.store.get(run.run_id);
    let reference_sha256;
    if (old) {
      if (identity.some(key => old[key] !== run[key])) throw new Error('run_conflict');
      if (old.reference_sha256 !== (run.style_reference?.sha256 ?? run.reference_sha256)) throw new Error('reference_changed');
    }
    if (run.style_reference !== undefined) {
      await decodeStyleReference(run.style_reference);
      reference_sha256 = run.style_reference.sha256;
      if (run.reference_sha256 !== reference_sha256) throw new Error('reference_hash_mismatch');
    } else if (run.reference_sha256 !== undefined) throw new Error('invalid_style_reference');
    if (old) {
      if (old.reference_sha256 !== reference_sha256) throw new Error('reference_changed');
      // A process can die between recording intent and observing the click. Never replay it.
      if (['preparing', 'submit_intent'].includes(old.phase)) {
        old.phase = old.phase === 'submit_intent' ? 'submission_uncertain' : 'failed';
        old.detail = 'executor_restarted';
      }
      if (!terminal.has(old.phase)) this.active = old.run_id;
      return this.report(old);
    }
    const persistedActive = (await this.store.list?.() ?? []).find(r => !terminal.has(r.phase));
    if (this.active || persistedActive) throw new Error('run_active');
    this.active = run.run_id;
    this.polling = false;
    const record = Object.fromEntries(identity.map(key => [key, run[key]]));
    if (reference_sha256 !== undefined) record.reference_sha256 = reference_sha256;
    record.phase = 'preparing';
    await this.report(record);
    try {
      const prepared = await this.transport.prepare(run);
      if (prepared?.entry_url !== IMAGES_URL) throw new Error('image_intent_unverified');
      if (reference_sha256 !== undefined && prepared?.reference_sha256 !== reference_sha256) throw new Error('reference_upload_unverified');
      record.entry_url = IMAGES_URL;
      record.target = prepared.target;
      if (this.cancelled.has(run.run_id)) throw new Error('cancelled');
      record.phase = 'submit_intent';
      // Store the attempt's timestamp with intent before the only Send click.
      // It survives a lost reply, reconnection and service-worker replacement.
      record.submitted_at = this.now();
      record.generation_deadline_at = record.submitted_at + GENERATION_WINDOW_MS;
      await this.report(record);
      if (this.cancelled.has(run.run_id)) throw new Error('cancelled');
      await this.transport.submit(record.target, run);
      record.phase = 'submitted';
      delete record.detail;
      if (this.cancelled.has(run.run_id)) record.phase = 'cancelled';
    } catch (error) {
      record.detail = safeCode(error);
      record.phase = this.cancelled.has(run.run_id) ? 'cancelled' : record.phase === 'submit_intent' ? 'submission_uncertain' : 'failed';
    }
    if (terminal.has(record.phase)) { this.active = null; this.polling = false; }
    return this.report(record);
  }
}
