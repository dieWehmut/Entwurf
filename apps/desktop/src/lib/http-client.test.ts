import { afterEach, expect, it, vi } from "vitest";
import { createHttpClient, restoreHttpSelection } from "./http-client";

afterEach(() => vi.unstubAllGlobals());
it("keeps the session credential in the header and preserves command arguments", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ root: "/projects/p" }), { headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetcher);
  const client = createHttpClient({ session_token: "test-secret" } as never);
  await client.call("create_project", { root: "/projects/p", name: "项目" });
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe("/api/command");
  expect(init.headers["X-Entwurf-Session"]).toBe("test-secret");
  expect(JSON.parse(init.body)).toEqual({ command: "create_project", args: { root: "/projects/p", name: "项目" } });
  expect(init.body).not.toContain("test-secret");
});

it("refreshes the session token on 401, retries once, and uses the new token later", async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: "expired" }), { status: 401 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ session_token: "fresh-secret" })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })));
  vi.stubGlobal("fetch", fetcher);
  const client = createHttpClient({ session_token: "old-secret" } as never);
  await client.call("workspace_snapshot", { taskId: "task-a" });
  await client.call("workspace_snapshot", { taskId: "task-a" });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/command", "/api/bootstrap", "/api/command", "/api/command"]);
  expect(fetcher.mock.calls[0][1].headers["X-Entwurf-Session"]).toBe("old-secret");
  expect(fetcher.mock.calls[2][1].headers["X-Entwurf-Session"]).toBe("fresh-secret");
  expect(fetcher.mock.calls[3][1].headers["X-Entwurf-Session"]).toBe("fresh-secret");
});

it("reports server rejection without treating it as a saved snapshot", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "stale version" }), { status: 409 })));
  const client = createHttpClient({ session_token: "secret" } as never);
  await expect(client.call("create_task", { title: "test" })).rejects.toThrow("stale version");
});

it("opens automation setup on the current local HTTP port", async () => {
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  try {
    await createHttpClient({ session_token: "secret" } as never).call("open_automation_setup", undefined);
    expect(opened).toHaveBeenCalledWith("/pair.html", "_blank", "noopener,noreferrer");
  } finally { opened.mockRestore(); }
});

it("creates a new document identity even when sessionStorage is cloned", async () => {
  sessionStorage.setItem("entwurf.http-client.v1", "inherited-id");
  const first = (await import("./http-client")).httpClientId();
  vi.resetModules();
  const second = (await import("./http-client")).httpClientId();
  expect(first).not.toBe("inherited-id");
  expect(second).not.toBe(first);
});

it("restores only project selection into the new server session", async () => {
  sessionStorage.setItem("entwurf.http-selection.v1", JSON.stringify({ root: "/projects/p", taskId: "task-a" }));
  const call = vi.fn().mockResolvedValue(null);
  await restoreHttpSelection({ call } as never);
  expect(call.mock.calls).toEqual([["load_existing_project", { root: "/projects/p" }], ["workspace_snapshot", { taskId: "task-a" }]]);
});

it("clears the saved selection and resolves when project restore fails", async () => {
  sessionStorage.setItem("entwurf.http-selection.v1", JSON.stringify({ root: "/projects/missing", taskId: "task-a" }));
  const call = vi.fn().mockRejectedValueOnce(new Error("project missing"));
  await expect(restoreHttpSelection({ call } as never)).resolves.toBeUndefined();
  expect(call).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem("entwurf.http-selection.v1")).toBeNull();
});

it("clears the saved selection and resolves when the stored task snapshot fails", async () => {
  sessionStorage.setItem("entwurf.http-selection.v1", JSON.stringify({ root: "/projects/p", taskId: "stale-task" }));
  const call = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("task missing"));
  await expect(restoreHttpSelection({ call } as never)).resolves.toBeUndefined();
  expect(call.mock.calls).toEqual([["load_existing_project", { root: "/projects/p" }], ["workspace_snapshot", { taskId: "stale-task" }]]);
  expect(sessionStorage.getItem("entwurf.http-selection.v1")).toBeNull();
});

it("stages generated image bytes before the domain import and forwards the opaque handle", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify([{ path: "/uploads/opaque", name: "generated-image" }]))).mockResolvedValueOnce(new Response(JSON.stringify({ project: {} }))).mockResolvedValueOnce(new Response("null"));
  vi.stubGlobal("fetch", fetcher);
  await createHttpClient({ session_token: "secret" } as never).call("import_generated_image", { taskId: "t", baseVersionId: "v", runId: "r", promptSha256: "p", bytes: [1,2], expectedSha256: "s", mimeType: "image/png" });
  expect(fetcher.mock.calls[0][0]).toBe("/api/uploads");
  expect(fetcher.mock.calls[0][1].body).toBeInstanceOf(FormData);
  const command = JSON.parse(fetcher.mock.calls[1][1].body);
  expect(command.args.path).toBe("/uploads/opaque");
  expect(command.args.bytes).toBeUndefined();
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({command: "discard_uploads", args: {paths: ["/uploads/opaque"]}});
});
it("discards the owned temporary upload after a rejected image import", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify([{path:"/uploads/owned/image"}]))).mockResolvedValueOnce(new Response(JSON.stringify({error:"stale version"}),{status:409})).mockResolvedValueOnce(new Response("null"));
  vi.stubGlobal("fetch", fetcher);
  await expect(createHttpClient({session_token:"secret"} as never).call("import_generated_image",{taskId:"t",baseVersionId:"old",runId:"r",promptSha256:"p",bytes:[1],expectedSha256:"s",mimeType:"image/png"})).rejects.toThrow("stale version");
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({command:"discard_uploads",args:{paths:["/uploads/owned/image"]}});
});

it("returns a successful note import even when cleanup fails", async () => {
  const imported = { root: "/projects/p", project: null };
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify([{ path: "/uploads/note" }])))
    .mockResolvedValueOnce(new Response(JSON.stringify(imported)))
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: "cleanup failed" }), { status: 500 }));
  vi.stubGlobal("fetch", fetcher);
  const client = createHttpClient({ session_token: "secret" } as never);
  await expect(client.call("import_note_text", { taskId: "task-a", text: "笔记正文" })).resolves.toEqual(imported);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/uploads", "/api/command", "/api/command"]);
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ command: "import_sources", args: { taskId: "task-a", paths: ["/uploads/note"] } });
  expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({ command: "discard_uploads", args: { paths: ["/uploads/note"] } });
});

it("rejects empty, excessive, or non-portable source files before uploading", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const client = createHttpClient({ session_token: "secret" } as never);
  await expect(client.call("choose_sources", { files: [new File([], "空.pdf")] })).rejects.toThrow("不能添加空文件：空.pdf");
  const many = Array.from({ length: 65 }, (_, index) => new File(["x"], `note-${index}.md`));
  await expect(client.call("choose_sources", { files: many })).rejects.toThrow("一次最多添加 64 个资料文件。");
  await expect(client.call("choose_sources", { files: [new File(["x"], "问题?.pdf")] })).rejects.toThrow("文件名不能用于本机保存：问题?.pdf");
  await expect(client.call("choose_sources", { files: [new File(["x"], "CON.pdf")] })).rejects.toThrow("文件名不能用于本机保存：CON.pdf");
  expect(fetcher).not.toHaveBeenCalled();
});
