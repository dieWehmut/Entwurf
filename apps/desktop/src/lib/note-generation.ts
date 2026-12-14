import { automationReason, createAutomationService, getAutomationAccess, importAutomationImage, type AutomationRun, type AutomationService } from "./automation";
import type { LibraryItem } from "./note-library";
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
export interface Ticket {
  project: string;
  run: string;
  task: string;
  version: string;
}
export interface Progress {
  message: string;
  connecting?: boolean;
  stop?: () => Promise<void>;
}
interface Hooks {
  progress: (value: Progress) => void;
  checkpoint: (snapshot: WorkspaceSnapshot) => void;
  pending: (ticket: Ticket | null) => void;
}
const steps = {
  queued: "正在排队", preparing: "正在准备画布", submitting: "正在发送资料",
  generating: "正在生成图片", downloading: "正在取回原图",
  awaiting_import: "正在校验并保存图片", completed: "图片已保存",
  paused: "生成暂停", failed: "生成失败", cancelled: "生成已取消",
};
export const filename = (path: string) => path.split(/[\\/]/).pop() || "本地资料";

async function serviceFor(client: WorkspaceClient) {
  const access = await getAutomationAccess(client);
  if (!access) throw new Error("请先连接本机的 ChatGPT 生图服务。");
  return createAutomationService(access);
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
  if (run.run_id !== ticket.run || run.task_id !== ticket.task || run.base_version_id !== ticket.version) {
    throw new Error("服务器返回的图片与当前笔记不匹配，已停止导入。");
  }
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function follow(service: AutomationService, client: WorkspaceClient, ticket: Ticket, hooks: Hooks, first?: AutomationRun) {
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
      catch {
        if (++errors >= 3) throw new Error("暂时无法获取进度，可以继续查看同一次生成。");
        await delay(800 * errors);
        continue;
      }
    }
    verify(item, ticket);
    if (item.phase === "awaiting_import" || item.phase === "completed") {
      hooks.progress({ message: steps.awaiting_import });
      const snapshot = item.phase === "completed"
        ? await client.call("workspace_snapshot", { taskId: ticket.task })
        : await importAutomationImage(service, item, client);
      if (snapshot.project.id !== ticket.project || !snapshot.project.generated_images?.some(image =>
        image.task_id === ticket.task && image.run_id === ticket.run && image.base_version_id === ticket.version)) {
        throw new Error("未在当前项目找到原图，请在任务中检查导入结果。");
      }
      hooks.pending(null);
      return { snapshot, run: ticket.run };
    }
    if (item.phase === "failed" || item.phase === "cancelled" || item.phase === "paused") {
      hooks.pending(null);
      const message = item.reason ? automationReason(item.reason) : steps[item.phase];
      throw new Error(item.phase === "paused" ? message + " 请在任务中查看这次生成。" : message);
    }
    if (!cancelling) hooks.progress({ message: steps[item.phase], stop });
    await delay(1250);
    item = undefined;
  }
  throw new Error("生成时间较长，可以稍后继续查看进度。");
}

// Reconnect to the original run. A lost HTTP response must never issue another POST /runs.
export async function recoverNote(client: WorkspaceClient, ticket: Ticket, hooks: Hooks) {
  return follow(await serviceFor(client), client, ticket, hooks);
}

export async function generateNote(client: WorkspaceClient, current: WorkspaceSnapshot | null, request: NoteRequest, hooks: Hooks) {
  const { sources, styleId, custom, files = [] } = request;
  const nativePaths = request.paths;
  const hasFiles = !!(nativePaths.length || files.length);
  const instruction = request.instruction.trim();
  if (!hasFiles && !sources.length && !instruction) throw new Error("请输入主题或添加资料。");
  const selected = sources.map(source => source.text.trim()).join("\n\n");
  if (sources.some(source => !source.text.trim())) throw new Error("选中的资料没有可读内容。");
  const text = selected || (!hasFiles ? instruction : "");
  if (new TextEncoder().encode(text).length > 128 * 1024) throw new Error("资料超过 128 KiB，请减少本次选择。");
  hooks.progress({ message: client.runtime === "native" ? "正在连接 ChatGPT 图像" : "正在连接生图服务", connecting: true });
  const service = await serviceFor(client);
  const status = await service.status();
  if (status.busy) throw new Error("另有图片正在生成，请稍后再试。");
  if (client.runtime === "native" && status.provider !== "windows") throw new Error("请在生图服务中选择 Windows ChatGPT 桌面版，再打开「更多 → 图像」。");
  if (client.runtime === "native" && status.connected && !status.available && ["image_surface_unavailable", "chatgpt_mode_required", "ambiguous_chatgpt_windows"].includes(status.reason)) {
    throw new Error("请在 ChatGPT 桌面版打开「更多 → 图像」，保留一个空白的「描述新图像」输入框，再尝试生成。");
  }
  if (!status.available || !status.connected) throw new Error(automationReason(status.reason));
  hooks.progress({ message: "正在整理资料" });
  let snapshot = current ?? await newNotebook(client);
  if (!current) hooks.checkpoint(snapshot);
  const project = snapshot.project.id;
  const title = Array.from(instruction.split(/\r?\n/)[0] || sources[0]?.name || files[0]?.name || filename(nativePaths[0])).slice(0, 52).join("");
  snapshot = await client.call("create_task", { title });
  hooks.checkpoint(snapshot);
  const taskId = snapshot.selected_task_id;
  if (!taskId || snapshot.project.id !== project || snapshot.current_version) throw new Error("未能建立独立的笔记任务。");
  let material = "";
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
    material = noteMaterial(snapshot);
  }
  if (text) {
    snapshot = await client.call("import_note_text", { taskId, text });
    hooks.checkpoint(snapshot);
  }
  const version = snapshot.current_version?.id;
  if (!version || snapshot.project.id !== project || snapshot.selected_task_id !== taskId) throw new Error("没有可用于生成的笔记版本。");
  const prompt = notePrompt(instruction, [material, selected].filter(Boolean).join("\n\n"), styleId, custom);
  const ticket = { run: crypto.randomUUID(), task: taskId, version, project };
  hooks.pending(ticket);
  hooks.progress({ message: "正在提交生成请求" });
  let first;
  try {
    first = await service.start({ run_id: ticket.run, task_id: ticket.task, base_version_id: version, prompt });
  } catch (cause) {
    // The server can accept the request even if the first response never arrives.
    if (cause instanceof Error && "status" in cause && typeof cause.status === "number" && cause.status >= 400 && cause.status < 500) {
      hooks.pending(null);
      throw cause;
    }
  }
  return follow(service, client, ticket, hooks, first);
}
