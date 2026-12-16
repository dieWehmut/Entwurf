import type { Capabilities, Commands, WorkspaceClient, WorkspaceSnapshot } from "./workspace";
import { chooseFiles, chooseJson, download, sourceAccept } from "./web-files";

// sessionStorage is copied by window.open/duplicate-tab. Only selection can be
// restored from it; the server session identity must belong to this document.
const documentClientId = crypto.randomUUID();
const selectionKey = "entwurf.http-selection.v1";
function portableUploadName(name: string): boolean {
  const stem = (name.split(".")[0] ?? "").toUpperCase();
  const reserved = ["CON", "PRN", "AUX", "NUL"].includes(stem) ||
    ["COM", "LPT"].some(prefix => stem.startsWith(prefix) && /^[1-9]$/.test(stem.slice(prefix.length)));
  return !!name && new TextEncoder().encode(name).length <= 240 && !reserved && !/[. ]$/.test(name) &&
    ![...name].some(ch => {
      const code = ch.codePointAt(0)!;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) || /[\\/:*?"<>|]/.test(ch);
    });
}
function clearHttpSelection() {
  try { sessionStorage.removeItem(selectionKey); } catch { /* Storage may be unavailable. */ }
}
export function httpClientId(): string { return documentClientId; }
export async function restoreHttpSelection(client: WorkspaceClient): Promise<void> {
  let selection: { root?: string; taskId?: string } | null;
  try { selection = JSON.parse(sessionStorage.getItem(selectionKey) ?? "null"); }
  catch { clearHttpSelection(); return; }
  if (typeof selection?.root !== "string") return;
  try { await client.call("load_existing_project", { root: selection.root }); }
  catch { clearHttpSelection(); return; }
  if (typeof selection.taskId === "string") {
    try { await client.call("workspace_snapshot", { taskId: selection.taskId }); }
    catch { clearHttpSelection(); }
  }
}
export function createHttpClient(initial: Capabilities & { session_token: string }, clientId = httpClientId()): WorkspaceClient {
  let sessionToken = initial.session_token;
  let refreshInFlight: Promise<string | null> | null = null;
  const sessionHeaders = () => ({ "X-Entwurf-Session": sessionToken, "X-Entwurf-Client": clientId });
  const updateSessionToken = (body: unknown): string | null => {
    const token = body && typeof body === "object" ? (body as { session_token?: unknown }).session_token : null;
    if (typeof token !== "string" || !token) return null;
    sessionToken = token;
    return token;
  };
  function refreshSession(): Promise<string | null> {
    if (!refreshInFlight) {
      refreshInFlight = (async () => {
        try {
          const response = await fetch("/api/bootstrap", { headers: sessionHeaders(), credentials: "same-origin" });
          if (!response.ok) return null;
          return updateSessionToken(await response.json().catch(() => null));
        } catch { return null; }
      })().finally(() => { refreshInFlight = null; });
    }
    return refreshInFlight;
  }
  const send = (path: string, init: RequestInit = {}) => fetch(path, { ...init, headers: { ...sessionHeaders(), ...init.headers }, credentials: "same-origin" });
  async function fetchWithAuth(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await send(path, init);
    if (response.status !== 401 || path === "/api/bootstrap") return response;
    const token = await refreshSession();
    return token ? send(path, init) : response;
  }
  async function request(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await fetchWithAuth(path, init);
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(body?.error ?? `本地服务返回 ${response.status}`);
    }
    const body = await response.json();
    if (path === "/api/bootstrap") updateSessionToken(body);
    return body;
  }
  const command = async (name: string, args?: unknown) => {
    const result = await request("/api/command", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command: name, args: args ?? {} }) });
    const snapshot = result as WorkspaceSnapshot | null;
    if (snapshot?.project && typeof snapshot.root === "string") {
      try { sessionStorage.setItem(selectionKey, JSON.stringify({ root: snapshot.root, taskId: snapshot.selected_task_id ?? undefined })); }
      catch { /* Selection persistence is best-effort. */ }
    }
    return result;
  };
  async function call(name: keyof Commands, args: unknown): Promise<unknown> {
    switch (name) {
      case "open_automation_setup": window.open("/pair.html", "_blank", "noopener,noreferrer"); return null;
      case "import_generated_image": {
        const { bytes, ...metadata } = args as Commands["import_generated_image"][0];
        const body = new FormData();
        body.append("files", new Blob([new Uint8Array(bytes)], { type: metadata.mimeType }), "generated-image");
        const uploaded = await request("/api/uploads", { method: "POST", body }) as { path: string }[];
        if (!uploaded[0]?.path) throw new Error("生成图片暂存失败，请重试导入。");
        let result: unknown;
        let importError: unknown;
        try { result = await command(name, { ...metadata, path: uploaded[0].path }); }
        catch (error) { importError = error; }
        try { await command("discard_uploads", { paths: uploaded.map(file => file.path) }); }
        catch (cleanupError) { throw new Error(`${importError instanceof Error ? `${importError.message}；` : ""}清理暂存图片失败：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`); }
        if (importError !== undefined) throw importError;
        return result;
      }
      case "bootstrap": return request("/api/bootstrap");
      case "choose_directory": return `/projects/${crypto.randomUUID()}`;
      case "choose_ir_file": case "choose_result_file": return chooseJson();
      case "choose_sources": {
        const files = (args as Commands["choose_sources"][0])?.files ?? await chooseFiles(sourceAccept, true);
        if (!files.length) return [];
        if (files.length > 64) throw new Error("一次最多添加 64 个资料文件。");
        const empty = files.find(file => file.size === 0);
        if (empty) throw new Error(`不能添加空文件：${empty.name}`);
        if (files.some(file => file.size > 32 * 1024 * 1024)) throw new Error("每个资料文件不得超过 32 MiB。");
        const invalidName = files.find(file => !portableUploadName(file.name));
        if (invalidName) throw new Error(`文件名不能用于本机保存：${invalidName.name}。请改名后重试。`);
        const body = new FormData(); for (const file of files) body.append("files", file);
        const result = await request("/api/uploads", { method: "POST", body }) as { path: string }[];
        return result.map(file => file.path);
      }
      case "import_note_text": {
        const { taskId, text } = args as Commands["import_note_text"][0];
        const bytes = new TextEncoder().encode(text);
        if (!text.trim() || text.includes("\0") || bytes.length > 128 * 1024) throw new Error("笔记正文须为非空文本，且不超过 128 KiB。");
        const body = new FormData();
        body.append("files", new File([bytes], "笔记内容.md", { type: "text/markdown" }));
        const staged = await request("/api/uploads", { method: "POST", body }) as { path: string }[];
        const paths = staged.map(file => file.path);
        try {
          if (paths.length !== 1 || !paths[0]) throw new Error("暂存笔记失败。");
          return await command("import_sources", { taskId, paths });
        } finally {
          if (paths.length) {
            try { await command("discard_uploads", { paths }); }
            catch { /* Cleanup must not replace the import outcome. */ }
          }
        }
      }
      case "copy_prompt": {
        const snapshot = await command("workspace_snapshot", args) as WorkspaceSnapshot;
        if (!snapshot.handoff) throw new Error("请先生成 TaskEnvelope。");
        await navigator.clipboard.writeText(snapshot.handoff.markdown); return null;
      }
      case "open_chatgpt": window.open("https://chatgpt.com/", "_blank", "noopener,noreferrer"); return null;
      case "open_chatgpt_images": window.open("https://chatgpt.com/images", "_blank", "noopener,noreferrer"); return null;
      case "open_export": {
        const { taskId, kind, index = 0 } = args as Commands["open_export"][0];
        const snapshot = await command("workspace_snapshot", { taskId }) as WorkspaceSnapshot;
        if (!snapshot.current_version) throw new Error("当前任务没有可导出的版本。");
        const query = new URLSearchParams({ task_id: taskId, version_id: snapshot.current_version.id, kind, index: String(index) });
        const response = await fetchWithAuth(`/api/artifacts?${query}`);
        if (!response.ok) throw new Error((await response.json()).error ?? "下载导出文件失败。");
        const filename = kind === "ir" ? "knowledge.ir.json" : kind === "manifest" ? "manifest.json" : `page-${index + 1}.${kind}`;
        download(new Uint8Array(await response.arrayBuffer()), filename, response.headers.get("Content-Type") ?? undefined); return null;
      }
      case "export_diagnostics": {
        const result = await command(name);
        download(JSON.stringify(result, null, 2), "entwurf-diagnostics.json", "application/json");
        return "entwurf-diagnostics.json";
      }
      default: return command(name, args);
    }
  }
  return { available: true, runtime: "local-http", projects: () => request("/api/projects") as Promise<{ root: string; name: string; id: string }[]>, call: call as WorkspaceClient["call"] };
}
