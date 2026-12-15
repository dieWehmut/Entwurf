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
