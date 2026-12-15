import { decodeStyleReference } from './executor.mjs';

// Only the empty, newly created Images composer is eligible. Never look for
// attachments in the gallery, a different form, a user's tab or an old chat.
const fileInputs = 'input[type="file"]';
const removeSelector = [
  '[data-testid="remove-file-button"]', '[data-testid="remove-attachment"]',
  ...['Remove file', 'Remove image', 'Remove attachment', '移除文件', '移除图片', '移除附件', '删除文件', '刪除檔案', '移除圖片', '移除檔案']
    .map(label => 'button[aria-label^="' + label + '" i]')
].join(',');
const pendingSelector = '[role="progressbar"],[aria-busy="true"],[data-upload-status="uploading"]';
const evidenceSelector = '[data-testid="attachment"],[data-testid^="attachment-"],[data-file-id]';
const extensions = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp']]);

function visible(page, scope, selector) {
  return [...scope.querySelectorAll(selector)].filter(node => page.visible(node));
}
export function cleanComposer(page, scope) {
  return ![...scope.querySelectorAll(fileInputs)].some(input => input.files?.length) &&
    !visible(page, scope, removeSelector + ',' + evidenceSelector + ',img').length;
}

function chooseInput(scope, mime, ext) {
  const fields = [...scope.querySelectorAll(fileInputs)].filter(input => {
    if (input.disabled || input.hasAttribute('capture') || input.hasAttribute('webkitdirectory')) return false;
    const accept = input.accept.toLowerCase().split(',').map(s => s.trim());
    return !input.accept || accept.some(type => ['image/*', '*/*', mime, '.' + ext].includes(type) ||
      (mime === 'image/jpeg' && type === '.jpeg'));
  });
  const preferred = fields.filter(el => el.id === 'upload-files');
  if (preferred.length === 1) return preferred[0];
  if (fields.length !== 1) throw new Error('reference_upload_unverified');
  return fields[0];
}

function verifyAttachment(page, run) {
  const ref = run.attachment;
  const scope = run.scope;
  if (ref.changed || visible(page, scope, '[role="alert"],[data-upload-status="failed"]').length) {
    throw new Error('reference_changed');
  }
  // The site may clear the file field after reading it. If populated it must
  // still contain our single file, with no files in secondary upload fields.
  for (const input of scope.querySelectorAll(fileInputs)) {
    if (input.files?.length && (input !== ref.input || input.files.length !== 1 || input.files[0] !== ref.file)) {
      throw new Error('reference_changed');
    }
  }
  const previews = visible(page, scope, 'img');
  const removes = visible(page, scope, removeSelector);
  if (previews.length > 1 || removes.length > 1) throw new Error('reference_changed');
  const image = previews[0], remove = removes[0];
  const src = image?.currentSrc || image?.src;
  if (ref.receipt && (ref.receipt.image !== image || ref.receipt.remove !== remove || ref.receipt.src !== src)) {
    throw new Error('reference_changed');
  }
  if (!image?.complete || !image.naturalWidth || !image.naturalHeight || !src || !remove || remove.disabled ||
      visible(page, scope, pendingSelector).length) return false;
  // Associate the visible chip with this exact file. A thumbnail alone might
  // have appeared because the user edited a draft during a slow upload.
  const named = [image.alt, image.title, remove.getAttribute('aria-label'), remove.title,
    ...[...scope.querySelectorAll('[data-filename]')].map(n => n.getAttribute('data-filename'))]
    .some(value => value?.includes(ref.file.name));
  if (!named && ref.input.files?.[0] !== ref.file) return false;
  if (!ref.receipt) ref.receipt = { image, remove, src };
  return true;
}

export function checkComposer(page, run) {
  if (run.attachment) {
    if (!run.attachment.receipt || !verifyAttachment(page, run)) throw new Error('reference_upload_unverified');
  } else if (!cleanComposer(page, run.scope)) throw new Error('composer_changed');
}

export async function attachReference(page, request) {
  const ref = request.style_reference;
  const run = page.requireRun(request.run_id);
  const win = page.window;
  const ext = extensions.get(ref?.mime_type);
  if (!ext || !ref.sha256 || ref.sha256 !== request.reference_sha256) throw new Error('invalid_style_reference');
  const bytes = await decodeStyleReference(ref);
  const check = () => {
    if (page.requireRun(request.run_id) !== run || run.submitted || win.location.href !== run.entry ||
        page.text(run.editor) !== run.prompt) throw new Error('composer_changed');
    page.imageEditor(run);
  };
  check();
  const scope = run.scope;
  if (run.attachment || !cleanComposer(page, scope)) throw new Error('composer_not_empty');
  const input = chooseInput(scope, ref.mime_type, ext);
  const file = new win.File([bytes], 'entwurf-' + ref.sha256.slice(0, 16) + '.' + ext, { type: ref.mime_type });
  const transfer = new win.DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  if (input.files?.length !== 1 || input.files[0] !== file) throw new Error('reference_upload_unverified');
  const state = { input, file, changed: false };
  run.attachment = state;
  const changed = event => {
    if (event.type !== 'change' || event.target.type === 'file') state.changed = true;
  };
  // One selection only. No fallback paste, re-upload or page-level request.
  input.dispatchEvent(new win.Event('change', { bubbles: true }));
  for (const type of ['change', 'drop', 'paste']) scope.addEventListener(type, changed, true);
  state.release = () => {
    for (const type of ['change', 'drop', 'paste']) scope.removeEventListener(type, changed, true);
  };
  for (let attempt = 0; attempt < 180; attempt++) {
    check();
    if (verifyAttachment(page, run)) {
      // One settled render before allowing the separate Submit operation.
      await new Promise(resolve => win.setTimeout(resolve, 250));
      check();
      if (verifyAttachment(page, run)) return ref.sha256;
    }
    await new Promise(resolve => win.setTimeout(resolve, 200));
  }
  throw new Error('reference_upload_unverified');
}
