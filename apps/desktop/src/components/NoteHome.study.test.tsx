import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { File as NodeFile } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { fixture } from "../../tests/protocol-fixture";
import type { Run } from "../App";
import type { WorkspaceClient } from "../lib/workspace";
import type { GeneratedImage } from "../lib/types";
import { noteDraftKey, readNoteDraft, saveNoteDraft } from "../lib/note-draft";
import { NoteHome } from "./NoteHome";

const button = (name: string) => screen.getByRole("button", { name });
const count = () => screen.getByRole("combobox", { name: "生成页数" });
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
type Request = { run_id: string; task_id: string; base_version_id: string; prompt: string; style_reference?: { sha256: string; base64: string } };

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:offline-page"; }
    static revokeObjectURL() {}
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

function start(options: { failSecond?: boolean; pauseSecond?: boolean; firstGenerating?: boolean; deferFirst?: boolean; provider?: string; capable?: boolean; missingText?: boolean; startBlank?: boolean } = {}) {
  const snapshot = fixture();
  const posts: Request[] = [], calls: string[] = [], snapshots: unknown[] = [];
  const images: GeneratedImage[] = [];
  const retained = new Map<string, Uint8Array>();
  let cancelled = false;
  let openFirst = () => {};
  const firstGate = options.deferFirst ? new Promise<void>(resolve => { openFirst = resolve; }) : null;
  const client = { runtime: "native", available: true, call: vi.fn(async (name: string, input) => {
    calls.push(name);
    switch (name) {
      case "automation_access": return { token: "fixture", base_url: "http://127.0.0.1:48123" };
      case "choose_sources": return Array.from({ length: 5 }, (_, i) => "/local/directory/资料" + i + ".pdf");
      case "create_task": return { ...snapshot, current_version: null };
      case "import_note_text": return snapshot;
      case "import_sources": {
        const version = snapshot.current_version!;
        const ir = version.ir;
        const node = ir.nodes[0];
        const sourceId = node.anchors[0].source_id;
        ir.project_id = snapshot.project.id;
        ir.task_id = snapshot.selected_task_id!;
        ir.sources = [{ id: sourceId, kind: "pdf", original_name: "课件.pdf", byte_len: 2, imported_at: "", content_hash: "fixture",
          stored_path: "private/file", notes: options.missingText ? [
            'ingestion_diagnostic:{"level":"info","code":"pdf_page_text_empty","message":"第 10-11 页未提取到文字。"}',
          ] : [] }];
        ir.nodes = [{ ...node, origin: "source", anchors: [node.anchors[0]], body: "可识别的课件正文" }];
        return snapshot;
      }
      case "workspace_snapshot": return { ...snapshot, project: { ...snapshot.project, generated_images: [...images] } };
      case "open_chatgpt_images": return null;
      case "import_generated_image": {
        const id = "retained-" + retained.size;
        retained.set(id, input.bytes);
        images.push({ id, task_id: input.taskId, base_version_id: input.baseVersionId, run_id: input.runId,
          prompt_sha256: input.promptSha256, sha256: input.expectedSha256, mime_type: input.mimeType, byte_len: input.bytes.length,
          origin: "chatgpt_ui", stored_path: "image.png", width: 512, height: 768, created_at: new Date().toISOString() });
        return { ...snapshot, project: { ...snapshot.project, generated_images: [...images] } };
      }
      case "generated_image_bytes": return retained.get(input.imageId) ?? [65];
      default: throw Error("Unexpected command: " + name);
    }
  }) } as unknown as WorkspaceClient;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/status")) return Response.json({ connected: true, available: true, provider: options.provider ?? "browser", style_reference: options.capable });
    if (url.endsWith("/runs")) posts.push(JSON.parse(String(init.body)));
    const job = posts.at(-1)!;
    const meta = { ...job, reference_sha256: job.style_reference?.sha256, prompt_sha256: sha(job.prompt) };
    if (url.endsWith("/cancel")) cancelled = true;
    if (firstGate && posts.length === 1 && url.endsWith("/runs")) await firstGate;
    if (cancelled) return Response.json({ ...meta, phase: "cancelled" });
    if (posts.length === 1 && options.firstGenerating) return Response.json({ ...meta, phase: "generating" });
    if (posts.length === 2 && options.failSecond) return Response.json({ ...meta, phase: "failed" });
    if (posts.length === 2 && options.pauseSecond && url.endsWith("/runs")) {
      return Response.json({ ...meta, phase: "paused", reason: "submission_uncertain" });
    }
    images.push({ ...meta, id: "image-" + posts.length, mime_type: "image/png", sha256: sha("A"), byte_len: 1,
      origin: "chatgpt_ui", stored_path: "image.png", width: 512, height: 768, created_at: new Date().toISOString() });
    return Response.json({ ...meta, phase: "completed", sha256: sha("A"), mime_type: "image/png" });
  }));
  let switchTask: (task: string) => void;
  const runs: Promise<boolean>[] = [];
  function App() {
    const [state, setState] = useState(() => ({ ...snapshot, project: { ...snapshot.project, generated_images: [...images] } } as typeof snapshot));
    switchTask = task => setState(current => ({ ...current, selected_task_id: task }));
    const [locked, setLocked] = useState(false);
    const run: Run = (_, action) => {
      const task = (async () => {
        setLocked(true);
        try { await action(); return true; } finally { setLocked(false); }
      })();
      runs.push(task);
      return task;
    };
    return <NoteHome client={client} snapshot={state} onSnapshot={value => { snapshots.push(value); setState(value); }} locked={locked} run={run} onTask={vi.fn()} startBlank={options.startBlank}/>;
  }
  const view = render(<App/>);
  return { posts, calls, snapshots, runs, view, retained, reopen: () => render(<App/>), releaseFirst: () => openFirst(), switchTask: (id: string) => act(() => switchTask(id)) };
}
function prepare(format: string) {
  fireEvent.click(button(format));
  fireEvent.change(screen.getByLabelText("笔记内容"), { target: { value: "本地验证：月相" } });
}
it("offers single maps, page counts for both multi-page formats and multi-select PDF disclosure", async () => {
  const { posts } = start();
  expect(button("图解笔记")).toHaveAttribute("aria-pressed", "true");
  prepare("思维导图");
  expect(button("生成导图")).toBeEnabled();
  expect(screen.queryByLabelText("生成页数")).toBeNull();
  fireEvent.click(button("课堂讲义"));
  expect(count()).toHaveValue("3");
  expect(screen.getAllByRole("option")).toHaveLength(15);
  fireEvent.click(button("复习资料"));
  expect(count()).toHaveValue("4");
  fireEvent.click(button("添加资料"));
  fireEvent.click(button("添加本地文件"));
  await screen.findByText("资料0.pdf");
  expect(count()).toHaveValue("5");
  expect(screen.queryByText(/local\/directory/)).toBeNull();
  expect(screen.getByText(/所选资料名和提取的文字/)).toBeVisible();
  expect(posts).toHaveLength(0);
});

it("retries only the failed sheet and remaining sheets without duplicating imported pages or creating a new task", async () => {
  const { posts, calls } = start({ failSecond: true });
  prepare("课堂讲义");
  fireEvent.click(button("生成讲义"));
  const retry = await screen.findByRole("button", { name: "继续生成第 2 至 3 页" });
  expect(posts).toHaveLength(2);
  expect(screen.getByText("课堂讲义 · 已保存 1 / 3 页")).toBeVisible();
  expect(button("下载已保存的 1 页")).toBeEnabled();
  fireEvent.click(retry);
  await screen.findByText("课堂讲义 · 共 3 页");
  expect(posts).toHaveLength(4);
  expect(posts[1].prompt).toBe(posts[2].prompt);
  expect(new Set(posts.map(p => p.prompt)).size).toBe(3);
  expect(new Set(posts.map(p => p.run_id)).size).toBe(4);
  expect(new Set(posts.map(p => p.task_id)).size).toBe(1);
  expect(new Set(posts.map(p => p.base_version_id)).size).toBe(1);
  expect(calls.filter(c => c === "create_task")).toHaveLength(1);
  expect(calls.filter(c => c === "import_note_text")).toHaveLength(1);
  expect(sessionStorage.getItem("entwurf.study-session.v1")).toBeNull();
  expect(button("下载 PDF")).toBeEnabled();
  expect(button("下一页")).toBeDisabled();
  fireEvent.click(button("上一页"));
  expect(screen.getByText("2 / 3")).toBeVisible();
  await screen.findByRole("button", { name: "放大图片" });
});

it("reopens an uncertain sheet by the same run ID and waits for an explicit action before the next page", async () => {
  const { posts, view, reopen } = start({ pauseSecond: true });
  prepare("课堂讲义");
  fireEvent.click(button("生成讲义"));
  await screen.findByRole("button", { name: "继续查看进度" });
  expect(posts).toHaveLength(2);
  view.unmount(); reopen();
  fireEvent.click(button("继续查看进度"));
  await screen.findByText("课堂讲义 · 已保存 2 / 3 页");
  expect(posts).toHaveLength(2);
  fireEvent.click(button("继续生成第 3 页"));
  await screen.findByText("课堂讲义 · 共 3 页");
  expect(posts).toHaveLength(3);
});

it("parks a pending web result without resubmitting and resumes it by the same ID", async () => {
  const { posts } = start({ pauseSecond: true });
  prepare("课堂讲义");
  fireEvent.click(button("生成讲义"));
  fireEvent.click(await screen.findByRole("button", { name: "暂存并新建" }));
  expect(screen.getByLabelText("笔记内容")).toHaveValue("");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(sessionStorage.getItem(sessionStorage.key(0)!)).toContain(posts[1].run_id);
  fireEvent.click(button("返回待确认的任务"));
  expect(screen.getByText("课堂讲义 · 已保存 1 / 3 页")).toBeVisible();
  fireEvent.click(button("继续查看进度"));
  await screen.findByText("课堂讲义 · 已保存 2 / 3 页");
  expect(posts).toHaveLength(2);
});

it("restores an in-progress note draft with its format and page count after reopening the note view", () => {
  const target = { project: "project-1", task: "task-1" };
  const { posts, view, reopen } = start();
  prepare("课堂讲义");
  fireEvent.change(count(), { target: { value: "6" } });
  expect(readNoteDraft(target)).toEqual({ instruction: "本地验证：月相", format: "handout", custom: "", customCount: 6 });
  view.unmount();
  reopen();
  expect(button("课堂讲义")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByLabelText("笔记内容")).toHaveValue("本地验证：月相");
  expect(count()).toHaveValue("6");
  expect(posts).toHaveLength(0);
});

it("keeps a stored draft when opened as a fresh blank note until the first edit", () => {
  const target = { project: "project-1", task: "task-1" };
  const saved = { instruction: "已保存的草稿", format: "handout" as const, custom: "", customCount: 5 };
  expect(saveNoteDraft(target, saved)).toBe(true);
  const { posts } = start({ startBlank: true });
  expect(screen.getByLabelText("笔记内容")).toHaveValue("");
  expect(button("图解笔记")).toHaveAttribute("aria-pressed", "true");
  expect(readNoteDraft(target)).toEqual(saved);
  expect(posts).toHaveLength(0);

  fireEvent.change(screen.getByLabelText("笔记内容"), { target: { value: "新的笔记" } });
  expect(readNoteDraft(target)).toEqual({ instruction: "新的笔记", format: "note", custom: "", customCount: null });
  expect(posts).toHaveLength(0);
});

it("clears the saved draft after a successful prepared submission and an explicit new note", async () => {
  const target = { project: "project-1", task: "task-1" };
  const { posts } = start();
  prepare("思维导图");
  expect(readNoteDraft(target)).toEqual({ instruction: "本地验证：月相", format: "mind-map", custom: "", customCount: null });
  fireEvent.click(button("从网页逐页导入"));
  await screen.findByRole("button", { name: "复制要求" });
  expect(readNoteDraft(target)).toBeNull();
  fireEvent.click(button("新笔记"));
  expect(screen.getByLabelText("笔记内容")).toHaveValue("");
  expect(readNoteDraft(target)).toBeNull();
  expect(posts).toHaveLength(0);
});

it("ignores malformed saved drafts without losing the note composer", () => {
  localStorage.setItem(noteDraftKey({ project: "project-1", task: "task-1" }, "note"), "{not json");
  const { posts } = start();
  expect(screen.getByLabelText("笔记内容")).toHaveValue("");
  expect(button("生成图片")).toBeDisabled();
  expect(posts).toHaveLength(0);
});

it("clears an unsubmitted draft and reference after a task change within one project", async () => {
  const { posts, switchTask } = start();
  prepare("思维导图"); pickReference();
  await screen.findByAltText("风格参考图预览");
  switchTask("other-task");
  expect(screen.getByLabelText("笔记内容")).toHaveValue("");
  expect(screen.queryByAltText("风格参考图预览")).toBeNull();
  expect(button("生成导图")).toBeDisabled();
  expect(posts).toHaveLength(0);
});

it("will not send a subsequent page on a different task while a prior result is outstanding", async () => {
  const { posts, switchTask } = start({ firstGenerating: true });
  prepare("课堂讲义");
  fireEvent.click(button("生成讲义"));
  await screen.findByText("正在生成图片");
  switchTask("other-task");
  await waitFor(() => expect(screen.getByLabelText("笔记内容")).toBeEnabled(), { timeout: 4500 });
  expect(screen.getByLabelText("笔记内容")).toHaveValue("");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(posts).toHaveLength(1);
});

it("cancellation halts the queue before the next sheet", async () => {
  const { posts } = start({ firstGenerating: true });
  prepare("复习资料");
  fireEvent.click(button("生成复习资料"));
  await screen.findByText("正在生成图片");
  fireEvent.click(button("停止生成"));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("已停止后续生成"), { timeout: 4000 });
  expect(posts).toHaveLength(1);
});

it("aborts an in-flight queue on unmount without submitting the next page or dropping the recoverable ticket", async () => {
  const slot = "entwurf.study-session.v1:" + JSON.stringify(["project-1", "task-1", "version-1"]);
  const { posts, view, reopen, snapshots, runs, releaseFirst } = start({ deferFirst: true });
  prepare("课堂讲义");
  fireEvent.click(button("生成讲义"));
  await waitFor(() => expect(posts).toHaveLength(1));
  const pending = JSON.parse(sessionStorage.getItem(slot)!);
  expect(pending.ticket.run).toBe(posts[0].run_id);
  expect(pending.edition.sheets).toHaveLength(3);
  const before = snapshots.length;
  view.unmount();
  await act(async () => {
    releaseFirst();
    await runs[0];
  });
  expect(posts).toHaveLength(1);
  expect(snapshots).toHaveLength(before);
  const kept = JSON.parse(sessionStorage.getItem(slot)!);
  expect(kept.ticket.run).toBe(posts[0].run_id);
  expect(kept.edition.sheets[0].run).toBeUndefined();
  reopen();
  fireEvent.click(button("继续查看进度"));
  await screen.findByText("课堂讲义 · 已保存 1 / 3 页");
  expect(posts).toHaveLength(1);
});

it("keeps only the active run ticket when the compact session write also exceeds quota", async () => {
  const original = Storage.prototype.setItem;
  const writes: string[] = [];
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
    writes.push(value);
    let parsed: { edition?: unknown } | undefined;
    try { parsed = JSON.parse(value); } catch { /* non-JSON writes pass through */ }
    if (parsed?.edition) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    return original.call(this, key, value);
  });
  try {
    const { posts, view, reopen } = start({ pauseSecond: true });
    prepare("课堂讲义");
    fireEvent.click(button("生成讲义"));
    await screen.findByRole("button", { name: "暂存并新建" });
    expect(posts).toHaveLength(2);
    const slot = "entwurf.study-session.v1:" + JSON.stringify(["project-1", "task-1", "version-1"]);
    expect(JSON.parse(sessionStorage.getItem(slot)!)).toEqual({
      ticket: expect.objectContaining({ run: posts[1].run_id, sheetId: "handout-2" }), edition: null,
    });
    expect(writes.some(value => value.includes(posts[1].run_id) && JSON.parse(value).edition === null)).toBe(true);
    setItem.mockRestore();
    view.unmount();
    reopen();
    expect(screen.getByText(/上次生成尚未确认/)).toBeVisible();
    fireEvent.click(button("继续查看"));
    await screen.findByText("图解笔记 · 共 1 页");
    expect(posts).toHaveLength(2);
  } finally {
    setItem.mockRestore();
  }
});

it("keeps inputs and offers pairing if a native or unknown provider is connected", async () => {
  const { posts, calls } = start({ provider: "windows" });
  prepare("思维导图");
  fireEvent.click(button("生成导图"));
  await screen.findByRole("button", { name: "连接浏览器扩展" });
  expect(screen.getByLabelText("笔记内容")).toHaveValue("本地验证：月相");
  expect(posts).toHaveLength(0);
  expect(calls).not.toContain("create_task");
});

it("hands off each page only on user action, checks the preview and restores the manual edition without submitting", async () => {
  const { calls, posts, view, retained, reopen } = start();
  prepare("课堂讲义");
  fireEvent.change(count(), { target: { value: "2" } });
  fireEvent.click(button("从网页逐页导入"));
  await screen.findByRole("button", { name: "复制要求" });
  expect(calls).not.toContain("automation_access");
  expect(calls).not.toContain("open_chatgpt_images");
  const field = () => screen.getByLabelText("本页出图要求") as HTMLTextAreaElement;
  const first = field().value;
  expect(first).toContain("只绘制第 1 页");
  expect(first).toContain("本地验证：月相");
  fireEvent.click(button("打开 ChatGPT 图像"));
  expect(calls.filter(s => s === "open_chatgpt_images")).toHaveLength(1);
  const choose = async (num: number) => {
    const file = new NodeFile([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, num)], "page" + num + ".png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("选择本页原图"), { target: { files: [file] } });
    const image = await screen.findByRole("img", { name: "待核对的本页原图" });
    expect(button("确认并保存本页")).toBeDisabled();
    Object.defineProperties(image, { naturalWidth: { value: 512 }, naturalHeight: { value: 768 } });
    fireEvent.load(image);
    expect(button("确认并保存本页")).toBeEnabled();
  };
  await choose(1);
  expect(retained.size).toBe(0);
  fireEvent.click(button("确认并保存本页"));
  await screen.findByText("课堂讲义 · 已保存 1 / 2 页");
  expect(field().value).toContain("只绘制第 2 页");
  expect(screen.queryByRole("button", { name: "确认并保存本页" })).toBeNull();
  view.unmount();
  reopen();
  expect(field().value).toContain("只绘制第 2 页");
  await choose(1);
  fireEvent.click(button("确认并保存本页"));
  await screen.findByText(/这张图已用于其他页面/);
  expect(retained.size).toBe(1);
  await choose(2);
  fireEvent.click(button("确认并保存本页"));
  await screen.findByText("课堂讲义 · 共 2 页");
  expect(retained.size).toBe(2);
  expect(button("下载 PDF")).toBeEnabled();
  expect(calls.filter(s => s === "create_task")).toHaveLength(1);
  expect(calls).not.toContain("automation_access");
  expect(posts).toHaveLength(0);
  expect(fetch).not.toHaveBeenCalled();
});

it("does not overwrite an older project's pending ticket or recover it under another target", async () => {
  const other = JSON.stringify({ ticket: { project: "other", task: "t", version: "v", run: "never-use" } });
  const key = "entwurf.study-session.v1";
  sessionStorage.setItem(key, other);
  const { calls } = start();
  prepare("思维导图");
  fireEvent.click(button("从网页逐页导入"));
  await screen.findByRole("button", { name: "复制要求" });
  expect(sessionStorage.getItem(key)).toBe(other);
  expect(sessionStorage.length).toBe(2);
  expect(calls).not.toContain("automation_access");
  fireEvent.click(button("新笔记"));
  expect(sessionStorage.getItem(key)).toBe(other);
  expect(sessionStorage.length).toBe(2);
  expect(screen.getByLabelText("笔记内容")).toBeVisible();
  fireEvent.click(button("继续第 1 页"));
  expect(screen.getByText("查看本页出图要求")).toBeVisible();
  expect(sessionStorage.getItem(key)).toBe(other);
});

const styleImage = (seed = 21) => new NodeFile([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, seed)], "私人姓名.png", { type: "image/png" });
function pickReference(seed?: number) {
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 600, height: 400, close: vi.fn() })));
  fireEvent.change(screen.getByLabelText("选择风格参考图"), { target: { files: [styleImage(seed)] } });
}
it("holds a reference for consent, permits one proof and restores the rest by digest only", async () => {
  const { posts, view, reopen } = start({ capable: true });
  prepare("课堂讲义");
  pickReference();
  await screen.findByAltText("风格参考图预览");
  fireEvent.click(button("核对出图内容"));
  await screen.findByText("查看待发送的 3 页要求");
  expect(posts).toHaveLength(0);
  fireEvent.click(button("只生成第 1 页"));
  await screen.findByText("课堂讲义 · 已保存 1 / 3 页");
  expect(posts).toHaveLength(1);
  const sent = posts[0].style_reference!;
  expect(sent.base64).toBe(Buffer.from(await styleImage().arrayBuffer()).toString("base64"));
  expect(posts[0].prompt).toContain("附件只用作风格参考");
  expect(JSON.stringify(posts)).not.toContain("私人姓名");
  expect(JSON.stringify(sessionStorage)).toContain(sent.sha256);
  expect(JSON.stringify(sessionStorage)).not.toContain(sent.base64);
  view.unmount();
  reopen();
  expect(button("继续生成第 2 至 3 页")).toBeDisabled();
  pickReference(9);
  await screen.findByText(/这张图和本册的参考图不同/);
  expect(posts).toHaveLength(1);
  pickReference();
  await screen.findByAltText("本册风格参考图");
  fireEvent.click(button("继续生成第 2 至 3 页"));
  await screen.findByText("课堂讲义 · 共 3 页");
  expect(posts.map(p => p.style_reference?.sha256)).toEqual(Array(3).fill(sent.sha256));
  expect(new Set(posts.map(p => p.run_id)).size).toBe(3);
});

it("does not silently drop the reference on a previous extension", async () => {
  const { posts, calls } = start();
  prepare("思维导图"); pickReference();
  await screen.findByAltText("风格参考图预览");
  fireEvent.click(button("核对出图内容"));
  await screen.findByText(/还不支持风格图/);
  expect(posts).toHaveLength(0);
  expect(calls).not.toContain("create_task");
});

it("blocks accidental import of the exact reference in the manual browser workflow", async () => {
  const { posts, retained } = start();
  prepare("思维导图"); pickReference();
  await screen.findByAltText("风格参考图预览");
  fireEvent.click(button("从网页逐页导入"));
  await screen.findByText(/请在 ChatGPT 图像页附上同一张参考图/);
  fireEvent.change(screen.getByLabelText("选择本页原图"), { target: { files: [styleImage()] } });
  const img = await screen.findByAltText("待核对的本页原图");
  Object.defineProperties(img, { naturalWidth: {value: 600}, naturalHeight: {value: 400} });
  fireEvent.load(img);
  fireEvent.click(button("确认并保存本页"));
  await screen.findByText(/选中了风格参考图/);
  expect(posts).toHaveLength(0);
  expect(retained.size).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});

it("holds an incomplete PDF for review without sending the diagnostic", async () => {
  const { posts } = start({ missingText: true });
  prepare("思维导图");
  fireEvent.click(button("添加资料"));
  fireEvent.click(button("添加本地文件"));
  await screen.findByText("资料0.pdf");
  fireEvent.click(button("生成导图"));
  await screen.findByText(/课件.pdf · 第 10-11 页未提取到文字/);
  expect(posts).toHaveLength(0);
  fireEvent.click(button("确认生成"));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0].prompt).toContain("可识别的课件正文");
  expect(posts[0].prompt).not.toMatch(/private\/|pdf_page_text_empty|未提取到文字/);
});
