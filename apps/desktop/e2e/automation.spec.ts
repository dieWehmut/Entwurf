import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";

// The workspace rejects reusing one file digest for multiple run IDs. Give
// the existing public PNG a per-page text tag while preserving its pixels.
function fixturePage(png: Buffer, index: number) {
  const data = Buffer.from("tEXtPage\0" + index);
  const chunk = Buffer.alloc(data.length + 8);
  chunk.writeUInt32BE(data.length - 4);
  data.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(data), 4 + data.length);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

const automationOrigin = "http://127.0.0.1:48123";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization,Content-Type",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Expose-Headers": "X-Entwurf-Sha256",
};
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

interface StudySubmission {
  run_id: string; task_id: string; base_version_id: string; prompt: string; expected_provider?: string;
  style_reference?: { sha256: string; mime_type: string; base64: string };
}
interface MockJob { job: Record<string, unknown>; bytes?: Buffer }

function studyAutomation(page: Page, original: Buffer, options: { holdSecond?: boolean } = {}) {
  const submissions: StudySubmission[] = [];
  const jobs = new Map<string, MockJob>();
  const state = { starts: 0, acks: 0, cancels: 0, artifacts: 0, storedBeforeAck: true };
  async function handle(route: Route, url: URL, method: string) {
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: corsHeaders });
    const json = (value: unknown) => route.fulfill({ status: 200, headers: corsHeaders, contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname.endsWith("/status")) return json({ connected: true, available: true, reason: "本地验收服务", provider: "browser", style_reference: true });
    if (url.pathname.endsWith("/runs") && method === "POST") {
      state.starts++;
      const body = route.request().postDataJSON() as StudySubmission;
      submissions.push(body);
      const meta = {
        ...body,
        prompt_sha256: sha256(body.prompt),
        ...(body.style_reference && { reference_sha256: body.style_reference.sha256 }),
      };
      if (options.holdSecond && state.starts === 2) {
        const job = { ...meta, phase: "generating", reason: "本地测试等待" };
        jobs.set(body.run_id, { job });
        return json(job);
      }
      const bytes = fixturePage(original, state.starts);
      const job = { ...meta, phase: "awaiting_import", sha256: sha256(bytes), mime_type: "image/png" };
      jobs.set(body.run_id, { job, bytes });
      return json(job);
    }
    if (url.pathname.endsWith("/runs") && method === "GET") return json([...jobs.values()].map(entry => entry.job));
    const runId = url.pathname.includes("/runs/") ? decodeURIComponent(url.pathname.split("/runs/")[1].split("/")[0]) : "";
    const entry = jobs.get(runId);
    if (url.pathname.endsWith("/artifact")) {
      state.artifacts++;
      if (!entry?.bytes || typeof entry.job.sha256 !== "string") return route.fulfill({ status: 404, headers: corsHeaders });
      return route.fulfill({ status: 200, headers: { ...corsHeaders, "X-Entwurf-Sha256": entry.job.sha256 }, contentType: "image/png", body: entry.bytes });
    }
    if (url.pathname.endsWith("/cancel")) {
      state.cancels++;
      if (entry) entry.job = { ...entry.job, phase: "cancelled" };
      return json(entry?.job ?? { error: "run_not_found" });
    }
    if (url.pathname.endsWith("/ack")) {
      state.acks++;
      const expected = entry?.job.sha256;
      if (typeof expected === "string") {
        state.storedBeforeAck = state.storedBeforeAck && await page.evaluate(async (sha: string) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open("entwurf.workspace.v1"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
          return new Promise<boolean>(resolve => {
            const request = db.transaction("files", "readonly").objectStore("files").openCursor();
            request.onsuccess = () => { const cursor = request.result; if (!cursor) { db.close(); resolve(false); return; } if (String(cursor.key).endsWith("/project.json")) { const project = JSON.parse(new TextDecoder().decode(cursor.value)); if (project.generated_images?.some((image: { sha256: string }) => image.sha256 === sha)) { db.close(); resolve(true); return; } } cursor.continue(); };
          });
        }, expected);
      }
      if (entry) entry.job = { ...entry.job, phase: "completed" };
      return json(entry?.job ?? { error: "run_not_found" });
    }
    if (runId && method === "GET") {
      if (!entry) return route.fulfill({ status: 404, headers: corsHeaders });
      return json(entry.job);
    }
    return route.fulfill({ status: 404, headers: corsHeaders });
  }
  return { handle, submissions, state };
}

async function offlineAutomation(page: Page, context: BrowserContext, baseURL: string | undefined,
  handle: (route: Route, url: URL, method: string) => Promise<void> | void) {
  const local = new URL(baseURL!).origin;
  const external: string[] = [];
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol)) {
      if (url.hostname === "chatgpt.com" || url.hostname.endsWith(".chatgpt.com") || (url.origin !== local && url.origin !== automationOrigin)) {
        external.push(url.origin + url.pathname);
        return route.abort();
      }
      if (url.origin === automationOrigin) {
        if (!url.pathname.startsWith("/api/automation/")) {
          external.push(url.origin + url.pathname);
          return route.abort();
        }
        return handle(route, url, request.method());
      }
    }
    return route.continue();
  });
  await page.addInitScript(() => localStorage.setItem("entwurf.automation-access.v1", JSON.stringify({ token: "fixture-only", base_url: "http://127.0.0.1:48123" })));
  return external;
}

async function expectPdfPages(page: Page, count: number) {
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载 PDF", exact: true }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toMatch(/\.pdf$/i);
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await getDocument({ data: new Uint8Array(await readFile((await file.path())!)) }).promise;
  expect(document.numPages).toBe(count);
  expect(await document.getOutline()).toHaveLength(count);
  await document.destroy();
}

test("单页试印只生成第 1 页", async ({ page, context, baseURL }) => {
  test.setTimeout(210_000);
  const original = await readFile(fileURLToPath(new URL("../../../fixtures/public/ingestion/bilingual.png", import.meta.url)));
  const reference = await readFile(fileURLToPath(new URL("../public/icon.png", import.meta.url)));
  const referenceSha = sha256(reference);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const mock = studyAutomation(page, original);
  const external = await offlineAutomation(page, context, baseURL, mock.handle);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("./");
  await expect(page.getByLabel("选择风格参考图")).toBeEnabled({ timeout: 60_000 });
  await page.getByLabel("选择风格参考图").setInputFiles({ name: "lesson-reference.png", mimeType: "image/png", buffer: reference });
  await expect(page.getByRole("img", { name: "风格参考图预览" })).toBeVisible();
  await button("课堂讲义").click();
  await expect(page.getByLabel("生成页数")).toHaveValue("3");
  await page.getByLabel("笔记内容", { exact: true }).fill("单页试印课堂讲义");
  await button("核对出图内容").click();
  await expect(button("确认生成 3 页")).toBeVisible();
  expect(mock.submissions).toHaveLength(0);
  expect(mock.state.starts).toBe(0);
  await button("只生成第 1 页").click();
  await expect(page.getByText("课堂讲义 · 已保存 1 / 3 页", { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(button("继续生成第 2 至 3 页")).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "已保存页数" })).toHaveAttribute("value", "1");
  await expect.poll(() => mock.state.starts).toBe(1);
  await expect.poll(() => mock.state.acks).toBe(1);
  expect(mock.state.artifacts).toBe(1);
  expect(mock.state.storedBeforeAck).toBe(true);
  const first = mock.submissions[0];
  expect(first.prompt).toContain("只绘制第 1 页");
  expect(first.prompt).toContain("单页试印课堂讲义");
  expect(first.expected_provider).toBe("browser");
  expect(first.style_reference?.sha256).toBe(referenceSha);
  expect(first.style_reference?.mime_type).toBe("image/png");
  expect(Buffer.from(first.style_reference!.base64, "base64").equals(reference)).toBe(true);
  expect(JSON.stringify(first)).toContain(referenceSha);
  await button("继续生成第 2 至 3 页").click();
  await expect(page.getByText("课堂讲义 · 共 3 页", { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole("navigation", { name: "选择预览页" }).getByRole("button")).toHaveCount(3);
  await expect.poll(() => mock.state.starts).toBe(3);
  await expect.poll(() => mock.state.acks).toBe(3);
  expect(mock.state.artifacts).toBe(3);
  expect(mock.state.storedBeforeAck).toBe(true);
  expect(mock.submissions).toHaveLength(3);
  for (const [index, marker] of ["只绘制第 1 页", "只绘制第 2 页", "只绘制第 3 页"].entries())
    expect(mock.submissions[index].prompt).toContain(marker);
  expect(new Set(mock.submissions.map(item => item.run_id)).size).toBe(3);
  expect(new Set(mock.submissions.map(item => item.task_id)).size).toBe(1);
  expect(new Set(mock.submissions.map(item => item.base_version_id)).size).toBe(1);
  expect(mock.submissions.every(item => item.style_reference?.sha256 === referenceSha)).toBe(true);
  await expectPdfPages(page, 3);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test("停止生成后恢复", async ({ page, context, baseURL }) => {
  test.setTimeout(210_000);
  const original = await readFile(fileURLToPath(new URL("../../../fixtures/public/ingestion/bilingual.png", import.meta.url)));
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const mock = studyAutomation(page, original, { holdSecond: true });
  const external = await offlineAutomation(page, context, baseURL, mock.handle);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("./");
  await button("课堂讲义").click();
  await expect(page.getByLabel("生成页数")).toHaveValue("3");
  await page.getByLabel("笔记内容", { exact: true }).fill("停止后恢复的三页讲义");
  await button("生成讲义").click();
  await expect.poll(() => mock.state.starts, { timeout: 120_000 }).toBe(2);
  await expect.poll(() => mock.state.acks).toBe(1);
  await expect(page.getByText("正在生成图片", { exact: true })).toBeVisible({ timeout: 15_000 });
  const stop = button("停止生成");
  await expect(stop).toBeEnabled();
  await stop.click();
  await expect(page.getByRole("alert")).toContainText("已停止后续生成", { timeout: 15_000 });
  await expect.poll(() => mock.state.cancels).toBe(1);
  await expect(page.getByText("课堂讲义 · 已保存 1 / 3 页", { exact: true })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "已保存页数" })).toHaveAttribute("value", "1");
  await expect(button("继续生成第 2 至 3 页")).toBeEnabled();
  expect(mock.state.starts).toBe(2);
  expect(mock.state.acks).toBe(1);
  expect(mock.state.artifacts).toBe(1);
  await button("继续生成第 2 至 3 页").click();
  await expect(page.getByText("课堂讲义 · 共 3 页", { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole("navigation", { name: "选择预览页" }).getByRole("button")).toHaveCount(3);
  await expect.poll(() => mock.state.starts).toBe(4);
  await expect.poll(() => mock.state.acks).toBe(3);
  expect(mock.state.cancels).toBe(1);
  expect(mock.state.artifacts).toBe(3);
  expect(mock.state.storedBeforeAck).toBe(true);
  expect(mock.submissions).toHaveLength(4);
  expect(new Set(mock.submissions.map(item => item.run_id)).size).toBe(4);
  expect(new Set(mock.submissions.map(item => item.task_id)).size).toBe(1);
  expect(new Set(mock.submissions.map(item => item.base_version_id)).size).toBe(1);
  expect(mock.submissions[0].prompt).toContain("只绘制第 1 页");
  expect(mock.submissions[1].prompt).toContain("只绘制第 2 页");
  expect(mock.submissions[2].prompt).toBe(mock.submissions[1].prompt);
  expect(mock.submissions[3].prompt).toContain("只绘制第 3 页");
  expect(mock.submissions.filter(item => item.prompt.includes("只绘制第 1 页"))).toHaveLength(1);
  expect(mock.submissions.slice(1).every(item => item.prompt !== mock.submissions[0].prompt)).toBe(true);
  expect(new Set(mock.submissions.map(item => item.prompt)).size).toBe(3);
  await expectPdfPages(page, 3);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

for (const scenario of ["note", "handout", "review", "mind-map", "success", "corrupt", "stale", "reject", "paused", "unknown"] as const) test(`automation recovery ${scenario}: real persistence and bounded retries`, async ({ page }) => {
  const study = ["handout", "review", "mind-map"].includes(scenario);
  const submissions: { task_id: string; run_id: string; base_version_id: string; prompt: string }[] = [];
  if (scenario === "handout") test.setTimeout(210_000);
  const pageErrors: string[] = [];
  if (scenario === "stale") {
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("console", message => { if (message.type() === "error") pageErrors.push(message.text()); });
  }
  const original = await readFile(fileURLToPath(new URL("../../../fixtures/public/ingestion/bilingual.png", import.meta.url)));
  let bytes: Buffer = original;
  let sha = createHash("sha256").update(bytes).digest("hex");
  let starts = 0, acks = 0, ready = false, storedBeforeAck = false, artifactRequests = 0, lists = 0;
  let job: Record<string, unknown> | undefined;
  await page.addInitScript(() => localStorage.setItem("entwurf.automation-access.v1", JSON.stringify({ token: "fixture-only", base_url: "http://127.0.0.1:48123" })));
  await page.route("http://127.0.0.1:48123/api/automation/**", async route => {
    const url = new URL(route.request().url());
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization,Content-Type", "Access-Control-Expose-Headers": "X-Entwurf-Sha256" };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const json = (value: unknown) => route.fulfill({ status: 200, headers, contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname.endsWith("/status")) return json({ connected: true, available: true, reason: "本地验收服务", provider: "browser" });
    if (url.pathname.endsWith("/runs") && route.request().method() === "POST") {
      starts++; const body = route.request().postDataJSON();
      if(scenario === "reject") return route.fulfill({status:409,headers,contentType:"application/json",body:JSON.stringify({error:"run_active"})});
      job = { ...body, prompt_sha256: createHash("sha256").update(body.prompt).digest("hex"), phase: scenario === "paused" ? "paused" : "generating", reason: "本地测试等待" };
      if (scenario === "note" || study) {
        expect(acks).toBe(starts - 1);
        expect(body.expected_provider).toBe("browser");
        if (study) {
          bytes = fixturePage(original, starts);
          sha = createHash("sha256").update(bytes).digest("hex");
        }
        submissions.push(body);
        job = { ...job, phase: "awaiting_import", sha256: sha, mime_type: "image/png" };
      }
      if(scenario === "unknown") return route.abort("failed");
      return json(job);
    }
    if (url.pathname.endsWith("/runs")) {
      lists++;
      if (job && ready && job.phase !== "completed" && job.phase !== "cancelled") job = { ...job, phase: "awaiting_import", sha256: sha, mime_type: "image/png" };
      return json(job ? [job] : []);
    }
    if (url.pathname.endsWith("/artifact")) { artifactRequests++; return route.fulfill({ status: 200, headers: { ...headers, "X-Entwurf-Sha256": sha }, contentType: "image/png", body: bytes }); }
    if (url.pathname.endsWith("/cancel")) { job = { ...job, phase: "cancelled" }; return json(job); }
    if (url.pathname.endsWith("/ack")) {
      storedBeforeAck = await page.evaluate(async expected => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => { const request = indexedDB.open("entwurf.workspace.v1"); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        return new Promise<boolean>(resolve => {
          const request = db.transaction("files", "readonly").objectStore("files").openCursor();
          request.onsuccess = () => { const cursor = request.result; if (!cursor) { db.close(); resolve(false); return; } if (String(cursor.key).endsWith("/project.json")) { const project = JSON.parse(new TextDecoder().decode(cursor.value)); if (project.generated_images?.some((image: { sha256: string }) => image.sha256 === expected)) { db.close(); resolve(true); return; } } cursor.continue(); };
        });
      }, sha);
      acks++; if (scenario === "corrupt") return route.fulfill({status:503,headers,contentType:"application/json",body:JSON.stringify({error:"fixture acknowledgment interrupted"})});
      job = { ...job, phase: "completed" }; return json(job);
    }
    return route.fulfill({ status: 404, headers });
  });
  await page.goto("./");
  if (study) {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const format = scenario === "handout" ? "课堂讲义" : scenario === "review" ? "复习资料" : "思维导图";
    const count = scenario === "handout" ? 3 : scenario === "review" ? 4 : 1;
    await button(format).click();
    if (count > 1) await expect(page.getByLabel("生成页数")).toHaveValue(String(count));
    else await expect(page.getByLabel("生成页数")).toHaveCount(0);
    if (scenario === "handout") {
      await button("添加资料").click();
      const chooser = page.waitForEvent("filechooser");
      await button("添加本地文件").click();
      await (await chooser).setFiles(["two-pages.pdf", "scanned.pdf"].map(name =>
        fileURLToPath(new URL(`../../../fixtures/public/ingestion/${name}`, import.meta.url))));
      await expect(page.getByText(/已选 2 份资料/)).toBeVisible();
    }
    await page.getByLabel("笔记内容", { exact: true }).fill("公开测试内容与课堂要点");
    await expect(page.getByText(/发送至 ChatGPT 网页图像/)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("complementary", { name: "任务侧栏" })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await button(scenario === "handout" ? "生成讲义" : scenario === "review" ? "生成复习资料" : "生成导图").click();
    await expect(page.getByText(`${format} · 共 ${count} 页`, { exact: true })).toBeVisible({ timeout: scenario === "handout" ? 180_000 : 30_000 });
    await expect(button("放大图片")).toBeVisible();
    expect([starts, acks, artifactRequests]).toEqual([count, count, count]);
    expect(storedBeforeAck).toBe(true);
    expect(new Set(submissions.map(item => item.run_id)).size).toBe(count);
    expect(new Set(submissions.map(item => item.task_id)).size).toBe(1);
    expect(new Set(submissions.map(item => item.base_version_id)).size).toBe(1);
    expect(new Set(submissions.map(item => item.prompt)).size).toBe(count);
    expect(submissions.every(item => !item.prompt.includes("/uploads/"))).toBe(true);
    if (scenario === "handout") {
      const prompts = submissions.map(item => item.prompt).join("\n");
      expect(prompts).toContain("two-pages");
      expect(prompts).toContain("scanned");
    }
    if (count > 1) {
      await button("上一页").click();
      await expect(page.getByText(`${count - 1} / ${count}`, { exact: true })).toBeVisible();
    } else expect(submissions[0].prompt).toContain("思维导图");
    const downloaded = page.waitForEvent("download");
    await button("下载 PDF").click();
    const file = await downloaded;
    expect(file.suggestedFilename()).toMatch(/\.pdf$/i);
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const document = await getDocument({ data: new Uint8Array(await readFile((await file.path())!)) }).promise;
    expect(document.numPages).toBe(count);
    expect(await document.getOutline()).toHaveLength(count);
    await document.destroy();
    expect(starts).toBe(count);
    return;
  }
  if (scenario === "note") {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const editor = page.getByLabel("笔记内容", { exact: true });
    await expect(editor).toBeVisible();
    await expect(page.getByLabel("项目名称", { exact: true })).not.toBeVisible();
    await button("月相变化").click();
    await expect(editor).toHaveValue(/上弦月/);
    await expect(editor).toBeFocused();
    await button("打开资料库").click();
    await expect(page.getByText("资料库还是空的")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(/上弦月/);
    expect(starts).toBe(0);
    await button("添加资料").click();
    const picking = page.waitForEvent("filechooser");
    await button("添加本地文件").click();
    await (await picking).setFiles({ name: "月相.md", mimeType: "text/markdown", buffer: Buffer.from("# 月相\n\n月球反射太阳光。") });
    await editor.fill("画一页月相笔记");
    const styles = page.getByRole("button", { name: /^笔记风格/ });
    await styles.click();
    await page.getByRole("radio", { name: "手写笔记" }).click();
    await styles.click();
    const extra = page.getByLabel("补充风格要求");
    await extra.fill("需要清除的要求");
    await extra.press("Enter");
    await button("清除自定义风格").click();
    await styles.click();
    await expect(extra).toHaveValue("");
    await extra.fill("淡金色月亮");
    await extra.press("Enter");
    await expect(page.getByText("淡金色月亮", { exact: true })).toBeVisible();
    await expect(page.getByText(/已选 1 份资料/)).toBeVisible();
    await button("生成图片").click();
    await expect(page.locator(".note-result img").first()).toBeVisible({ timeout: 15_000 });
    for (const text of ["月球反射太阳光", "画一页月相笔记", "手写笔记", "淡金色月亮"])
      expect(job?.prompt).toContain(text);
    expect(job?.prompt).not.toContain("需要清除的要求");
    expect(storedBeforeAck).toBe(true);
    expect([starts, acks, artifactRequests]).toEqual([1, 1, 1]);
    await button("放大图片").click();
    const preview = page.getByRole("dialog", { name: "笔记图片预览" });
    const original = preview.getByRole("img", { name: "笔记原图" });
    const width = await original.evaluate(img => img.clientWidth);
    expect(width).toBeGreaterThan(0);
    await button("放大").click();
    await expect(preview.getByLabel("当前缩放比例")).toHaveText("125%");
    expect(await original.evaluate(img => img.clientWidth)).toBeGreaterThan(width);
    await page.keyboard.press("=");
    await expect(preview.getByLabel("当前缩放比例")).toHaveText("150%");
    await page.keyboard.press("0");
    await expect(preview.getByLabel("当前缩放比例")).toHaveText("100%");
    await page.keyboard.press("-");
    await page.keyboard.press("Escape");
    await button("放大图片").click();
    await expect(preview.getByLabel("当前缩放比例")).toHaveText("100%");
    await button("关闭预览").click();
    const download = page.waitForEvent("download");
    await page.getByText("保存原图", { exact: true }).click();
    expect(await readFile((await (await download).path())!)).toEqual(bytes);
    await page.locator(".note-home").getByRole("button", { name: "新笔记", exact: true }).click();
    await button("添加资料").click();
    await button("从资料库选择").click();
    const library = page.getByRole("dialog", { name: "从资料库选择" });
    await library.getByLabel("搜索资料").fill("月球反射");
    await library.getByText("全选搜索结果", { exact: true }).click();
    await expect(library.getByRole("checkbox", { checked: true })).toHaveCount(1);
    await library.getByRole("button", { name: "添加资料", exact: true }).click();
    await expect(page.locator(".note-attachments")).toContainText("月相");
    await expect(button("生成图片")).toBeEnabled();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    expect(starts).toBe(1);
    return;
  }
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建项目", exact: true }).click();
  await page.getByLabel("项目名称").fill("图片自动化验收"); await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建任务", exact: true }).click();
  await page.getByLabel("任务标题").fill("图片任务"); await page.getByRole("button", { name: "创建任务", exact: true }).click();
  const chooser = page.waitForEvent("filechooser"); await page.getByRole("button", { name: "选择本机文件并导入" }).click();
  await (await chooser).setFiles({ name: "image.md", mimeType: "text/markdown", buffer: Buffer.from("# Probability\n\nProbability measures uncertainty.\n") });
  await expect(page.getByText("image.md", { exact: true })).toBeVisible();
  const tasks = () => page.getByRole("navigation").getByRole("button", { name: /^任务/ }).click();
  await tasks(); await page.getByLabel("图片生成提示").fill("Draw a probability study diagram.");
  await expect(page.getByRole("button", { name: "启动一次图片生成" })).toBeEnabled();
  await page.getByRole("button", { name: "启动一次图片生成" }).click();
  if (scenario === "reject") {
    await expect(page.getByRole("alert")).toContainText("本次提交已被拒绝");
    const before=lists; await expect.poll(()=>lists,{timeout:10_000}).toBeGreaterThanOrEqual(before+3);
    await expect(page.getByText("等待执行",{exact:true})).toHaveCount(0);
    await expect(page.getByRole("button",{name:"启动一次图片生成"})).toBeEnabled(); expect(starts).toBe(1); return;
  }
  if (scenario === "paused") {
    await expect(page.getByText("观察已暂停",{exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"启动一次图片生成"})).toBeDisabled();
    await page.getByRole("button",{name:"停止观察"}).click();
    await expect(page.getByText("观察已停止",{exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"启动一次图片生成"})).toBeEnabled(); expect(starts).toBe(1); return;
  }
  await expect(page.getByText("等待生成", { exact: true })).toBeVisible(); expect(starts).toBe(1);
  await page.reload(); await tasks(); await expect(page.getByText("等待生成", { exact: true })).toBeVisible(); expect(starts).toBe(1);
  if (scenario === "stale") {
    await page.getByRole("navigation").getByRole("button", { name: /^结果/ }).click();
    await page.getByLabel("节点标题").fill("Newer knowledge version");
    await page.getByRole("button", {name: "保存节点修改"}).click();
    await expect(page.getByText("保存节点完成", {exact: true})).toBeVisible();
    await tasks(); ready = true;
    await expect(page.getByRole("button", {name: "查看原始图片"})).toBeVisible();
    await expect(page.getByRole("button", {name: "继续导入图片"})).toHaveCount(0);
    const persistedFiles = () => page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>(resolve => {const req=indexedDB.open("entwurf.workspace.v1");req.onsuccess=()=>resolve(req.result);});
      return new Promise<Record<string, number[]>>(resolve => {
        const files: Record<string, number[]> = {};
        const req = db.transaction("files").objectStore("files").openCursor();
        req.onsuccess = () => { const entry = req.result; if (!entry) {db.close();resolve(files);return;} files[String(entry.key)] = Array.from(entry.value as Uint8Array); entry.continue(); };
      });
    });
    const before = await persistedFiles(); expect(artifactRequests).toBe(0);
    const review = async () => {
      await page.getByRole("button", {name: "查看原始图片"}).click();
      const preview = page.getByRole("img", {name: /原始生成图片/});
      await expect(preview).toBeVisible();
      await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
      await expect(page.getByText(`任务：${job!.task_id} · SHA-256：${sha}`, {exact:true})).toBeVisible();
      await expect(page.getByText(`运行：${job!.run_id} · 基础版本：${job!.base_version_id}`, {exact:true})).toBeVisible();
      const download = page.waitForEvent("download");
      await page.getByRole("link", {name: "下载原始图片"}).click();
      expect(await readFile((await (await download).path())!)).toEqual(bytes);
    };
    await review();
    const initialLists = lists;
    await expect.poll(() => lists, {timeout: 10_000}).toBeGreaterThanOrEqual(initialLists + 2);
    expect(artifactRequests).toBe(1);
    await page.reload(); await tasks(); await review();
    expect(artifactRequests).toBe(2);
    await page.getByRole("button", {name:"停止观察"}).click();
    await expect(page.getByText("观察已停止",{exact:true})).toBeVisible();
    await expect(page.getByRole("link", {name:"下载原始图片"})).toBeVisible();
    expect(artifactRequests).toBe(2);
    await page.reload(); await tasks(); await review();
    expect(artifactRequests).toBe(3);
    expect(await persistedFiles()).toEqual(before);
    expect(acks).toBe(0); expect(starts).toBe(1);
    await expect(page.getByRole("button", {name:"继续导入图片"})).toHaveCount(0);
    await page.getByLabel("图片生成提示").fill("another explicit prompt");
    await expect(page.getByRole("button",{name:"启动一次图片生成"})).toBeEnabled();
    expect(page.url()).toContain("http://127.0.0.1:");
    await expect(page).toHaveTitle(/Entwurf/);
    await expect(page.locator("vite-error-overlay")).toHaveCount(0);
    await page.getByRole("img", {name:/原始生成图片/}).scrollIntoViewIfNeeded();
    await page.screenshot({ path: "/tmp/entwurf-retained-original-desktop.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("complementary", { name: "任务侧栏" })).toHaveCount(0);
    await page.getByRole("img", {name:/原始生成图片/}).scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: "/tmp/entwurf-retained-original-mobile.png" });
    expect(pageErrors).toEqual([]);
    return;
  }
  ready = true;
  await expect(page.getByRole("heading", { name: "生成图片结果" })).toBeVisible();
  await expect(page.getByRole("img", { name: /ChatGPT 生成图片/ })).toBeVisible();
  expect(acks).toBe(1); expect(storedBeforeAck).toBe(true);
  if (scenario === "corrupt") {
    const initialLists=lists;
    await expect.poll(()=>lists,{timeout:10_000}).toBeGreaterThanOrEqual(initialLists+3);
    expect(artifactRequests).toBe(1); expect(acks).toBe(1);
    await page.evaluate(async()=>{
      const db=await new Promise<IDBDatabase>(resolve=>{const req=indexedDB.open("entwurf.workspace.v1");req.onsuccess=()=>resolve(req.result);});
      await new Promise<void>((resolve,reject)=>{
        const tx=db.transaction(["files","meta"],"readwrite"); const cursor=tx.objectStore("files").openCursor();
        cursor.onsuccess=()=>{const entry=cursor.result;if(entry){if(String(entry.key).includes("/generated/"))entry.update(new Uint8Array([0]));entry.continue();}};
        const meta=tx.objectStore("meta").get("state");meta.onsuccess=()=>tx.objectStore("meta").put({...meta.result,revision:meta.result.revision+1},"state");
        tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>reject(tx.error);
      });
    });
    await page.getByRole("button",{name:"确认已保存图片"}).click();
    await expect(page.getByRole("alert").filter({hasText:/retained image|image.*changed/i})).toBeVisible();
    expect(acks).toBe(1); expect(artifactRequests).toBe(1);
    return;
  }
  await page.reload(); await tasks(); await expect(page.getByRole("img", { name: /ChatGPT 生成图片/ })).toBeVisible();
  expect(starts).toBe(1);
  const download = page.waitForEvent("download"); await page.getByRole("button", { name: "下载原始图片" }).click();
  expect(await readFile((await (await download).path())!)).toEqual(bytes);
  await page.screenshot({ path: "/tmp/entwurf-generated-image-result.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("heading", { name: "生成图片结果" }).scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: "/tmp/entwurf-generated-image-mobile.png" });
});
