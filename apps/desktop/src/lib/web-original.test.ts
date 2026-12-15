import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkOriginal, retainWebOriginal } from "./web-original";
import type { WorkspaceClient } from "./workspace";

// Signature fixtures only. Full image decoding happens in the project storage layer.
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 5, 0, 251, 255);
const jpeg = Uint8Array.of(255, 216, 255, 224);
const webp = Uint8Array.of(82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80);
// jsdom lacks File.arrayBuffer(). Node implements it, but its unused stream reader types differ from the DOM.
const asDomFile = (input: NodeFile) => input as unknown as File;
const file = (bytes = png, type = "image/png") =>
  asDomFile(new NodeFile([bytes], "原始下载.bin", { type }));
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const target = { project: "project-a", task: "task-a", version: "version-a" };
const page = { id: "page-1", title: "第一页", prompt: "保留原公式\nα + β = 1" };
const promptHash = sha(page.prompt);
const run = "web-manual-" + sha(JSON.stringify([target.project, target.task, target.version, page.id, promptHash]));
const image = {
  id: "image-a", run_id: run, task_id: target.task, base_version_id: target.version,
  prompt_sha256: promptHash, mime_type: "image/png", sha256: sha(png), byte_len: png.length,
};
function snapshot(images = [image], change: Partial<typeof target> = {}) {
  const ids = { ...target, ...change };
  return {
    project: { id: ids.project, generated_images: images },
    selected_task_id: ids.task, current_version: { id: ids.version },
  };
}

const call = vi.fn();
const client: WorkspaceClient = { available: true, runtime: "native", call };
const retain = (source = file()) => retainWebOriginal(client, target, page, source);
const commands = () => call.mock.calls.map(([name]) => name);

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", vi.fn());
  vi.spyOn(window, "open").mockReturnValue(null);
  vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
    expect(XMLHttpRequest.prototype.send).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  } finally {
    call.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("identifies a local File by content, allowing an absent or generic MIME type", async () => {
  await expect(checkOriginal(file())).resolves.toBe("image/png");
  await expect(checkOriginal(file(jpeg, ""))).resolves.toBe("image/jpeg");
  await expect(checkOriginal(file(webp, "application/octet-stream"))).resolves.toBe("image/webp");
  await expect(retain(file(jpeg, "image/png"))).rejects.toThrow("文件类型");
  await expect(retain(file(webp.subarray(0, 11), "image/webp"))).rejects.toThrow("PNG");
  await expect(retain(file(Uint8Array.of(1, 2, 3)))).rejects.toThrow("PNG");
  expect(call).not.toHaveBeenCalled();
});

it("accepts exactly 32 MiB and refuses an empty or oversized file before reading it", async () => {
  const block = new NodeBlob([new Uint8Array(1024 * 1024)]);
  const atLimit = new NodeFile([png, ...Array<NodeBlob>(31).fill(block), block.slice(png.length)], "limit");
  expect(atLimit.size).toBe(32 * 1024 * 1024);
  await expect(checkOriginal(asDomFile(atLimit))).resolves.toBe("image/png");
  for (const invalid of [new NodeFile([], "empty"), new NodeFile([atLimit, "x"], "oversized")]) {
    const slice = vi.spyOn(invalid, "slice");
    const read = vi.spyOn(invalid, "arrayBuffer");
    await expect(retain(asDomFile(invalid))).rejects.toThrow("32 MiB");
    expect(slice).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  }
  expect(call).not.toHaveBeenCalled();
});

it("stops before opening a project when a sheet is invalid or the file read was partial", async () => {
  for (const invalid of [{ ...page, id: "" }, { ...page, prompt: "  " }]) {
    await expect(retainWebOriginal(client, target, invalid, file())).rejects.toThrow("失效");
  }
  const partial = file();
  vi.spyOn(partial, "arrayBuffer").mockResolvedValue(new ArrayBuffer(png.length - 1));
  await expect(retain(partial)).rejects.toThrow("读取不完整");
  expect(call).not.toHaveBeenCalled();
});

it("retains a user-selected original locally and verifies binary readback without a generation request or ACK", async () => {
  const saved = snapshot();
  call.mockResolvedValueOnce(snapshot([])).mockResolvedValueOnce(saved).mockResolvedValueOnce(png.slice());
  await expect(retain()).resolves.toEqual({ snapshot: saved, run });
  expect(call.mock.calls).toEqual([
    ["workspace_snapshot", { taskId: target.task }],
    ["import_generated_image", {
      taskId: target.task, baseVersionId: target.version, runId: run, promptSha256: promptHash,
      expectedSha256: sha(png), mimeType: "image/png", bytes: png,
    }],
    ["generated_image_bytes", { taskId: target.task, imageId: image.id }],
  ]);
  expect(call.mock.calls[1][1].bytes).toBeInstanceOf(Uint8Array);
});

it("prevents sharing one download across pages or overwriting a saved page with another file", async () => {
  call.mockResolvedValue(snapshot());
  await expect(retainWebOriginal(client, target, { ...page, id: "page-2" }, file())).rejects.toThrow("其他页面");
  await expect(retain(file(jpeg, "image/jpeg"))).rejects.toThrow("上次使用的原文件");
  expect(commands()).toEqual(["workspace_snapshot", "workspace_snapshot"]);
});

it.each([{ project: "other" }, { task: "other" }, { version: "other" }])(
  "stops on a changed target %j both before and after saving", async change => {
    call.mockResolvedValueOnce(snapshot([], change)).mockResolvedValueOnce(snapshot([])).mockResolvedValueOnce(snapshot([image], change));
    await expect(retain()).rejects.toThrow("已变更");
    await expect(retain()).rejects.toThrow("未推进页码");
    expect(commands()).toEqual(["workspace_snapshot", "workspace_snapshot", "import_generated_image"]);
  },
);

it("recovers from a lost save response by rechecking the committed bytes without a second write", async () => {
  const saved = snapshot();
  call.mockResolvedValueOnce(snapshot([])).mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce(saved).mockResolvedValueOnce(Array.from(png));
  await expect(retain()).rejects.toThrow("response lost");
  await expect(retain()).resolves.toEqual({ snapshot: saved, run });
  expect(commands()).toEqual(["workspace_snapshot", "import_generated_image", "workspace_snapshot", "generated_image_bytes"]);
});

it.each([
  { run_id: "other" }, { task_id: "other" }, { base_version_id: "other" }, { prompt_sha256: sha("other") },
  { sha256: sha(jpeg) }, { mime_type: "image/jpeg" }, { byte_len: png.length + 1 },
])("rejects mismatched saved metadata %j before reading or advancing", async change => {
  call.mockResolvedValueOnce(snapshot([])).mockResolvedValueOnce(snapshot([{ ...image, ...change }]));
  await expect(retain()).rejects.toThrow("未推进页码");
  expect(commands()).toEqual(["workspace_snapshot", "import_generated_image"]);
});

it("does not complete a page on truncated or same-length corrupt readback, even during recovery", async () => {
  const corrupt = png.slice();
  corrupt[corrupt.length - 1] ^= 1;
  call.mockResolvedValueOnce(snapshot([])).mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(png.slice(0, -1))
    .mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(corrupt);
  await expect(retain()).rejects.toThrow("原图校验失败");
  await expect(retain()).rejects.toThrow("原图校验失败");
  expect(commands()).toEqual(["workspace_snapshot", "import_generated_image", "generated_image_bytes", "workspace_snapshot", "generated_image_bytes"]);
});
