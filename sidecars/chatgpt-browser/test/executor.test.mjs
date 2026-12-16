import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MAX_STYLE_REFERENCE_BYTES, RunExecutor, decodeStyleReference } from '../executor.mjs';

const prompt = 'Generate a blue circle.';
const request = { run_id: 'run-1', task_id: 'task-1', base_version_id: 'version-1', prompt,
  prompt_sha256: createHash('sha256').update(prompt).digest('hex') };
const referenceBytes = Buffer.from('reference-image!');
const referenceSha256 = createHash('sha256').update(referenceBytes).digest('hex');
const styleReference = { sha256: referenceSha256, mime_type: 'image/png', base64: referenceBytes.toString('base64') };
const referenceRequest = { ...request, reference_sha256: referenceSha256, style_reference: styleReference };
function harness(records = new Map(), failure = null, options = {}) {
  const events = [], actions = [];
  const transport = {
    async prepare(run) { actions.push(['prepare', run.run_id]); return { target: 7, entry_url: 'https://chatgpt.com/images' }; },
    async submit(target, run) {
      assert.equal(records.get(run.run_id).phase, 'submit_intent');
      actions.push(['submit', target]);
      if (failure) throw new Error(failure);
    },
    async observe() { return { phase: 'generating' }; },
    async cancel() { actions.push(['cancel']); },
    async release(target, run_id) { actions.push(['release', target, run_id]); }
  };
  const store = { async get(id) { return structuredClone(records.get(id)); },
    async put(record) { records.set(record.run_id, structuredClone(record)); } };
  return { executor: new RunExecutor({ store, transport, emit: e => events.push(e), ...options }), records, events, actions };
}

test('submission intent survives a lost response and prevents replay after executor restart', async () => {
  const h = harness(new Map(), 'connection_lost');
  await h.executor.start(request);
  assert.equal(h.records.get('run-1').phase, 'submission_uncertain');
  const reopened = harness(h.records);
  await reopened.executor.start(request);
  assert.equal(reopened.actions.length, 0);
  assert.equal(reopened.events.at(-1).phase, 'paused');
  assert.equal(reopened.events.at(-1).detail, 'submission_uncertain');
});

test('a reused run id cannot submit a changed prompt or task', async () => {
  const h = harness();
  await h.executor.start(request);
  await assert.rejects(h.executor.start({ ...request, task_id: 'another-task' }), /run_conflict/);
  assert.equal(h.actions.filter(a => a[0] === 'submit').length, 1);
});

test('prompt hash mismatch is rejected before changing the browser', async () => {
  const h = harness();
  await assert.rejects(h.executor.start({ ...request, prompt: 'Different prompt' }), /prompt_hash_mismatch/);
  assert.equal(h.actions.length, 0);
});

test('concurrent runs cannot share the active browser target', async () => {
  const h = harness();
  await h.executor.start(request);
  await assert.rejects(h.executor.start({ ...request, run_id: 'run-2' }), /run_active/);
});

test('artifact is emitted once and completion requires database acknowledgement', async () => {
  const h = harness();
  h.executor.transport.observe = async () => ({ phase: 'image_ready' });
  h.executor.transport.capture = async () => ({ mime_type: 'image/png', width: 512, height: 768, bytes_base64: 'aW1hZ2U=',
    sha256: createHash('sha256').update('image').digest('hex') });
  await h.executor.start(request);
  await h.executor.tick('run-1');
  await h.executor.tick('run-1');
  assert.equal(h.records.get('run-1').phase, 'awaiting_import');
  assert.equal(h.events.filter(e => e.type === 'artifact').length, 1);
  await h.executor.accept('run-1');
  assert.equal(h.records.get('run-1').phase, 'completed');
  assert.deepEqual(h.actions.at(-1), ['release', 7, 'run-1']);
});

test('cancellation releases the run without claiming ChatGPT stopped generating', async () => {
  const h = harness(); await h.executor.start(request);
  await h.executor.cancel('run-1');
  assert.equal(h.records.get('run-1').phase, 'cancelled');
  assert.equal(h.events.at(-1).external_generation_stopped, false);
  await h.executor.start({ ...request, run_id: 'run-2' });
  assert.equal(h.records.get('run-2').phase, 'submitted');
});

test('cancellation during durable intent persistence prevents the submit click', async () => {
  const h = harness();
  let intentReached, finishWrite;
  const reached = new Promise(resolve => { intentReached = resolve; });
  const pendingWrite = new Promise(resolve => { finishWrite = resolve; });
  const put = h.executor.store.put;
  h.executor.store.put = async record => {
    await put(record);
    if (record.phase === 'submit_intent') { intentReached(); await pendingWrite; }
  };
  const start = h.executor.start(request);
  await reached;
  const cancel = h.executor.cancel(request.run_id);
  finishWrite();
  await Promise.all([start, cancel]);
  assert.equal(h.actions.filter(action => action[0] === 'submit').length, 0);
  assert.equal(h.records.get(request.run_id).phase, 'cancelled');
});

test('duplicate acknowledgement for a completed run preserves the next active run', async () => {
  const h = harness();
  h.executor.transport.observe = async () => ({ phase: 'image_ready' });
  h.executor.transport.capture = async () => ({ mime_type: 'image/png', width: 512, height: 768, bytes_base64: 'aW1hZ2U=',
    sha256: createHash('sha256').update('image').digest('hex') });
  await h.executor.start(request);
  await h.executor.tick(request.run_id);
  await h.executor.accept(request.run_id);
  await h.executor.start({ ...request, run_id: 'run-2' });
  await h.executor.accept(request.run_id);
  assert.equal(h.executor.active, 'run-2');
  await h.executor.tick(h.executor.active);
  assert.equal(h.records.get('run-2').phase, 'awaiting_import');
});

test('repeated cancellation of an old run preserves the next active run', async () => {
  const h = harness();
  await h.executor.start(request);
  await h.executor.cancel(request.run_id);
  await h.executor.start({ ...request, run_id: 'run-2' });
  await h.executor.cancel(request.run_id);
  assert.equal(h.executor.active, 'run-2');
  assert.equal(h.records.get('run-2').phase, 'submitted');
});

test('a slow background response keeps observing the submitted run without sending again', async () => {
  const h = harness();
  await h.executor.start(request);
  h.executor.transport.observe = async () => { throw new Error('content_timeout'); };
  await h.executor.tick(request.run_id);
  assert.equal(h.records.get(request.run_id).phase, 'generating');
  assert.equal(h.events.at(-1).detail, 'content_timeout');
  h.executor.transport.observe = async () => ({ phase: 'image_ready' });
  h.executor.transport.capture = async () => ({ mime_type: 'image/png', width: 512, height: 768, bytes_base64: 'aW1hZ2U=',
    sha256: createHash('sha256').update('image').digest('hex') });
  await h.executor.tick(request.run_id);
  assert.equal(h.records.get(request.run_id).phase, 'awaiting_import');
  assert.equal(h.actions.filter(action => action[0] === 'submit').length, 1);
  await h.executor.cancel(request.run_id);
  assert.equal(h.executor.active, null);
});

test('background response retries stop at the durable generation deadline without resubmission', async () => {
  let now = 1000;
  const h = harness(new Map(), null, { now: () => now });
  await h.executor.start(request);
  assert.equal(h.records.get(request.run_id).submitted_at, 1000);
  let observations = 0;
  h.executor.transport.observe = async () => { observations++; throw new Error('content_timeout'); };
  now += 9 * 60 * 1000;
  await h.executor.tick(request.run_id);
  assert.equal(h.records.get(request.run_id).phase, 'generating');
  now += 60 * 1000;
  await h.executor.tick(request.run_id);
  assert.equal(h.records.get(request.run_id).phase, 'paused');
  assert.equal(h.records.get(request.run_id).detail, 'generation_timeout');
  assert.equal(observations, 1);
  await h.executor.start(request);
  await h.executor.tick(request.run_id);
  assert.equal(observations, 1);
  assert.equal(h.actions.filter(action => action[0] === 'submit').length, 1);
});

test('an observation timeout crossing the deadline pauses during that tick', async () => {
  let now = 1000;
  const h = harness(new Map(), null, { now: () => now });
  await h.executor.start(request);
  h.executor.transport.observe = async () => { now += 10 * 60 * 1000; throw new Error('content_timeout'); };
  await h.executor.tick(request.run_id);
  assert.equal(h.records.get(request.run_id).phase, 'paused');
  assert.equal(h.records.get(request.run_id).detail, 'generation_timeout');
});

test('executor restart preserves the submission deadline instead of granting another ten minutes', async () => {
  let now = 1000;
  const first = harness(new Map(), null, { now: () => now });
  await first.executor.start(request);
  now += 9 * 60 * 1000;
  const reopened = harness(first.records, null, { now: () => now });
  await reopened.executor.start(request);
  now += 60 * 1000;
  await reopened.executor.tick(request.run_id);
  assert.equal(reopened.records.get(request.run_id).phase, 'paused');
  assert.equal(reopened.records.get(request.run_id).detail, 'generation_timeout');
  assert.equal(reopened.actions.length, 0);
  assert.equal(reopened.records.get(request.run_id).submitted_at, 1000);
});

test('legacy submitted records receive one persisted deadline shared by later restarts', async () => {
  let now = 1000;
  const records = new Map([[request.run_id, { ...request, prompt: undefined, phase: 'submitted', target: 7 }]]);
  const first = harness(records, null, { now: () => now });
  first.executor.transport.observe = async () => { throw new Error('content_timeout'); };
  await first.executor.tick(request.run_id);
  assert.equal(records.get(request.run_id).generation_deadline_at, 1000 + 10 * 60 * 1000);
  now += 9 * 60 * 1000;
  const reopened = harness(records, null, { now: () => now });
  await reopened.executor.start(request);
  now += 60 * 1000;
  await reopened.executor.tick(request.run_id);
  assert.equal(records.get(request.run_id).detail, 'generation_timeout');
  assert.equal(records.get(request.run_id).generation_deadline_at, 1000 + 10 * 60 * 1000);
  assert.equal(reopened.actions.length, 0);
});

test('a generic browser preparation cannot authorize Send or be attributed on recovery', async () => {
  const h = harness();
  h.executor.transport.prepare = async () => ({ target: 7, entry_url: 'https://chatgpt.com/' });
  assert.equal((await h.executor.start(request)).detail, 'image_intent_unverified');
  assert.equal(h.actions.length, 0);
  const record = h.records.get(request.run_id);
  record.phase = 'submitted';
  h.executor.transport.observe = async () => ({ phase: 'image_ready' });
  let captures = 0;
  h.executor.transport.capture = async () => { captures++; };
  assert.equal((await h.executor.tick(request.run_id)).detail, 'image_intent_unverified');
  assert.equal(captures, 0);
  assert.equal(h.events.some(event => event.type === 'artifact'), false);
});

test('durable attribution survives replay and import while temporary image storage is released', async () => {
  const artifacts = new Map();
  const artifactStore = {
    put: async item => artifacts.set(item.run_id, structuredClone(item)),
    get: async id => structuredClone(artifacts.get(id)),
    remove: async id => artifacts.delete(id)
  };
  const h = harness(new Map(), null, { artifactStore, now: () => 2000 });
  const digest = createHash('sha256').update('image').digest('hex');
  h.executor.transport.observe = async () => ({ phase: 'image_ready', conversation_url: 'https://chatgpt.com/c/private' });
  h.executor.transport.capture = async () => ({ mime_type: 'image/png', width: 512, height: 768, bytes_base64: 'aW1hZ2U=',
    sha256: digest, run_id: 'spoofed-id', task_id: 'spoofed-task', attribution: { provider: 'spoofed' },
    url: 'blob:https://chatgpt.com/private' });
  await h.executor.start(request);
  await h.executor.tick(request.run_id);
  const expected = { provider: 'chatgpt-web-images', entry_url: 'https://chatgpt.com/images', run_id: request.run_id,
    task_id: request.task_id, base_version_id: request.base_version_id, prompt_sha256: request.prompt_sha256,
    image_sha256: digest, mime_type: 'image/png', width: 512, height: 768, captured_at: new Date(2000).toISOString() };
  const emitted = h.events.at(-1);
  assert.deepEqual(emitted.attribution, expected);
  assert.equal(emitted.task_id, request.task_id);
  assert.equal(emitted.run_id, request.run_id);
  assert.equal('url' in emitted, false);
  const restored = harness(h.records, null, { artifactStore });
  await restored.executor.status(request.run_id);
  assert.deepEqual(restored.events.at(-1), emitted);
  await restored.executor.accept(request.run_id);
  assert.equal(artifacts.size, 0);
  const completed = h.records.get(request.run_id);
  assert.deepEqual(completed.attribution, expected);
  assert.equal(completed.phase, 'completed');
  assert.equal('prompt' in completed, false);
  assert.doesNotMatch(JSON.stringify(completed), /private|bytes_base64|spoofed|blue circle/);
});

test('recovery does not replay an unverified pending image from an earlier adapter', async () => {
  const h = harness(new Map(), null, { artifactStore: { get: async () => ({ type: 'artifact', run_id: request.run_id }) } });
  h.records.set(request.run_id, { run_id: request.run_id, phase: 'awaiting_import' });
  assert.equal((await h.executor.status(request.run_id)).detail, 'artifact_unverified');
  assert.equal(h.events.some(event => event.type === 'artifact'), false);
});

test('a valid style reference is validated and only its hash is persisted', async () => {
  const h = harness();
  h.executor.transport.prepare = async run => {
    h.actions.push(['prepare', run.run_id]);
    assert.deepEqual(run.style_reference, styleReference);
    assert.equal(run.reference_sha256, referenceSha256);
    return { target: 7, entry_url: 'https://chatgpt.com/images', reference_sha256: referenceSha256 };
  };
  const started = await h.executor.start(referenceRequest);
  assert.equal(started.phase, 'submitted');
  assert.equal(started.reference_sha256, referenceSha256);
  assert.equal('style_reference' in started, false);
  assert.equal('base64' in started, false);
  assert.equal(JSON.stringify(started).includes(styleReference.base64), false);
  await h.executor.start(referenceRequest);
  assert.equal(h.actions.filter(action => action[0] === 'prepare').length, 1);
  assert.equal(h.actions.filter(action => action[0] === 'submit').length, 1);
});

test('a bare digest cannot be sent as a text-only request', async () => {
  const h = harness();
  await assert.rejects(h.executor.start({ ...request, reference_sha256: referenceSha256 }), /invalid_style_reference/);
  assert.equal(h.actions.length, 0);
});

test('style reference payload is exact, canonical, and size-capped before decoding', async () => {
  const tooLong = 'A'.repeat(Math.ceil(MAX_STYLE_REFERENCE_BYTES / 3) * 4 + 4);
  const cases = [
    { ...styleReference, extra: true },
    { ...styleReference, mime_type: 'image/gif' },
    { ...styleReference, sha256: 'A'.repeat(64) },
    { ...styleReference, base64: `data:image/png;base64,${styleReference.base64}` },
    { ...styleReference, base64: styleReference.base64.replace(/=+$/, '') },
    { ...styleReference, base64: 'YR==' },
    { ...styleReference, base64: tooLong }
  ];
  for (const style_reference of cases) {
    const h = harness();
    await assert.rejects(h.executor.start({ ...referenceRequest, style_reference }), /invalid_style_reference/);
    assert.equal(h.actions.length, 0);
    assert.equal(h.records.size, 0);
  }
});

test('style reference hashes must match decoded bytes and the forwarded run', async () => {
  const wrong = '0'.repeat(64);
  for (const run of [
    { ...referenceRequest, style_reference: { ...styleReference, sha256: wrong } },
    { ...referenceRequest, reference_sha256: wrong }
  ]) {
    const h = harness();
    await assert.rejects(h.executor.start(run), /reference_hash_mismatch/);
    assert.equal(h.actions.length, 0);
  }
});

test('reference MIME types outside png, jpeg and webp are rejected by decode and start', async () => {
  for (const mime_type of ['image/gif', 'text/plain', 'image/svg+xml', 'IMAGE/PNG']) {
    const style_reference = { ...styleReference, mime_type };
    await assert.rejects(decodeStyleReference(style_reference), /invalid_style_reference/);
    const h = harness();
    await assert.rejects(h.executor.start({ ...referenceRequest, style_reference }), /invalid_style_reference/);
    assert.equal(h.actions.length, 0);
    assert.equal(h.records.size, 0);
  }
});

test('reference size is capped at 4 MiB after decoding, not only in base64 length', async () => {
  assert.equal(MAX_STYLE_REFERENCE_BYTES, 4 * 1024 * 1024);
  const maximal = Buffer.alloc(MAX_STYLE_REFERENCE_BYTES, 0x61);
  const maximalDigest = createHash('sha256').update(maximal).digest('hex');
  const decoded = await decodeStyleReference({ sha256: maximalDigest, mime_type: 'image/png',
    base64: maximal.toString('base64') });
  assert.equal(decoded.length, MAX_STYLE_REFERENCE_BYTES);
  assert.equal(decoded[0], 0x61);
  assert.equal(decoded[decoded.length - 1], 0x61);
  for (const size of [MAX_STYLE_REFERENCE_BYTES + 1, MAX_STYLE_REFERENCE_BYTES + 3]) {
    const oversized = Buffer.alloc(size, 0x61);
    const digest = createHash('sha256').update(oversized).digest('hex');
    const style_reference = { sha256: digest, mime_type: 'image/png', base64: oversized.toString('base64') };
    await assert.rejects(decodeStyleReference(style_reference), /invalid_style_reference/);
    const h = harness();
    await assert.rejects(h.executor.start({ ...request, reference_sha256: digest, style_reference }),
      /invalid_style_reference/);
    assert.equal(h.actions.length, 0);
    assert.equal(h.records.size, 0);
  }
});

test('malformed and non-canonical base64 references are rejected before hashing or browser work', async () => {
  // Empty, truncated, over-padded, non-zero trailing bits, whitespace, URL-safe and data-URI forms.
  for (const base64 of ['', 'YQ', 'YQ=', 'YQ===', '====', 'YR==', 'AB==', 'AAB=', 'AA A', 'AA-A', '!!!!',
    'data:image/png;base64,YQ==']) {
    const style_reference = { ...styleReference, base64 };
    await assert.rejects(decodeStyleReference(style_reference), /invalid_style_reference/);
    const h = harness();
    await assert.rejects(h.executor.start({ ...referenceRequest, style_reference }), /invalid_style_reference/);
    assert.equal(h.actions.length, 0);
    assert.equal(h.records.size, 0);
  }
});

test('a reference request cannot submit until prepare echoes the reference hash', async () => {
  for (const prepared of [
    { target: 7, entry_url: 'https://chatgpt.com/images' },
    { target: 7, entry_url: 'https://chatgpt.com/images', reference_sha256: '0'.repeat(64) }
  ]) {
    const h = harness();
    h.executor.transport.prepare = async () => prepared;
    const record = await h.executor.start(referenceRequest);
    assert.equal(record.phase, 'failed');
    assert.equal(record.detail, 'reference_upload_unverified');
    assert.equal(record.reference_sha256, referenceSha256);
    assert.equal(h.actions.filter(action => action[0] === 'submit').length, 0);
  }
});

test('duplicate runs cannot change or drop a style reference', async () => {
  const h = harness();
  h.executor.transport.prepare = async () => ({ target: 7, entry_url: 'https://chatgpt.com/images', reference_sha256: referenceSha256 });
  await h.executor.start(referenceRequest);
  const otherBytes = Buffer.from('another-reference');
  const otherHash = createHash('sha256').update(otherBytes).digest('hex');
  await assert.rejects(h.executor.start({ ...referenceRequest, reference_sha256: otherHash,
    style_reference: { ...styleReference, sha256: otherHash, base64: otherBytes.toString('base64') } }), /reference_changed/);
  await assert.rejects(h.executor.start({ ...referenceRequest, reference_sha256: 'f'.repeat(64),
    style_reference: { ...styleReference, sha256: 'f'.repeat(64) } }), /reference_changed/);
  await assert.rejects(h.executor.start(request), /reference_changed/);
  assert.equal(h.actions.filter(action => action[0] === 'submit').length, 1);
});

test('replaying a reference run rejects mismatched digests before any browser action', async () => {
  const h = harness();
  h.executor.transport.prepare = async run => {
    h.actions.push(['prepare', run.run_id]);
    return { target: 7, entry_url: 'https://chatgpt.com/images', reference_sha256: referenceSha256 };
  };
  await h.executor.start(referenceRequest);
  const otherBytes = Buffer.from('another-reference');
  const otherSha256 = createHash('sha256').update(otherBytes).digest('hex');
  await assert.rejects(h.executor.start({ ...referenceRequest, reference_sha256: 'f'.repeat(64) }),
    /reference_hash_mismatch/);
  await assert.rejects(h.executor.start({ ...referenceRequest, reference_sha256: otherSha256,
    style_reference: { ...styleReference, sha256: otherSha256, base64: otherBytes.toString('base64') } }),
  /reference_changed/);
  await assert.rejects(h.executor.start({ ...referenceRequest,
    style_reference: { ...styleReference, base64: otherBytes.toString('base64') } }), /reference_hash_mismatch/);
  await assert.rejects(h.executor.start({ ...request, reference_sha256: referenceSha256 }),
    /invalid_style_reference/);
  assert.equal(h.actions.filter(action => action[0] === 'prepare').length, 1);
  assert.equal(h.actions.filter(action => action[0] === 'submit').length, 1);
  assert.equal(h.records.get('run-1').phase, 'submitted');
  assert.equal(h.records.get('run-1').reference_sha256, referenceSha256);
  // A text-only run cannot be replayed as a reference run.
  const plain = harness();
  await plain.executor.start(request);
  await assert.rejects(plain.executor.start(referenceRequest), /reference_changed/);
  assert.equal(plain.actions.filter(action => action[0] === 'prepare').length, 1);
  assert.equal(plain.actions.filter(action => action[0] === 'submit').length, 1);
});

test('replaying the same reference start is idempotent across restarts and terminal phases', async () => {
  const h = harness();
  h.executor.transport.prepare = async run => {
    h.actions.push(['prepare', run.run_id]);
    return { target: 7, entry_url: 'https://chatgpt.com/images', reference_sha256: referenceSha256 };
  };
  const first = await h.executor.start(referenceRequest);
  assert.equal(first.phase, 'submitted');
  const events = h.events.length;
  const replay = await h.executor.start(referenceRequest);
  assert.equal(replay.phase, 'submitted');
  assert.equal(replay.reference_sha256, referenceSha256);
  assert.equal('style_reference' in replay, false);
  assert.equal(h.executor.active, 'run-1');
  assert.deepEqual(h.actions, [['prepare', 'run-1'], ['submit', 7]]);
  assert.equal(h.events.length, events + 1);
  assert.equal(h.events.at(-1).type, 'status');
  assert.equal(h.events.at(-1).phase, 'generating');
  const reopened = harness(h.records);
  const restored = await reopened.executor.start(referenceRequest);
  assert.equal(restored.phase, 'submitted');
  assert.equal(restored.reference_sha256, referenceSha256);
  assert.equal(reopened.actions.length, 0);
  assert.equal(reopened.executor.active, 'run-1');
  await h.executor.cancel('run-1');
  const terminal = await h.executor.start(referenceRequest);
  assert.equal(terminal.phase, 'cancelled');
  assert.equal(terminal.reference_sha256, referenceSha256);
  assert.equal(h.executor.active, null);
  assert.equal(h.actions.filter(action => action[0] === 'prepare').length, 1);
  assert.equal(h.actions.filter(action => action[0] === 'submit').length, 1);
  // Replaying a crashed intent with the same reference never re-uploads or resubmits.
  const crashed = harness(new Map([['run-1', { run_id: 'run-1', task_id: 'task-1', base_version_id: 'version-1',
    prompt_sha256: request.prompt_sha256, reference_sha256: referenceSha256, phase: 'submit_intent' }]]));
  const recovered = await crashed.executor.start(referenceRequest);
  assert.equal(recovered.phase, 'submission_uncertain');
  assert.equal(recovered.detail, 'executor_restarted');
  assert.equal(recovered.reference_sha256, referenceSha256);
  assert.equal(crashed.actions.length, 0);
});

test('normal runs persist no reference fields', async () => {
  const h = harness();
  await h.executor.start(request);
  const record = h.records.get('run-1');
  assert.equal('reference_sha256' in record, false);
  assert.equal('style_reference' in record, false);
});
