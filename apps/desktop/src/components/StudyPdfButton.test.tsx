import { render, screen, fireEvent, act } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash, webcrypto } from "node:crypto";
import * as study from "../lib/study-edition";
import type { WorkspaceClient } from "../lib/workspace";
import type { GeneratedImage } from "../lib/types";
import { StudyPdfButton } from "./StudyPdfButton";

beforeEach(() => { vi.stubGlobal("crypto", webcrypto); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function setup() {
  const images = ["a", "b"].map((id, index) => ({
    title: "第 " + (index + 1) + " 页", image: {
      id, task_id: "fixture", run_id: id, base_version_id: "revision", mime_type: "image/png",
      byte_len: 1, sha256: createHash("sha256").update(id).digest("hex"), width: 500, height: 700,
    } as GeneratedImage,
  }));
  const read = vi.fn(async (_command: string, { imageId }: { imageId: string }) => [imageId.charCodeAt(0)]);
  const client = { runtime: "native", available: true, call: read } as unknown as WorkspaceClient;
  const pdf = new Blob(["fixture"], { type: "application/pdf" });
  const build = vi.fn<(pages: study.StudyImage[]) => Promise<Blob>>().mockResolvedValue(pdf);
  vi.spyOn(study, "assembleBook").mockImplementation(async (_, count, next) => {
    const verified = [];
    for (let i = 0; i < count; i++) verified.push(await next(i));
    return build(verified);
  });
  const save = vi.spyOn(study, "saveStudyPdf").mockResolvedValue("fixture.pdf");
  render(<StudyPdfButton client={client} title="测试讲义" pages={images} />);
  return { read, build, save, pdf };
}

it("checks original hashes before assembly and retries export without starting a new generation", async () => {
  const { read, build, save, pdf } = setup();
  read.mockResolvedValueOnce([0]);
  fireEvent.click(screen.getByRole("button", { name: "下载 PDF" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("原图内容校验失败");
  expect(build).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重新导出 PDF" }));
  await screen.findByText("PDF 已保存");
  expect(build.mock.calls[0][0].map(page => page.bytes[0])).toEqual([97, 98]);
  expect(save).toHaveBeenCalledWith("测试讲义", pdf);
  expect(read.mock.calls.every(([command]) => command === "generated_image_bytes")).toBe(true);
});

it("keeps the download action available after a cancelled save dialog", async () => {
  const { save } = setup();
  save.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByRole("button", { name: "下载 PDF" }));
  expect(await screen.findByRole("button", { name: "下载 PDF" })).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("PDF 已保存")).toBeNull();
});

it("aborts an in-progress export when cancelled and allows exporting again", async () => {
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  const digest = createHash("sha256").update(png).digest("hex");
  const images = ["a", "b"].map((id, index) => ({
    title: "第 " + (index + 1) + " 页", image: {
      id, task_id: "fixture", run_id: id, base_version_id: "revision", mime_type: "image/png",
      byte_len: png.length, sha256: digest, width: 1, height: 1,
    } as GeneratedImage,
  }));
  let resolveFirstRead!: (bytes: number[]) => void;
  const firstRead = new Promise<number[]>(resolve => { resolveFirstRead = resolve; });
  let markReadingStarted!: () => void;
  const readingStarted = new Promise<void>(resolve => { markReadingStarted = resolve; });
  const requested: string[] = [];
  const read = vi.fn((command: string, { imageId }: { imageId: string }): Promise<number[]> => {
    if (command !== "generated_image_bytes") return Promise.reject(new Error("unexpected command: " + command));
    requested.push(imageId);
    if (requested.length === 1) { markReadingStarted(); return firstRead; }
    return Promise.resolve(Array.from(png));
  });
  const client = { runtime: "native", available: true, call: read } as unknown as WorkspaceClient;
  const save = vi.spyOn(study, "saveStudyPdf").mockResolvedValue("fixture.pdf");
  let cancelRequested = false;
  let markCancelled!: () => void;
  const cancelled = new Promise<void>(resolve => { markCancelled = resolve; });
  const onBusy = (busy: boolean) => { if (!busy && cancelRequested) markCancelled(); };
  render(<StudyPdfButton client={client} title="测试讲义" pages={images} onBusy={onBusy} />);

  fireEvent.click(screen.getByRole("button", { name: "下载 PDF" }));
  await act(async () => { await readingStarted; });
  expect(screen.getByRole("button", { name: "合并第 1 / 2 页" })).toBeDisabled();
  expect(requested).toEqual(["a"]);
  expect(save).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "取消导出" }));
  expect(screen.queryByRole("button", { name: "取消导出" })).toBeNull();
  expect(screen.getByRole("button", { name: "正在取消" })).toBeDisabled();

  await act(async () => {
    cancelRequested = true;
    resolveFirstRead(Array.from(png));
    await cancelled;
  });
  expect(screen.getByRole("status")).toHaveTextContent("已取消导出");
  expect(requested).toEqual(["a"]);
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "取消导出" })).toBeNull();
  const retry = screen.getByRole("button", { name: "下载 PDF" });
  expect(retry).toBeEnabled();

  fireEvent.click(retry);
  expect(await screen.findByText("PDF 已保存")).toBeInTheDocument();
  expect(requested).toEqual(["a", "a", "b"]);
  expect(save).toHaveBeenCalledTimes(1);
  const [savedTitle, pdf] = save.mock.calls[0];
  expect(savedTitle).toBe("测试讲义");
  expect(pdf.type).toBe("application/pdf");
  expect(pdf.size).toBeGreaterThan(0);
});
