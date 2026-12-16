import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { BrowserStore, StaleWriteError } from "./browser-store";

const storeName = () => `test-${crypto.randomUUID()}`;

describe("persistent browser filesystem", () => {
  it("restores original bytes and project selection after reopening", async () => {
    const name = storeName();
    const first = new BrowserStore(name);
    const before = await first.read();
    await first.commit(before.revision, new Map([["/projects/p/source.png", new Uint8Array([0, 127, 255])]]), { root: "/projects/p", taskId: "task-a" });
    const reopened = await new BrowserStore(name).read();
    expect(reopened.revision).toBe(1);
    expect(reopened.files.get("/projects/p/source.png")).toEqual(new Uint8Array([0, 127, 255]));
    expect(reopened.active).toEqual({ root: "/projects/p", taskId: "task-a" });
  });

  it("reads revision and selection with a meta-only transaction", async () => {
    const store = new BrowserStore(storeName());
    expect(await store.readMeta()).toEqual({ revision: 0, active: null });
    await store.commit(0, new Map([["/a", new Uint8Array([1])]]), { root: "/projects/p", taskId: "task-a" });
    expect(await store.readMeta()).toEqual({ revision: 1, active: { root: "/projects/p", taskId: "task-a" } });
  });

  it("rejects a concurrent stale commit without damaging the winning files", async () => {
    const store = new BrowserStore(storeName());
    const before = await store.read();
    await store.commit(before.revision, new Map([["/winner", new Uint8Array([42])]]), null);
    await expect(store.commit(before.revision, new Map([["/loser", new Uint8Array([99])]]), null, ["/winner"])).rejects.toBeInstanceOf(StaleWriteError);
    const current = await store.read();
    expect(current.revision).toBe(1);
    expect([...current.files.keys()]).toEqual(["/winner"]);
    expect(current.files.get("/winner")).toEqual(new Uint8Array([42]));
  });

  it("commits only changed and deleted paths without clearing untouched files", async () => {
    const store = new BrowserStore(storeName());
    await store.commit(0, new Map([
      ["/keep", new Uint8Array([1])],
      ["/change", new Uint8Array([2])],
      ["/remove", new Uint8Array([3])],
    ]), null);
    const clear = vi.spyOn(IDBObjectStore.prototype, "clear");
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    const remove = vi.spyOn(IDBObjectStore.prototype, "delete");
    try {
      await store.commit(1, new Map([
        ["/change", new Uint8Array([9])],
        ["/new", new Uint8Array([4])],
      ]), { root: "/projects/p" }, ["/remove"]);
      expect(clear).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0][0]).toBe("/remove");
      const keys = put.mock.calls.map(call => call[1]);
      expect(keys).toHaveLength(3);
      expect(keys).toEqual(expect.arrayContaining(["/change", "/new", "state"]));
      expect(keys).not.toContain("/keep");
      expect(keys).not.toContain("/remove");
      const current = await store.read();
      expect(current.revision).toBe(2);
      expect(current.active).toEqual({ root: "/projects/p" });
      expect([...current.files.keys()].sort()).toEqual(["/change", "/keep", "/new"]);
      expect(current.files.get("/keep")).toEqual(new Uint8Array([1]));
      expect(current.files.get("/change")).toEqual(new Uint8Array([9]));
      expect(current.files.get("/new")).toEqual(new Uint8Array([4]));
    } finally {
      clear.mockRestore();
      put.mockRestore();
      remove.mockRestore();
    }
  });

  it("removes deleted files with the next revision and preserves other files", async () => {
    const store = new BrowserStore(storeName());
    await store.commit(0, new Map([["/old", new Uint8Array([1])], ["/stay", new Uint8Array([5])]]), null);
    await store.commit(1, new Map([["/new", new Uint8Array([2])]]), null, ["/old"]);
    const current = await store.read();
    expect(current.revision).toBe(2);
    expect([...current.files.keys()].sort()).toEqual(["/new", "/stay"]);
  });

  it("updates only the selection when the incremental file diff is empty", async () => {
    const store = new BrowserStore(storeName());
    await store.commit(0, new Map([["/a", new Uint8Array([1])]]), null);
    await store.commit(1, new Map(), { root: "/projects/p", taskId: "task-b" }, []);
    const current = await store.read();
    expect(current.revision).toBe(2);
    expect(current.files.get("/a")).toEqual(new Uint8Array([1]));
    expect(current.active).toEqual({ root: "/projects/p", taskId: "task-b" });
  });

  it("does not cache a rejected open promise or a synchronous open failure", async () => {
    const store = new BrowserStore(storeName());
    const realOpen = indexedDB.open.bind(indexedDB);
    let attempts = 0;
    const request = { error: new Error("open failed") } as unknown as IDBOpenDBRequest;
    const spy = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      attempts += 1;
      if (attempts === 1) {
        queueMicrotask(() => { (request.onerror as ((event: Event) => void) | null)?.call(request, new Event("error")); });
        return request;
      }
      return realOpen(name, version);
    });
    try {
      await expect(store.readMeta()).rejects.toThrow("open failed");
      await expect(store.readMeta()).resolves.toEqual({ revision: 0, active: null });
      expect(attempts).toBe(2);
    } finally {
      spy.mockRestore();
    }
    const throwing = vi.spyOn(indexedDB, "open").mockImplementation(() => { throw new Error("denied"); });
    const fresh = new BrowserStore(storeName());
    try {
      await expect(fresh.readMeta()).rejects.toThrow("denied");
      await expect(fresh.readMeta()).rejects.toThrow("denied");
      expect(throwing).toHaveBeenCalledTimes(2);
    } finally {
      throwing.mockRestore();
    }
  });

  it("clears the cached promise on blocked open and closes a late connection", async () => {
    const store = new BrowserStore(storeName());
    const realOpen = indexedDB.open.bind(indexedDB);
    const close = vi.fn();
    const request = { error: null, result: { close } } as unknown as IDBOpenDBRequest;
    let attempts = 0;
    const spy = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      attempts += 1;
      if (attempts === 1) {
        queueMicrotask(() => { (request.onblocked as ((event: Event) => void) | null)?.call(request, new Event("blocked")); });
        return request;
      }
      return realOpen(name, version);
    });
    try {
      await expect(store.readMeta()).rejects.toThrow("数据库正在其他窗口升级");
      (request.onsuccess as ((event: Event) => void) | null)?.call(request, new Event("success"));
      expect(close).toHaveBeenCalledTimes(1);
      await expect(store.readMeta()).resolves.toEqual({ revision: 0, active: null });
      expect(attempts).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("drops the cached connection on close or version change", async () => {
    const store = new BrowserStore(storeName());
    const connections = [0, 1, 2].map(() => {
      const close = vi.fn();
      const readRequest: { result?: unknown; onsuccess?: (event: Event) => void } = {};
      const transaction: Record<string, unknown> = {
        objectStore: () => ({
          get: () => {
            queueMicrotask(() => {
              readRequest.result = undefined;
              readRequest.onsuccess?.(new Event("success"));
              (transaction.oncomplete as (() => void) | undefined)?.();
            });
            return readRequest;
          },
        }),
        oncomplete: undefined,
      };
      return { close, db: { close, transaction: vi.fn(() => transaction) } };
    });
    let attempts = 0;
    const spy = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      const connection = connections[attempts++];
      const request: { result?: unknown; onsuccess?: (event: Event) => void } = {};
      queueMicrotask(() => {
        request.result = connection.db;
        request.onsuccess?.(new Event("success"));
      });
      return request as unknown as IDBOpenDBRequest;
    });
    try {
      await expect(store.readMeta()).resolves.toEqual({ revision: 0, active: null });
      expect(attempts).toBe(1);
      (connections[0].db as unknown as { onclose?: (event: Event) => void }).onclose?.(new Event("close"));
      expect(connections[0].close).toHaveBeenCalledTimes(1);
      await expect(store.readMeta()).resolves.toEqual({ revision: 0, active: null });
      expect(attempts).toBe(2);
      (connections[1].db as unknown as { onversionchange?: (event: Event) => void }).onversionchange?.(new Event("versionchange"));
      expect(connections[1].close).toHaveBeenCalledTimes(1);
      await expect(store.readMeta()).resolves.toEqual({ revision: 0, active: null });
      expect(attempts).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });
});
