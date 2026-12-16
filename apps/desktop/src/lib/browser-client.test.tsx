import { File as NodeFile } from "node:buffer";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture } from "../../tests/protocol-fixture";
import { SourcesPage } from "../pages/WorkspacePages";
import type { Run } from "../App";
import { createBrowserClient } from "./browser-client";
import { extractBinary } from "./browser-extraction";
import type { WorkspaceClient } from "./workspace";

vi.mock("./browser-extraction", () => ({ extractBinary: vi.fn() }));
const mockExtractBinary = vi.mocked(extractBinary);

interface WorkerMessage {
  id: number;
  type: "call" | "upload" | "read" | "artifact" | "generated_image";
  command?: string;
  args?: any;
  cleanupPaths?: string[];
  files?: { path: string; bytes: Uint8Array }[];
}

const domFile = (name: string, content = "x") => new NodeFile([content], name) as unknown as File;

function setupBrowser(handler: (message: WorkerMessage) => unknown | Promise<unknown> = () => null) {
  const messages: WorkerMessage[] = [];
  class FakeWorker {
    onmessage?: (event: MessageEvent) => void;
    onerror?: () => void;
    postMessage = vi.fn((message: WorkerMessage) => {
      messages.push(message);
      void Promise.resolve().then(async () => {
        try {
          const result = await handler(message);
          this.onmessage?.({ data: { id: message.id, result } } as MessageEvent);
        } catch (error) {
          this.onmessage?.({ data: { id: message.id, error: error instanceof Error ? error.message : String(error) } } as MessageEvent);
        }
      });
    });
  }
  vi.stubGlobal("Worker", FakeWorker);
  return { client: createBrowserClient(), messages };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mockExtractBinary.mockReset();
});

describe("browser upload validation", () => {
  it("rejects more than 64 files before reading bytes", async () => {
    const { client, messages } = setupBrowser();
    const files = Array.from({ length: 65 }, (_, index) => domFile(`资料-${index}.md`));
    const reads = files.map(file => vi.spyOn(file, "arrayBuffer"));

    await expect(client.call("choose_sources", { files })).rejects.toThrow("一次最多添加 64 个资料文件。");
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(messages).toHaveLength(0);
  });

  it("rejects zero-byte files by name before reading bytes", async () => {
    const { client, messages } = setupBrowser();
    const valid = domFile("正常.md", "ok");
    const empty = domFile("空的资料.pdf", "");
    const validRead = vi.spyOn(valid, "arrayBuffer");
    const emptyRead = vi.spyOn(empty, "arrayBuffer");

    await expect(client.call("choose_sources", { files: [valid, empty] })).rejects.toThrow("不能添加空文件：空的资料.pdf");
    expect(validRead).not.toHaveBeenCalled();
    expect(emptyRead).not.toHaveBeenCalled();
    expect(messages).toHaveLength(0);
  });
});

describe("browser import upload cleanup", () => {
  it("passes cleanupPaths for staged sources and clears ownership after success", async () => {
    const snapshot = fixture();
    const { client, messages } = setupBrowser(message => {
      if (message.type === "upload") return null;
      if (message.command === "workspace_snapshot") return snapshot;
      if (message.command === "import_sources") return snapshot;
      return null;
    });
    mockExtractBinary.mockResolvedValue(null);

    const paths = await client.call("choose_sources", { files: [domFile("一.md"), domFile("二.md")] });
    expect(paths).toHaveLength(2);
    await expect(client.call("import_sources", { taskId: snapshot.selected_task_id!, paths })).resolves.toEqual(snapshot);

    const importMessage = messages.find(message => message.command === "import_sources");
    expect(importMessage?.cleanupPaths).toEqual(paths);

    await client.call("discard_uploads", { paths });
    expect(messages.at(-1)).toMatchObject({ type: "upload", files: [], cleanupPaths: [] });
  });

  it("passes cleanupPaths on a failed worker import and retries through discard_uploads", async () => {
    const snapshot = fixture();
    const { client, messages } = setupBrowser(message => {
      if (message.type === "upload") return null;
      if (message.command === "workspace_snapshot") return snapshot;
      if (message.command === "import_sources") throw new Error("worker import failed");
      return null;
    });
    mockExtractBinary.mockResolvedValue(null);

    const [path] = await client.call("choose_sources", { files: [domFile("失败.md")] });
    await expect(client.call("import_sources", { taskId: snapshot.selected_task_id!, paths: [path] })).rejects.toThrow("worker import failed");

    const importMessage = messages.find(message => message.command === "import_sources");
    expect(importMessage?.cleanupPaths).toEqual([path]);
    const cleanupUploads = messages.filter(message => message.type === "upload" && message.files?.length === 0);
    expect(cleanupUploads).toHaveLength(1);
    expect(cleanupUploads[0].cleanupPaths).toEqual([path]);

    await expect(client.call("discard_uploads", { paths: [path] })).resolves.toBeNull();
    expect(messages.at(-1)).toMatchObject({ type: "upload", files: [], cleanupPaths: [path] });
    await client.call("discard_uploads", { paths: [path] });
    expect(messages.at(-1)).toMatchObject({ type: "upload", files: [], cleanupPaths: [] });
  });

  it("retains staged uploads when pre-worker cleanup fails and lets discard_uploads retry", async () => {
    const snapshot = fixture();
    const original = new Error("extract failed");
    let failCleanup = true;
    const { client, messages } = setupBrowser(message => {
      if (message.type === "upload" && message.files?.length === 0 && failCleanup) throw new Error("cleanup failed");
      if (message.type === "upload") return null;
      if (message.command === "workspace_snapshot") return snapshot;
      return null;
    });
    mockExtractBinary.mockRejectedValueOnce(original);

    const [path] = await client.call("choose_sources", { files: [domFile("损坏.pdf")] });
    await expect(client.call("import_sources", { taskId: snapshot.selected_task_id!, paths: [path] })).rejects.toBe(original);

    const cleanupUploads = () => messages.filter(message => message.type === "upload" && message.files?.length === 0);
    expect(cleanupUploads()).toHaveLength(1);
    expect(cleanupUploads()[0].cleanupPaths).toEqual([path]);
    expect(messages.some(message => message.command === "import_sources")).toBe(false);

    await expect(client.call("discard_uploads", { paths: [path] })).rejects.toThrow("cleanup failed");
    expect(cleanupUploads().at(-1)?.cleanupPaths).toEqual([path]);

    failCleanup = false;
    await expect(client.call("discard_uploads", { paths: [path] })).resolves.toBeNull();
    expect(cleanupUploads().at(-1)?.cleanupPaths).toEqual([path]);
    await client.call("discard_uploads", { paths: [path] });
    expect(cleanupUploads().at(-1)?.cleanupPaths).toEqual([]);
  });

  it("retains ownership when register_extraction fails before the worker import", async () => {
    const snapshot = fixture();
    const { client, messages } = setupBrowser(message => {
      if (message.type === "upload") return null;
      if (message.command === "workspace_snapshot") return snapshot;
      if (message.command === "register_extraction") throw new Error("register failed");
      return null;
    });
    mockExtractBinary.mockResolvedValue({ schema_version: 1, source_sha256: "0".repeat(64), source_kind: "pdf", page_count: 1, pages: [], diagnostics: [] });

    const [path] = await client.call("choose_sources", { files: [domFile("扫描.pdf")] });
    await expect(client.call("import_sources", { taskId: snapshot.selected_task_id!, paths: [path] })).rejects.toThrow("register failed");

    expect(messages.some(message => message.command === "import_sources")).toBe(false);
    expect(messages.filter(message => message.type === "upload" && message.files?.length === 0).at(-1)?.cleanupPaths).toEqual([path]);
    await client.call("discard_uploads", { paths: [path] });
    expect(messages.at(-1)).toMatchObject({ type: "upload", files: [], cleanupPaths: [path] });
  });

  it("passes cleanupPaths for style images, returns the result, and keeps ownership for discard_uploads after failure", async () => {
    const snapshot = fixture();
    let failStyle = false;
    const { client, messages } = setupBrowser(message => {
      if (message.type === "upload") return null;
      if (message.command === "import_style_images") {
        if (failStyle) throw new Error("style import failed");
        return snapshot;
      }
      return null;
    });

    const [path] = await client.call("choose_sources", { files: [domFile("风格.png")] });
    await expect(client.call("import_style_images", { paths: [path] })).resolves.toEqual(snapshot);
    expect(messages.find(message => message.command === "import_style_images")?.cleanupPaths).toEqual([path]);
    await client.call("discard_uploads", { paths: [path] });
    expect(messages.at(-1)).toMatchObject({ type: "upload", files: [], cleanupPaths: [] });

    failStyle = true;
    const [secondPath] = await client.call("choose_sources", { files: [domFile("风格二.png")] });
    await expect(client.call("import_style_images", { paths: [secondPath] })).rejects.toThrow("style import failed");
    expect(messages.filter(message => message.command === "import_style_images").at(-1)?.cleanupPaths).toEqual([secondPath]);
    expect(messages.filter(message => message.type === "upload" && message.files?.length === 0).at(-1)?.cleanupPaths).toEqual([secondPath]);

    await client.call("discard_uploads", { paths: [secondPath] });
    expect(messages.at(-1)).toMatchObject({ type: "upload", files: [], cleanupPaths: [secondPath] });
    await client.call("discard_uploads", { paths: [secondPath] });
    expect(messages.at(-1)).toMatchObject({ type: "upload", files: [], cleanupPaths: [] });
  });
});

describe("SourcesPage upload cleanup", () => {
  function sourcesPage(callImplementation: (command: string, args: any) => unknown) {
    const snapshot = fixture();
    const calls: [string, unknown][] = [];
    const client = {
      available: true,
      call: vi.fn(async (command: string, args: any) => {
        calls.push([command, args]);
        return callImplementation(command, args);
      }),
    } as unknown as WorkspaceClient;
    let caught: unknown;
    const run: Run = async (_label, action) => {
      try {
        await action();
        return true;
      } catch (error) {
        caught = error;
        return false;
      }
    };
    render(<SourcesPage snapshot={snapshot} client={client} run={run} locked={false} onCreateTask={() => undefined} />);
    return { calls, caught: () => caught };
  }

  it("discards chosen paths when knowledge import fails and rethrows the original error", async () => {
    const importError = new Error("import failed");
    const { calls, caught } = sourcesPage(command => {
      if (command === "choose_sources") return ["/uploads/token/0/资料.md"];
      if (command === "import_sources") throw importError;
      if (command === "discard_uploads") return Promise.reject(new Error("discard failed"));
      return null;
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "选择本机文件并导入" }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls).toEqual([
      ["choose_sources", undefined],
      ["import_sources", { paths: ["/uploads/token/0/资料.md"], taskId: "task-1" }],
      ["discard_uploads", { paths: ["/uploads/token/0/资料.md"] }],
    ]);
    expect(caught()).toBe(importError);
  });

  it("discards chosen paths when style import fails and keeps successful imports unchanged", async () => {
    const importError = new Error("style failed");
    let fail = true;
    const { calls, caught } = sourcesPage(command => {
      if (command === "choose_sources") return ["/uploads/token/0/风格.png"];
      if (command === "import_style_images") {
        if (fail) throw importError;
        return fixture();
      }
      if (command === "discard_uploads") return null;
      return null;
    });
    const user = userEvent.setup();

    await user.selectOptions(screen.getByLabelText("导入用途"), "style");
    await user.click(screen.getByRole("button", { name: "选择本机文件并导入" }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]).toEqual(["discard_uploads", { paths: ["/uploads/token/0/风格.png"] }]);
    expect(caught()).toBe(importError);

    calls.length = 0;
    fail = false;
    await user.click(screen.getByRole("button", { name: "选择本机文件并导入" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual([
      ["choose_sources", undefined],
      ["import_style_images", { paths: ["/uploads/token/0/风格.png"] }],
    ]);
  });
});
