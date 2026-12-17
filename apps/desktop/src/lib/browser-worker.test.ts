import { describe, expect, it } from "vitest";
import { StaleWriteError, type ActiveProject, type StoredWorkspace, type WorkspaceMeta } from "./browser-store";
import { createBrowserWorker, type BrowserCore, type BrowserStoreLike, type WorkerRequest } from "./browser-worker";

const encode = (text: string) => Uint8Array.from(new TextEncoder().encode(text));

class MemoryStore implements BrowserStoreLike {
  revision = 0;
  active: ActiveProject | null = null;
  files = new Map<string, Uint8Array>();
  metaReads = 0;
  reads = 0;
  commits: { expectedRevision: number; changed: Map<string, Uint8Array>; active: ActiveProject | null; deleted: string[] }[] = [];
  commitError: Error | undefined;
  readError: Error | undefined;

  async readMeta(): Promise<WorkspaceMeta> {
    this.metaReads += 1;
    await Promise.resolve();
    return { revision: this.revision, active: this.active ? { ...this.active } : null };
  }

  async read(): Promise<StoredWorkspace> {
    this.reads += 1;
    await Promise.resolve();
    if (this.readError) throw this.readError;
    return {
      revision: this.revision,
      active: this.active ? { ...this.active } : null,
      files: new Map([...this.files].map(([path, bytes]) => [path, new Uint8Array(bytes)])),
    };
  }

  async commit(expectedRevision: number, changed: Map<string, Uint8Array>, active: ActiveProject | null, deleted: Iterable<string> = []): Promise<void> {
    await Promise.resolve();
    if (this.commitError) throw this.commitError;
    if (expectedRevision !== this.revision) throw new StaleWriteError();
    const removed = [...deleted];
    for (const path of removed) this.files.delete(path);
    for (const [path, bytes] of changed) this.files.set(path, new Uint8Array(bytes));
    this.active = active ? { ...active } : null;
    this.revision += 1;
    this.commits.push({
      expectedRevision,
      changed: new Map([...changed].map(([path, bytes]) => [path, new Uint8Array(bytes)])),
      active: active ? { ...active } : null,
      deleted: removed,
    });
  }
}

class FakeCore implements BrowserCore {
  files = new Map<string, Uint8Array>();
  calls: { command: string; args: any }[] = [];
  resets = 0;
  onCall: (command: string, args: any, core: FakeCore) => unknown = () => null;

  async default() { return undefined; }
  browser_reset() { this.resets += 1; this.files.clear(); }
  browser_put_file(path: string, bytes: Uint8Array) { this.files.set(path, new Uint8Array(bytes)); }
  browser_delete_file(path: string) { if (!this.files.delete(path)) throw new Error(`missing ${path}`); }
  browser_get_file(path: string) {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`missing ${path}`);
    return new Uint8Array(bytes);
  }
  browser_list_files() { return JSON.stringify([...this.files.keys()]); }
  browser_call(command: string, argsJson: string) {
    const args = JSON.parse(argsJson);
    this.calls.push({ command, args });
    return JSON.stringify(this.onCall(command, args, this) ?? null);
  }

  loadOk(command: string, args: any, taskId = "a") {
    if (command === "load_existing_project") return { root: args.root, selected_task_id: args.taskId ?? null };
    if (command === "workspace_snapshot") return { root: "/projects/p", selected_task_id: args.taskId ?? taskId };
    if (command === "list_projects") return [];
    return null;
  }
}

describe("browser worker persistence", () => {
  it("does not let one unopenable persisted active project block later commands", async () => {
    const store = new MemoryStore();
    store.revision = 1;
    store.files.set("/projects/broken/project.json", encode("broken"));
    store.active = { root: "/projects/broken", taskId: "task-1" };
    const core = new FakeCore();
    core.onCall = command => {
      if (command === "load_existing_project") throw new Error("corrupt project");
      if (command === "list_projects") return [{ root: "/projects/ok", name: "OK", id: "id" }];
      return null;
    };
    const worker = createBrowserWorker(store, async () => core, () => {});

    await expect(worker.execute({ id: 1, type: "call", command: "list_projects" })).resolves.toEqual([{ root: "/projects/ok", name: "OK", id: "id" }]);
    expect(core.calls.filter(call => call.command === "load_existing_project")).toHaveLength(1);
    expect(store.revision).toBe(2);
    expect(store.active).toBeNull();
    expect(store.commits).toHaveLength(1);
    expect(store.commits[0].expectedRevision).toBe(1);
    expect(store.commits[0].changed.size).toBe(0);
    expect(store.commits[0].deleted).toEqual([]);
    expect(store.reads).toBe(1);

    await expect(worker.execute({ id: 2, type: "call", command: "list_projects" })).resolves.toEqual([{ root: "/projects/ok", name: "OK", id: "id" }]);
    expect(core.calls.filter(call => call.command === "load_existing_project")).toHaveLength(1);
    expect(store.reads).toBe(1);
    expect(store.revision).toBe(2);
  });

  it("keeps working when clearing the unopenable active selection cannot be persisted", async () => {
    const store = new MemoryStore();
    store.revision = 1;
    store.files.set("/projects/broken/project.json", encode("broken"));
    store.active = { root: "/projects/broken" };
    store.commitError = new Error("quota exceeded");
    const core = new FakeCore();
    core.onCall = command => {
      if (command === "load_existing_project") throw new Error("corrupt project");
      if (command === "list_projects") return [];
      return null;
    };
    const worker = createBrowserWorker(store, async () => core, () => {});

    await expect(worker.execute({ id: 1, type: "call", command: "list_projects" })).resolves.toEqual([]);
    await expect(worker.execute({ id: 2, type: "call", command: "list_projects" })).resolves.toEqual([]);
    expect(core.calls.filter(call => call.command === "load_existing_project")).toHaveLength(1);
    expect(store.revision).toBe(1);
  });

  it("does not commit failed commands and keeps the original command error", async () => {
    const store = new MemoryStore();
    store.revision = 1;
    store.files.set("/projects/p/project.json", encode("old"));
    store.files.set("/projects/p/original", encode("keep"));
    store.active = { root: "/projects/p", taskId: "a" };
    store.commitError = new Error("commit failed");
    const core = new FakeCore();
    core.onCall = (command, args, self) => {
      if (command === "broken") {
        self.browser_put_file("/projects/p/project.json", encode("partial"));
        self.browser_put_file("/projects/p/stray", encode("stray"));
        self.browser_delete_file("/projects/p/original");
        throw new Error("command failed");
      }
      if (command === "ok") {
        self.browser_put_file("/projects/p/new", encode("new"));
        return { root: "/projects/p", selected_task_id: "a" };
      }
      return self.loadOk(command, args);
    };
    const worker = createBrowserWorker(store, async () => core, () => {});

    await expect(worker.execute({ id: 1, type: "call", command: "broken" })).rejects.toThrow("command failed");
    expect(store.commits).toHaveLength(0);
    expect(store.revision).toBe(1);
    expect(store.files.get("/projects/p/project.json")).toEqual(encode("old"));
    expect(store.files.has("/projects/p/stray")).toBe(false);
    expect(core.files.get("/projects/p/project.json")).toEqual(encode("old"));
    expect(core.files.has("/projects/p/stray")).toBe(false);
    expect(core.files.get("/projects/p/original")).toEqual(encode("keep"));

    store.commitError = undefined;
    await expect(worker.execute({ id: 2, type: "call", command: "ok" })).resolves.toEqual({ root: "/projects/p", selected_task_id: "a" });
    expect(store.commits).toHaveLength(1);
    expect(store.commits[0].expectedRevision).toBe(1);
    expect([...store.commits[0].changed.keys()].sort()).toEqual(["/projects/p/new"]);
  });

  it("forces a restore on the next request when commit rollback cannot read storage", async () => {
    const store = new MemoryStore();
    store.revision = 1;
    store.files.set("/projects/p/project.json", encode("old"));
    store.active = { root: "/projects/p", taskId: "a" };
    const core = new FakeCore();
    core.onCall = (command, args, self) => {
      if (command === "mutate") {
        self.browser_put_file("/projects/p/project.json", encode("new"));
        store.commitError = new Error("disk full");
        store.readError = new Error("read failed");
        return { root: "/projects/p", selected_task_id: "a" };
      }
      return self.loadOk(command, args);
    };
    const worker = createBrowserWorker(store, async () => core, () => {});

    const failure = await worker.execute({ id: 1, type: "call", command: "mutate" }).then(() => undefined, error => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("disk full");
    expect((failure as Error).cause).toMatchObject({ message: "read failed" });
    expect(store.revision).toBe(1);
    expect(core.files.get("/projects/p/project.json")).toEqual(encode("new"));
    expect(store.reads).toBe(2);

    store.commitError = undefined;
    store.readError = undefined;
    await expect(worker.execute({ id: 2, type: "read", path: "/projects/p/project.json" })).resolves.toEqual(encode("old"));
    expect(store.reads).toBe(3);
    expect(core.files.get("/projects/p/project.json")).toEqual(encode("old"));
  });

  it("restores again instead of committing bogus deletions when rebuilding files fails", async () => {
    const store = new MemoryStore();
    store.revision = 1;
    store.files.set("/projects/p/project.json", encode("old"));
    store.files.set("/keep", encode("keep"));
    store.active = { root: "/projects/p", taskId: "a" };
    const core = new FakeCore();
    core.onCall = (command, args) => core.loadOk(command, args);
    const put = core.browser_put_file.bind(core);
    let failRestore = false;
    let puts = 0;
    core.browser_put_file = (path, bytes) => {
      if (failRestore && ++puts >= 2) throw new Error("memory exhausted");
      put(path, bytes);
    };
    const worker = createBrowserWorker(store, async () => core, () => {});

    await expect(worker.execute({ id: 1, type: "call", command: "noop" })).resolves.toBeNull();
    expect(store.reads).toBe(1);

    store.revision = 2;
    store.files.set("/projects/p/project.json", encode("updated"));
    store.files.set("/keep", encode("updated-keep"));
    store.files.set("/extra", encode("extra"));
    failRestore = true;
    puts = 0;

    await expect(worker.execute({ id: 2, type: "call", command: "noop" })).rejects.toThrow("memory exhausted");
    expect(store.commits).toHaveLength(0);
    expect(store.revision).toBe(2);
    expect(store.files.get("/keep")).toEqual(encode("updated-keep"));
    expect(store.files.get("/extra")).toEqual(encode("extra"));

    failRestore = false;
    await expect(worker.execute({ id: 3, type: "call", command: "noop" })).resolves.toBeNull();
    expect(store.reads).toBe(3);
    expect(store.commits).toHaveLength(0);
    expect(store.files.get("/keep")).toEqual(encode("updated-keep"));
    expect(store.files.has("/projects/p/project.json")).toBe(true);
    expect(core.files.get("/keep")).toEqual(encode("updated-keep"));
    expect(core.files.get("/projects/p/project.json")).toEqual(encode("updated"));
    expect(core.files.get("/extra")).toEqual(encode("extra"));
  });

  it("commits only changed and deleted paths and checks revisions with meta only", async () => {
    const store = new MemoryStore();
    store.revision = 3;
    store.files.set("/projects/p/project.json", encode("project"));
    store.files.set("/keep", encode("keep"));
    store.files.set("/change", encode("before"));
    store.files.set("/remove", encode("gone"));
    store.active = { root: "/projects/p", taskId: "a" };
    const core = new FakeCore();
    core.onCall = (command, args, self) => {
      if (command === "edit") {
        self.browser_put_file("/change", encode("after"));
        self.browser_put_file("/new", encode("new"));
        self.browser_delete_file("/remove");
        self.browser_put_file("/projects/p/project.json", encode("project"));
        return { root: "/projects/p", selected_task_id: "a" };
      }
      return self.loadOk(command, args);
    };
    const worker = createBrowserWorker(store, async () => core, () => {});

    await expect(worker.execute({ id: 1, type: "read", path: "/keep" })).resolves.toEqual(encode("keep"));
    expect(store.reads).toBe(1);
    expect(store.metaReads).toBe(1);

    await expect(worker.execute({ id: 2, type: "call", command: "edit" })).resolves.toEqual({ root: "/projects/p", selected_task_id: "a" });
    expect(store.reads).toBe(1);
    expect(store.metaReads).toBe(2);
    expect(store.commits).toHaveLength(1);
    expect(store.commits[0].expectedRevision).toBe(3);
    expect([...store.commits[0].changed.keys()].sort()).toEqual(["/change", "/new"]);
    expect(store.commits[0].deleted).toEqual(["/remove"]);
    expect(store.revision).toBe(4);
    expect(store.files.get("/keep")).toEqual(encode("keep"));
    expect(store.files.get("/change")).toEqual(encode("after"));
    expect(store.files.get("/new")).toEqual(encode("new"));
    expect(store.files.has("/remove")).toBe(false);

    await expect(worker.execute({ id: 3, type: "call", command: "workspace_snapshot", args: { taskId: "a" } })).resolves.toEqual({ root: "/projects/p", selected_task_id: "a" });
    expect(store.reads).toBe(1);
    expect(store.commits).toHaveLength(1);
    expect(store.revision).toBe(4);
  });

  it("tracks uploaded and cleaned-up files incrementally", async () => {
    const store = new MemoryStore();
    const core = new FakeCore();
    const worker = createBrowserWorker(store, async () => core, () => {});

    await worker.execute({ id: 1, type: "upload", files: [{ path: "/uploads/tmp", bytes: encode("tmp") }] });
    expect(store.commits).toHaveLength(1);
    expect([...store.commits[0].changed.keys()]).toEqual(["/uploads/tmp"]);
    expect(store.commits[0].deleted).toEqual([]);
    expect(store.files.get("/uploads/tmp")).toEqual(encode("tmp"));
    expect(store.revision).toBe(1);

    await worker.execute({ id: 2, type: "upload", files: [{ path: "/uploads/transient", bytes: encode("x") }], cleanupPaths: ["/uploads/transient"] });
    expect(store.commits).toHaveLength(1);
    expect(store.files.has("/uploads/transient")).toBe(false);

    await worker.execute({ id: 3, type: "upload", files: [], cleanupPaths: ["/uploads/tmp"] });
    expect(store.commits).toHaveLength(2);
    expect(store.commits[1].changed.size).toBe(0);
    expect(store.commits[1].deleted).toEqual(["/uploads/tmp"]);
    expect(store.files.has("/uploads/tmp")).toBe(false);
    expect(store.revision).toBe(2);
  });

  it("persists a selection-only change with an empty file diff", async () => {
    const store = new MemoryStore();
    store.revision = 1;
    store.files.set("/projects/p/project.json", encode("project"));
    const core = new FakeCore();
    core.onCall = (command, args, self) => {
      if (command === "create_task") return { root: "/projects/p", selected_task_id: "task-1" };
      return self.loadOk(command, args);
    };
    const worker = createBrowserWorker(store, async () => core, () => {});

    await worker.execute({ id: 1, type: "call", command: "create_task", args: { title: "T" } });
    expect(store.commits).toHaveLength(1);
    expect(store.commits[0].expectedRevision).toBe(1);
    expect(store.commits[0].changed.size).toBe(0);
    expect(store.commits[0].deleted).toEqual([]);
    expect(store.commits[0].active).toEqual({ root: "/projects/p", taskId: "task-1" });
    expect(store.revision).toBe(2);
    expect(store.active).toEqual({ root: "/projects/p", taskId: "task-1" });
  });

  it("reloads files when another window advances the persisted revision", async () => {
    const store = new MemoryStore();
    store.revision = 1;
    store.files.set("/a", encode("one"));
    const core = new FakeCore();
    const worker = createBrowserWorker(store, async () => core, () => {});

    await expect(worker.execute({ id: 1, type: "read", path: "/a" })).resolves.toEqual(encode("one"));
    store.revision = 2;
    store.files.set("/a", encode("two"));
    store.files.set("/b", encode("b"));
    await expect(worker.execute({ id: 2, type: "read", path: "/a" })).resolves.toEqual(encode("two"));
    expect(store.reads).toBe(2);
    expect(store.metaReads).toBe(2);
    await expect(worker.execute({ id: 3, type: "read", path: "/b" })).resolves.toEqual(encode("b"));
    expect(store.reads).toBe(2);
  });

  it("reports queued command results and errors by request id", async () => {
    const store = new MemoryStore();
    const core = new FakeCore();
    core.onCall = command => {
      if (command === "fail") throw new Error("boom");
      if (command === "list_projects") return [];
      return null;
    };
    const posted: any[] = [];
    const worker = createBrowserWorker(store, async () => core, value => posted.push(value));
    const messages: WorkerRequest[] = [
      { id: 1, type: "call", command: "list_projects" },
      { id: 2, type: "call", command: "fail" },
    ];
    for (const request of messages) worker.handleMessage({ data: request } as MessageEvent<WorkerRequest>);
    await worker.initialized;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posted).toEqual([
      { id: 1, result: [] },
      { id: 2, error: "boom" },
    ]);
  });
});
