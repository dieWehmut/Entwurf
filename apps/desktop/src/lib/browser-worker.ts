import { BrowserStore, type ActiveProject, type StoredWorkspace, type WorkspaceMeta } from "./browser-store";

export interface BrowserCore {
  default(options: { module_or_path: URL }): Promise<unknown>;
  browser_reset(): void;
  browser_put_file(path: string, bytes: Uint8Array): void;
  browser_delete_file(path: string): void;
  browser_get_file(path: string): Uint8Array;
  browser_list_files(): string;
  browser_call(command: string, args: string): string;
}
export interface BrowserStoreLike {
  readMeta(): Promise<WorkspaceMeta>;
  read(): Promise<StoredWorkspace>;
  commit(expectedRevision: number, changed: Map<string, Uint8Array>, active: ActiveProject | null, deleted?: Iterable<string>): Promise<void>;
}
export interface WorkerRequest { id: number; type: "call" | "upload" | "read" | "artifact" | "generated_image"; command?: string; args?: unknown; cleanupPaths?: string[]; path?: string; files?: { path: string; bytes: Uint8Array }[] }
export interface WorkerScope { onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null; postMessage(value: unknown): void; location: Location }

function equalBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
function sameActive(a: ActiveProject | null, b: ActiveProject | null) {
  return (a?.root ?? null) === (b?.root ?? null) && (a?.taskId ?? null) === (b?.taskId ?? null);
}
function attachCause(error: unknown, cause: unknown): unknown {
  if (error instanceof Error && cause !== undefined && error.cause === undefined) {
    try { error.cause = cause; } catch { /* keep the primary error */ }
  }
  return error;
}

export function createBrowserWorker(store: BrowserStoreLike, loadCore: () => Promise<BrowserCore>, post: (value: unknown) => void) {
  let core: BrowserCore | undefined;
  let active: ActiveProject | null = null;
  let loadedRevision = -1;
  let persistedActive: ActiveProject | null = null;
  let persistedFiles = new Map<string, Uint8Array>();
  let queue = Promise.resolve();
  const initialized = (async () => { core = await loadCore(); })();
  const wasm = () => {
    if (!core) throw new Error("浏览器计算服务尚未初始化。");
    return core;
  };

  async function restore(stored: StoredWorkspace) {
    const initial = loadedRevision < 0;
    const engine = wasm();
    try {
      engine.browser_reset();
      for (const [path, bytes] of stored.files) engine.browser_put_file(path, bytes);
    } catch (error) {
      // The VM is only partially rebuilt. Force the next request to restore
      // again rather than diffing against a baseline this VM never held.
      loadedRevision = -1;
      throw error;
    }
    persistedFiles = new Map(stored.files);
    loadedRevision = stored.revision;
    const storedActive = stored.active ? { ...stored.active } : null;
    // Each tab keeps its own project. The persisted selection is only a startup
    // default, never authority to redirect another tab's create_task command.
    active = initial ? storedActive : active;
    persistedActive = storedActive ? { ...storedActive } : null;
    if (!active) return;
    try {
      engine.browser_call("load_existing_project", JSON.stringify({ root: active.root }));
      if (active.taskId) engine.browser_call("workspace_snapshot", JSON.stringify({ taskId: active.taskId }));
    } catch {
      // One unopenable persisted project must not fail every later command.
      active = null;
      try {
        await store.commit(loadedRevision, new Map(), null);
        loadedRevision += 1;
        persistedActive = null;
      } catch {
        // Another window changed storage (or it is unavailable); a later
        // revision change reloads from persisted state.
        persistedActive = null;
      }
    }
  }

  /** Diff the live VM against the last committed baseline without rereading IndexedDB. */
  function collectChanges(candidates?: ReadonlySet<string>) {
    const engine = wasm();
    const paths = JSON.parse(engine.browser_list_files()) as string[];
    const present = new Set(paths);
    const deleted: string[] = [];
    for (const path of persistedFiles.keys()) if (!present.has(path)) deleted.push(path);
    const changed = new Map<string, Uint8Array>();
    for (const path of paths) {
      if (candidates && !candidates.has(path)) continue;
      const bytes = engine.browser_get_file(path);
      const known = persistedFiles.get(path);
      if (!known || !equalBytes(known, bytes)) changed.set(path, bytes);
    }
    return { changed, deleted };
  }

  async function execute(request: WorkerRequest): Promise<unknown> {
    await initialized;
    const engine = wasm();
    const meta = await store.readMeta();
    if (loadedRevision !== meta.revision) await restore(await store.read());
    const previousActive = active;
    if (request.type === "read") return engine.browser_get_file(request.path!);
    if (request.type === "generated_image") {
      const path = JSON.parse(engine.browser_call("generated_image_path", JSON.stringify(request.args))) as string;
      return engine.browser_get_file(path);
    }
    if (request.type === "artifact") {
      const path = JSON.parse(engine.browser_call("artifact_path", JSON.stringify(request.args))) as string;
      return { path, bytes: engine.browser_get_file(path) };
    }
    let result: unknown;
    let commandError: unknown;
    try {
      if (request.type === "upload") {
        for (const file of request.files ?? []) engine.browser_put_file(file.path, file.bytes);
        result = null;
      } else {
        for (const file of request.files ?? []) engine.browser_put_file(file.path, file.bytes);
        result = JSON.parse(engine.browser_call(request.command!, JSON.stringify(request.args ?? {})));
        const snapshot = result as { root?: string; selected_task_id?: string | null } | null;
        if (snapshot?.root) active = { root: snapshot.root, ...(snapshot.selected_task_id ? { taskId: snapshot.selected_task_id } : {}) };
        if (request.command === "import_sources" || request.command === "import_style_images") {
          for (const path of (request.args as { paths: string[] }).paths) if (path.startsWith("/uploads/")) engine.browser_delete_file(path);
        }
      }
    } catch (error) { commandError = error; }
    finally {
      try {
        const retained = new Set(JSON.parse(engine.browser_list_files()) as string[]);
        for (const path of request.cleanupPaths ?? []) if (path.startsWith("/uploads/") && retained.has(path)) engine.browser_delete_file(path);
      } catch (error) { if (commandError === undefined) commandError = error; }
    }
    if (commandError !== undefined) {
      // Failed commands are never persisted; reset the VM to the last committed state.
      try {
        active = previousActive;
        await restore({ revision: loadedRevision, active: persistedActive, files: persistedFiles });
      } catch (rollbackError) {
        loadedRevision = -1;
        throw attachCause(commandError, rollbackError);
      }
      throw commandError;
    }
    const candidates = request.type === "upload" ? new Set((request.files ?? []).map(file => file.path)) : undefined;
    const { changed, deleted } = collectChanges(candidates);
    if (changed.size || deleted.length || !sameActive(persistedActive, active)) {
      try {
        await store.commit(loadedRevision, changed, active, deleted);
      } catch (error) {
        try {
          active = previousActive;
          await restore(await store.read());
        } catch (rollbackError) {
          loadedRevision = -1;
          throw attachCause(error, rollbackError);
        }
        throw error;
      }
      for (const path of deleted) persistedFiles.delete(path);
      for (const [path, bytes] of changed) persistedFiles.set(path, bytes);
      persistedActive = active ? { ...active } : null;
      loadedRevision += 1;
    }
    return result;
  }

  function handleMessage(event: MessageEvent<WorkerRequest>) {
    const request = event.data;
    queue = queue.then(async () => {
      try { post({ id: request.id, result: await execute(request) }); }
      catch (error) { post({ id: request.id, error: error instanceof Error ? error.message : String(error) }); }
    });
  }

  return { initialized, execute, handleMessage };
}

function isDedicatedWorker() {
  return typeof self !== "undefined"
    && typeof (self as unknown as { importScripts?: unknown }).importScripts === "function"
    && typeof (self as unknown as { postMessage?: unknown }).postMessage === "function";
}

if (isDedicatedWorker()) {
  const context = self as unknown as WorkerScope;
  const database = new BrowserStore();
  const worker = createBrowserWorker(database, async () => {
    // Public assets stay outside the JS bundle; BASE_URL also works on project Pages.
    const base = new URL(import.meta.env.BASE_URL, context.location.origin);
    const moduleUrl = new URL("wasm/entwurf_wasm.js", base);
    const module = await import(/* @vite-ignore */ moduleUrl.href) as BrowserCore;
    await module.default({ module_or_path: new URL("wasm/entwurf_wasm_bg.wasm", base) });
    return module;
  }, value => context.postMessage(value));
  context.onmessage = event => worker.handleMessage(event);
}
