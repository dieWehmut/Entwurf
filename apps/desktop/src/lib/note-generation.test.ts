import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture } from "../../tests/protocol-fixture";
import { generateNote, recoverNote, type NoteRequest, type Ticket } from "./note-generation";
import { noteStyles } from "./note-styles";
import type { WorkspaceClient } from "./workspace";

const input: NoteRequest = {
  instruction: "请突出细胞核", paths: [], styleId: noteStyles[0].id, custom: "墨绿色",
  sources: [{ id: "a", name: "细胞.md", taskTitle: "不应外发的标题", kind: "md", text: "细胞核保存遗传信息" }],
};
function environment(options: { busy?: boolean; lost?: boolean; swapped?: boolean; badVersion?: boolean; provider?: string; switchProvider?: boolean; tampered?: boolean } = {}) {
  const imageBytes = new Uint8Array([1]);
  const imageSha = "4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a";
  const promptSha = "a".repeat(64);
  const versioned = fixture();
  const task = versioned.selected_task_id!;
  const version = versioned.current_version!.id;
  const empty = { ...versioned, current_version: null };
  const hooks = { progress: vi.fn(), checkpoint: vi.fn(), pending: vi.fn() };
  const calls = vi.fn(async (name: string) => {
    switch (name) {
      case "automation_access": return { base_url: "http://127.0.0.1:48123", token: "unit" };
      case "ensure_note_project": case "create_task": return empty;
      case "import_note_text": return options.badVersion ? empty : versioned;
      case "workspace_snapshot": return versioned;
      case "generated_image_bytes": return imageBytes;
      default: throw Error("Unexpected command " + name);
    }
  });
  const client = { available: true, runtime: "native", call: calls } as unknown as WorkspaceClient;
  const submitted: Array<{ prompt: string; run_id: string; base_version_id: string }> = [];
  let probes = 0;
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/status")) return Response.json({ connected: true, available: true,
      provider: options.switchProvider && ++probes > 1 ? "windows" : options.provider ?? "browser", busy: !!options.busy });
    if (url.endsWith("/runs") && init.method === "POST") {
      const body = JSON.parse(init.body as string);
      submitted.push(body);
      if (options.lost) throw new Error("test lost reply");
    }
    const id = submitted.at(-1)?.run_id ?? url.split("/").pop()!;
    versioned.project.generated_images = [{ id: "img-1", task_id: task, run_id: id, base_version_id: version,
      sha256: imageSha, prompt_sha256: promptSha, mime_type: options.tampered ? "image/jpeg" : "image/png", byte_len: imageBytes.byteLength } as never];
    return Response.json({ run_id: id, task_id: task, base_version_id: options.swapped ? "other" : version, phase: "completed",
      sha256: imageSha, prompt_sha256: promptSha, mime_type: "image/png" });
  });
  vi.stubGlobal("fetch", fetch);
  return { versioned, client, hooks, calls, submitted, task, version };
}
afterEach(() => vi.unstubAllGlobals());
describe("one-click notes", () => {
  it.each(["windows", "codex", ""])("refuses an unverified web provider before project creation (%s)", async provider => {
    const { client, hooks, calls, submitted } = environment({ provider });
    await expect(generateNote(client, null, input, hooks)).rejects.toThrow(/chatgpt.com\/images/);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(submitted).toHaveLength(0);
  });
  it("checks the provider again after preparation and before every submit", async () => {
    const { client, hooks, submitted } = environment({ switchProvider: true });
    await expect(generateNote(client, null, input, hooks)).rejects.toThrow(/chatgpt.com\/images/);
    expect(submitted).toHaveLength(0);
    expect(hooks.pending).not.toHaveBeenCalled();
  });
  it("preflights before creating a project, sends only the selected material and saves the new revision", async () => {
    const { client, hooks, calls, submitted, version } = environment();
    const output = await generateNote(client, null, input, hooks);
    expect(calls.mock.calls.map(args => args[0])).toEqual(["automation_access", "ensure_note_project", "create_task", "import_note_text", "workspace_snapshot", "generated_image_bytes"]);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].prompt).toContain("细胞核保存遗传信息");
    expect(submitted[0].prompt).toContain("请突出细胞核");
    expect(submitted[0].prompt).toContain("墨绿色");
    expect(submitted[0].prompt).not.toContain("不应外发的标题");
    expect(submitted[0].prompt).not.toContain("公开合成正文");
    expect(submitted[0].base_version_id).toBe(version);
    expect(output.run).toBe(submitted[0].run_id);
    expect(hooks.pending).toHaveBeenLastCalledWith(null);
  });
  it("does not allocate an empty task if the service is occupied", async () => {
    const { client, hooks, calls } = environment({ busy: true });
    await expect(generateNote(client, null, input, hooks)).rejects.toThrow(/正在生成/);
    expect(calls).toHaveBeenCalledTimes(1);
  });
  it("accepts a topic by itself, and uses GET after a lost response", async () => {
    const { client, hooks, calls, submitted, versioned } = environment({ lost: true });
    await generateNote(client, versioned, { ...input, sources: [] }, hooks);
    expect(submitted).toHaveLength(1);
    expect(calls).toHaveBeenCalledWith("import_note_text", { taskId: versioned.selected_task_id, text: input.instruction });
    expect(calls).not.toHaveBeenCalledWith("ensure_note_project", undefined);
  });
  it("can generate with library content alone and will not import a different revision", async () => {
    const { client, versioned, hooks, submitted } = environment({ swapped: true });
    await expect(generateNote(client, versioned, { ...input, instruction: "" }, hooks)).rejects.toThrow(/不匹配/);
    expect(submitted[0].prompt).toContain("细胞核保存遗传信息");
    expect(hooks.pending).toHaveBeenCalledTimes(1);
  });
  it("recovers a ticket without creating or submitting anything", async () => {
    const { client, hooks, submitted, task, version, versioned } = environment();
    const ticket: Ticket = { project: versioned.project.id, run: "existing-run", task, version };
    expect((await recoverNote(client, ticket, hooks)).run).toBe(ticket.run);
    expect(submitted).toHaveLength(0);
  });
  it("refuses a missing snapshot version before submission", async () => {
    const { client, hooks, submitted } = environment({ badVersion: true });
    await expect(generateNote(client, null, input, hooks)).rejects.toThrow(/笔记版本/);
    expect(submitted).toHaveLength(0);
  });
  it("rejects a stored image whose metadata does not match the completed run", async () => {
    const { client, hooks, versioned } = environment({ tampered: true });
    await expect(generateNote(client, versioned, { ...input, sources: [] }, hooks)).rejects.toThrow(/一致的原图/);
    expect(hooks.pending).not.toHaveBeenLastCalledWith(null);
  });
});
