import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { AutomationPanel } from "./AutomationPanel";
import { fixture } from "../../tests/protocol-fixture";
import type { AutomationRun } from "../lib/automation";
import type { WorkspaceClient } from "../lib/workspace";

const paused: AutomationRun = { run_id: "previous", task_id: "task-1", base_version_id: "version-1",
  prompt_sha256: "a".repeat(64), phase: "paused", pre_submit_retryable: true, pre_submit_parked: true };
beforeEach(() => { localStorage.clear(); vi.stubGlobal("crypto", webcrypto); });
afterEach(() => vi.unstubAllGlobals());
function setup(provider: string, runs: AutomationRun[] = [], busy = false) {
  const posts: string[] = [];
  const status = { connected: true, available: true, reason: "ready", provider, busy };
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
    if (options.method === "POST") {
      posts.push(url);
      return Response.json({ ...JSON.parse(String(options.body)), phase: "queued" });
    }
    return Response.json(url.endsWith("/status") ? status : runs);
  }));
  const client = { runtime: "native", available: true, call: vi.fn().mockResolvedValue({
    token: "fixture", base_url: "http://127.0.0.1:48123" }) } as unknown as WorkspaceClient;
  render(<AutomationPanel snapshot={fixture()} client={client} run={vi.fn()} locked={false} />);
  const start = screen.getByRole("button", { name: "启动一次图片生成" });
  fireEvent.change(screen.getByLabelText("图片生成提示"), { target: { value: "Public fixture." } });
  return { posts, start, status };
}

it.each(["windows", "codex", ""])("blocks a non-web image provider even if marked ready (%s)", async provider => {
  const { start, posts } = setup(provider);
  await screen.findByText(/请连接 Entwurf 浏览器扩展/);
  expect(start).toBeDisabled();
  fireEvent.click(start);
  expect(posts).toEqual([]);
});

it.each(["windows", "browser"])("does not resume an old native task or automatically replace it (%s)", async provider => {
  const { posts, start } = setup(provider, [paused]);
  await screen.findByText("观察已暂停");
  expect(screen.queryByRole("button", { name: "继续未发送的任务" })).not.toBeInTheDocument();
  expect(start).toBeDisabled();
  expect(posts).toEqual([]);
});

it("checks the provider again on an explicit click", async () => {
  const { posts, start, status } = setup("browser");
  await waitFor(() => expect(start).toBeEnabled());
  status.provider = "windows";
  fireEvent.click(start);
  await screen.findByRole("alert");
  expect(posts).toEqual([]);
});

it("allows one web run, never a second submission from a double click", async () => {
  const { posts, start } = setup("browser");
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  fireEvent.click(start);
  await screen.findByText("等待执行");
  expect(posts).toEqual(["http://127.0.0.1:48123/api/automation/runs"]);
  expect(start).toBeDisabled();
});

it("blocks new tasks while the global queue is occupied", async () => {
  const { posts, start } = setup("browser", [], true);
  await screen.findByText(/已就绪/);
  expect(start).toBeDisabled();
  expect(posts).toEqual([]);
});
