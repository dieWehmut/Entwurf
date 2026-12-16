import { AutomationHttpError, automationReason, createAutomationService, getAutomationAccess, importAutomationImage, type AutomationRun, type AutomationService } from "./automation";
import type { StyleReference } from "./style-reference";
import { digest } from "./web-original";
import { emptyPageNotice, noteTextLimit, selectedText, type LibraryItem } from "./note-library";
import { noteMaterial } from "./note-material";
import { notePrompt } from "./note-styles";
import type { WorkspaceClient, WorkspaceSnapshot } from "./workspace";

export interface NoteRequest {
  instruction: string;
  paths: string[];
  files?: File[];
  sources: LibraryItem[];
  styleId: string;
  custom: string;
}
export interface NoteTarget {
  project: string;
  task: string;
  version: string;
}
export interface Ticket extends NoteTarget { run: string; sheetId?: string; referenceHash?: string }
export interface Progress {
  message: string;
  connecting?: boolean;
  phase?: AutomationRun["phase"];
  stop?: () => Promise<void>;
}
export interface NoteHooks {
  progress: (value: Progress) => void;
  checkpoint: (snapshot: WorkspaceSnapshot) => void;
  pending: (ticket: Ticket | null) => void;
  signal?: AbortSignal;
}
const steps = {
  queued: "正在排队", preparing: "正在检查 ChatGPT 网页图像输入框", submitting: "正在发送本页资料",
  generating: "正在生成图片", downloading: "正在取回原图",
  awaiting_import: "正在校验并保存图片", completed: "图片已保存",
  paused: "生成暂停", failed: "生成失败", cancelled: "生成已取消",
};
export const filename = (path: string) => path.split(/[\\/]/).pop() || "本地资料";

async function serviceFor(client: WorkspaceClient) {
  const access = await getAutomationAccess(client);
  if (!access) throw new Error("请先连接 Entwurf 浏览器扩展，并在浏览器中登录 ChatGPT。");
  return createAutomationService(access);
}
export const webImagesRequired = "请连接 Entwurf 浏览器扩展，并在已登录的浏览器中打开 chatgpt.com/images。";
const browserMessages: Record<string, string> = {
  image_intent_unverified: "未确认图像创作模式，请在浏览器中检查 chatgpt.com/images 的输入框。",
  images_page_required: "任务页面已离开 ChatGPT 网页图像，请检查浏览器中的任务窗口。",
  images_ambiguous: "检测到多张候选图，请在任务窗口中确认本次结果。",
  download_ambiguous: "无法确认下载的图片属于本页，请检查任务窗口。",
  download_timeout: "未取回本页原图，请查看浏览器中的下载状态。",
  artifact_unverified: "无法确认图片的生成来源，已暂停导入。",
  composer_not_empty: "任务窗口里已有草稿，已停止发送。",
  composer_changed: "任务输入框发生变化，已停止发送。",
  submitted_prompt_mismatch: "网页中显示的内容与本页请求不符，已停止导入。",
};
export function webImageReason(reason?: string) {
  return (reason && browserMessages[reason]) || automationReason(reason);
}
export async function checkWebImages(service: AutomationService, observing = false, withReference = false) {
  const status = await service.status();
  if (status.provider !== "browser") throw new Error(webImagesRequired);
  // A disconnected extension must not prevent recovery of an already stored image.
  if (observing) return;
  if (status.busy) throw new Error("另有图片正在生成，请稍后再试。");
  if (!status.available || !status.connected) throw new Error(webImageReason(status.reason));
  if (withReference && !status.style_reference) throw new Error(webImageReason("style_reference_unsupported"));
}
function checkStopped(hooks: NoteHooks) {
  if (hooks.signal?.aborted) throw new Error("已停止后续生成。");
}
async function newNotebook(client: WorkspaceClient) {
  if (client.runtime !== "browser" && client.runtime !== "local-http") {
    return client.call("ensure_note_project", undefined);
  }
  const name = "快速笔记";
  const root = await client.call("choose_directory", { purpose: "create", name });
  if (!root) throw new Error("未能创建笔记项目。");
  return client.call("create_project", { root, name });
}
function verify(run: AutomationRun, ticket: Ticket) {
  if (run.run_id !== ticket.run || run.task_id !== ticket.task || run.base_version_id !== ticket.version ||
      (ticket.referenceHash && run.reference_sha256 !== ticket.referenceHash)) {
    throw new Error("服务器返回的图片与当前笔记不匹配，已停止导入。");
  }
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function follow(service: AutomationService, client: WorkspaceClient, ticket: Ticket, hooks: NoteHooks, first?: AutomationRun) {
  const deadline = Date.now() + 15 * 60_000;
  let item = first;
  let cancelling = false;
  let errors = 0;
  async function stop() {
    if (cancelling) return;
    cancelling = true;
    hooks.progress({ message: "正在停止生成" });
    try { verify(await service.cancel(ticket.run), ticket); }
    catch (cause) { cancelling = false; throw cause; }
  }
  while (Date.now() < deadline) {
    if (!item) {
      try { item = await service.get(ticket.run); errors = 0; }
      catch (cause) {
        if (cause instanceof AutomationHttpError && cause.status === 404) {
          hooks.pending(null);
          throw new Error("没有找到这次生成请求，可能未被受理，请重新提交。");
        }
        if (++errors >= 3) throw new Error("暂时无法获取进度，可以继续查看同一次生成。");
        await delay(800 * errors);
        continue;
      }
    }
    verify(item, ticket);
    if (hooks.signal?.aborted && !cancelling && ["queued", "preparing", "submitting", "generating", "downloading"].includes(item.phase)) {
      await stop();
    }
    if (item.phase === "awaiting_import" || item.phase === "completed") {
      hooks.progress({ message: steps.awaiting_import, phase: "awaiting_import" });
      let snapshot: WorkspaceSnapshot;
      if (item.phase === "completed") {
        snapshot = await client.call("workspace_snapshot", { taskId: ticket.task });
        const stored = snapshot.project.id === ticket.project ? snapshot.project.generated_images?.find(image =>
          image.task_id === ticket.task && image.run_id === ticket.run && image.base_version_id === ticket.version) : undefined;
        if (!stored || !item.sha256 || stored.sha256 !== item.sha256 || stored.prompt_sha256 !== item.prompt_sha256 || stored.mime_type !== item.mime_type) {
          throw new Error("未在当前项目找到与生成任务一致的原图，请在任务中检查导入结果。");
        }
        const bytes = new Uint8Array(await client.call("generated_image_bytes", { taskId: ticket.task, imageId: stored.id }));
        if (bytes.byteLength !== stored.byte_len || await digest(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) !== item.sha256) {
          throw new Error("已保存原图的校验未通过，请在任务中检查导入结果。");
        }
      } else {
        snapshot = await importAutomationImage(service, item, client);
      }
      hooks.pending(null);
      return { snapshot, run: ticket.run };
    }
    if (item.phase === "failed" || item.phase === "cancelled" || item.phase === "paused") {
      if (item.phase !== "paused") hooks.pending(null);
      const message = item.reason ? webImageReason(item.reason) : steps[item.phase];
      throw new Error(item.phase === "paused" ? message + " 请在任务中查看这次生成。" : message);
    }
    if (!cancelling) hooks.progress({ message: steps[item.phase], phase: item.phase, stop });
    await delay(1250);
    item = undefined;
  }
  throw new Error("生成时间较长，可以稍后继续查看进度。");
}

// Reconnect to the original run. A lost HTTP response must never issue another POST /runs.
export async function recoverNote(client: WorkspaceClient, ticket: Ticket, hooks: NoteHooks) {
  const service = await serviceFor(client);
  await checkWebImages(service, true);
  return follow(service, client, ticket, hooks);
}

// Preserve file boundaries for the page planner. Only include source-linked text
// from this import and the base filename, never a local path or other task title.
function documents(snapshot: WorkspaceSnapshot) {
  const version = snapshot.current_version;
  if (!version?.ir.sources.length) throw new Error("没有可读的资料，请重新选择文件。");
  return version.ir.sources.map(source => ({
    name: filename(source.original_name), notice: emptyPageNotice(source.notes),
    text: noteMaterial({ ...snapshot, current_version: { ...version, ir: { ...version.ir, sources: [source] } } }),
  }));
}
export async function prepareNote(client: WorkspaceClient, current: WorkspaceSnapshot | null, request: NoteRequest, hooks: NoteHooks, manual = false, withReference = false) {
  const { sources, files = [] } = request;
  const nativePaths = request.paths;
  const hasFiles = !!(nativePaths.length || files.length);
  const instruction = request.instruction.trim();
  if (!hasFiles && !sources.length && !instruction) throw new Error("请输入主题或添加资料。");
  const selected = selectedText(sources);
  if (sources.some(source => !source.text.trim())) throw new Error("选中的资料没有可读内容。");
  const text = selected || (!hasFiles ? instruction : "");
  if (new TextEncoder().encode(text).length > noteTextLimit) throw new Error("资料超过 128 KiB，请减少本次选择。");
  if (nativePaths.length && files.length) throw new Error("请在同一窗口重新选择本次文件，避免遗漏不同来源的附件。");
  let service: AutomationService | undefined;
  if (!manual) {
    hooks.progress({ message: "正在连接 ChatGPT 网页图像", connecting: true });
    service = await serviceFor(client);
    await checkWebImages(service, false, withReference);
  }
  checkStopped(hooks);
  hooks.progress({ message: "正在整理资料" });
  let snapshot = current ?? await newNotebook(client);
  if (!current) hooks.checkpoint(snapshot);
  const project = snapshot.project.id;
  const title = Array.from(instruction.split(/\r?\n/)[0] || sources[0]?.name || files[0]?.name || filename(nativePaths[0])).slice(0, 52).join("");
  snapshot = await client.call("create_task", { title });
  hooks.checkpoint(snapshot);
  const taskId = snapshot.selected_task_id;
  if (!taskId || snapshot.project.id !== project || snapshot.current_version) throw new Error("未能建立独立的笔记任务。");
  const inputs: { name: string; text: string; notice?: string }[] = [];
  if (hasFiles) {
    const paths = files.length ? await client.call("choose_sources", { files }) : nativePaths;
    if (files.length && paths.length !== files.length) throw new Error("资料上传不完整，请重新选择。");
    try {
      snapshot = await client.call("import_sources", { taskId, paths });
    } catch (cause) {
      if (files.length) await client.call("discard_uploads", { paths }).catch(() => undefined);
      throw cause;
    }
    hooks.checkpoint(snapshot);
    if (snapshot.selected_task_id !== taskId || snapshot.project.id !== project) throw new Error("资料与项目不匹配。");
    inputs.push(...documents(snapshot));
  }
  if (text) {
    snapshot = await client.call("import_note_text", { taskId, text });
    hooks.checkpoint(snapshot);
  }
  const version = snapshot.current_version?.id;
  if (!version || snapshot.project.id !== project || snapshot.selected_task_id !== taskId) throw new Error("没有可用于生成的笔记版本。");
  inputs.push(...sources);
  const material = inputs.map((doc, index) =>
    `【资料 ${index + 1}】${filename(doc.name).replace(/[\r\n]/g, " ")}\n${doc.text.trim()}`).join("\n\n");
  // Retain importer boundaries separately. A PDF may itself contain lines
  // such as 【资料 2】 and cannot add a document by doing so.
  const documentsForPlan = inputs.map(doc => ({
    title: filename(doc.name).replace(/[\r\n]/g, " ").replace(/\.(?:pdf|md|markdown|tex|latex)$/i, ""),
    body: doc.text.trim(),
  }));
  const notices = inputs.flatMap(input => input.notice ? [filename(input.name) + " · " + input.notice] : []);
  return { target: { project, task: taskId, version }, title, material, documentsForPlan, service, snapshot, notices };
}

export async function submitNoteSheet(client: WorkspaceClient, target: NoteTarget, prompt: string, hooks: NoteHooks, readyService?: AutomationService, reference?: StyleReference) {
  checkStopped(hooks);
  const service = readyService ?? await serviceFor(client);
  await checkWebImages(service, false, !!reference);
  checkStopped(hooks);
  const ticket = { ...target, run: crypto.randomUUID(), ...(reference && { referenceHash: reference.sha256 }) };
  hooks.pending(ticket);
  hooks.progress({ message: "正在提交生成请求" });
  let first;
  try {
    first = await service.start({ run_id: ticket.run, task_id: ticket.task, base_version_id: ticket.version, prompt,
      ...(reference && { style_reference: reference }) });
  } catch (cause) {
    // The server can accept the request even if the first response never arrives.
    // Timeouts and rate limits are ambiguous too: query the run before clearing pending.
    if (cause instanceof AutomationHttpError && cause.status >= 400 && cause.status < 500 && cause.status !== 408 && cause.status !== 429) {
      hooks.pending(null);
      if (reference) throw new Error(webImageReason(cause.message));
      throw cause;
    }
  }
  return follow(service, client, ticket, hooks, first);
}

export async function generateNote(client: WorkspaceClient, current: WorkspaceSnapshot | null, request: NoteRequest, hooks: NoteHooks) {
  const { target, material, service } = await prepareNote(client, current, request, hooks);
  const prompt = notePrompt(request.instruction, material, request.styleId, request.custom);
  return submitNoteSheet(client, target, prompt, hooks, service);
}
