import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { createBrowserClient } from "./browser-client";
import { createHttpClient } from "./http-client";
import { nativeClient } from "./workspace";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn() }));
const ipc = vi.mocked(invoke);
afterEach(() => {
  ipc.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the native Images entry separate from the ChatGPT desktop launcher", async () => {
  ipc.mockResolvedValue(null);
  await nativeClient.call("open_chatgpt_images", undefined);
  await nativeClient.call("open_chatgpt", undefined);
  expect(ipc.mock.calls).toEqual([["open_chatgpt_images", undefined], ["open_chatgpt", undefined]]);
});

it("opens only the fixed Images URL in both web clients without submitting anything", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  const fetcher = vi.fn();
  const send = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("Worker", class { postMessage = send; });
  for (const client of [createBrowserClient(), createHttpClient({ session_token: "test" } as never)]) {
    await expect(client.call("open_chatgpt_images", undefined)).resolves.toBeNull();
    expect(opened.mock.calls).toEqual([["https://chatgpt.com/images", "_blank", "noopener,noreferrer"]]);
    opened.mockClear();
  }
  expect(ipc).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

const metadata = {
  taskId: "task-1", baseVersionId: "version_2", runId: "web-manual-" + "0".repeat(64),
  promptSha256: "a".repeat(64), expectedSha256: "b".repeat(64), mimeType: "image/png",
};
const lookup = { taskId: metadata.taskId, imageId: "image-3" };
const limit = 32 * 1024 * 1024;

it("sends the exact selected image view as the raw IPC body and only whitelisted metadata", async () => {
  const bytes = Uint8Array.of(99, 1, 2, 3, 98).subarray(1, 4);
  const args = { ...metadata, bytes, path: "/ignored", prompt: "never include prompt text" };
  const snapshot = { root: "project" };
  ipc.mockResolvedValue(snapshot);
  await expect(nativeClient.call("import_generated_image", args)).resolves.toBe(snapshot);
  const [command, body, options] = ipc.mock.calls[0];
  expect(command).toBe("import_generated_image");
  expect(body).toBe(bytes);
  expect(options?.headers).toEqual({ "x-entwurf-image": JSON.stringify(metadata) });
});

it("keeps old byte-array callers working without encoding the image in JSON", async () => {
  await nativeClient.call("import_generated_image", { ...metadata, bytes: [0, 128, 255] });
  expect(ipc.mock.calls[0][1]).toEqual(Uint8Array.of(0, 128, 255));
});

it("rejects invalid image data and metadata before IPC", async () => {
  for (const bytes of [[], [256], [-1], [1.5], [NaN], new Array<number>(1), new Uint8Array()]) {
    await expect(nativeClient.call("import_generated_image", { ...metadata, bytes })).rejects.toThrow();
  }
  for (const patch of [
    { runId: "bad\r\nfield" }, { taskId: "../other" }, { baseVersionId: "a".repeat(129) },
    { mimeType: "image/svg+xml" }, { promptSha256: "A".repeat(64) }, { expectedSha256: "1" },
  ]) {
    await expect(nativeClient.call("import_generated_image", { ...metadata, bytes: [1], ...patch })).rejects.toThrow();
  }
  await expect(nativeClient.call("generated_image_bytes", { ...lookup, imageId: "/root" })).rejects.toThrow();
  expect(ipc).not.toHaveBeenCalled();
});

it("allows a 32 MiB image and rejects the next byte in either direction", async () => {
  const bytes = new Uint8Array(limit + 1);
  await nativeClient.call("import_generated_image", { ...metadata, bytes: bytes.subarray(0, limit) });
  expect((ipc.mock.calls[0][1] as Uint8Array).byteLength).toBe(limit);
  await expect(nativeClient.call("import_generated_image", { ...metadata, bytes })).rejects.toThrow("32 MiB");
  ipc.mockResolvedValue(bytes.buffer);
  await expect(nativeClient.call("generated_image_bytes", lookup)).rejects.toThrow("32 MiB");
  expect(ipc).toHaveBeenCalledTimes(2);
});

it("reads only by project IDs and views the original response buffer without copying it", async () => {
  const bytes = Uint8Array.of(1, 2, 255);
  ipc.mockResolvedValue(bytes.buffer);
  const args = { ...lookup, path: "ignored" };
  const result = await nativeClient.call("generated_image_bytes", args);
  expect(ipc).toHaveBeenCalledWith("generated_image_bytes", lookup);
  expect(result).toBeInstanceOf(Uint8Array);
  expect((result as Uint8Array).buffer).toBe(bytes.buffer);
  expect(result).toEqual(bytes);
});

it("rejects empty or nonbinary image responses and preserves other commands", async () => {
  for (const body of [new ArrayBuffer(0), [1, 2], null, { bytes: [1] }]) {
    ipc.mockResolvedValueOnce(body);
    await expect(nativeClient.call("generated_image_bytes", lookup)).rejects.toThrow();
  }
  const args = { taskId: metadata.taskId };
  await nativeClient.call("workspace_snapshot", args);
  expect(ipc).toHaveBeenLastCalledWith("workspace_snapshot", args);
});
