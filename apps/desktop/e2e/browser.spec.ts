import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

async function createProject(page: Page, name: string) {
  await expect(page.getByRole("button", { name: "文件", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建项目", exact: true }).click();
  await expect(page.getByLabel("项目名称")).toBeFocused();
  await page.getByLabel("项目名称").fill(name);
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await expect(page.getByLabel("当前任务")).toBeAttached();
}
async function createTask(page: Page, title: string) {
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await page.getByRole("menuitem", { name: "新建任务", exact: true }).click();
  await page.getByLabel("任务标题").fill(title);
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(page.getByRole("heading", { name: "导入资料", exact: true })).toBeVisible();
}
const nav = (page: Page, name: string) => page.getByRole("navigation").getByRole("button", { name: new RegExp(`^${name}`) }).click();

test("real WASM project imports Markdown and survives reload with original source and nodes", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto("./");
  await expect(page).toHaveTitle("Entwurf · 可验证知识图");
  await expect(page.getByRole("heading", { name: "今天想画什么笔记？", exact: true })).toBeVisible();
  await createProject(page, "浏览器持久化验收");
  await createTask(page, "集合与映射");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择本机文件并导入" }).click();
  await (await chooser).setFiles({ name: "sets.md", mimeType: "text/markdown", buffer: Buffer.from("# 集合\n\n集合是确定对象组成的整体。\n\n## 映射\n\n映射将定义域中的元素对应到值域中的元素。\n") });
  await expect(page.getByText("sets.md", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "重新解析原件" }).click();
  await expect(page.getByText("重新解析原件完成", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await nav(page, "结果");
  await expect(page.getByLabel("节点标题")).toBeVisible();
  await page.getByLabel("节点标题").fill("已保存的集合定义");
  await page.getByRole("button", { name: "保存节点修改" }).click();
  // The input already contains the draft before the worker commits IndexedDB.
  // Wait for the application's post-commit acknowledgement before navigating.
  await expect(page.getByText("保存节点完成", { exact: true })).toBeVisible();
  await expect(page.getByLabel("节点标题")).toHaveValue("已保存的集合定义");
  await page.reload();
  await expect(page.getByLabel("当前任务")).toContainText("集合与映射");
  await nav(page, "结果");
  await expect(page.getByLabel("节点标题")).toHaveValue("已保存的集合定义");
  await page.getByRole("button", { name: "编译预览", exact: true }).click();
  await page.getByRole("button", { name: "编译页面", exact: true }).click();
  await expect(page.getByRole("img", { name: /本地编译第 1 页/ })).toBeVisible({ timeout: 90_000 });
  await page.getByRole("button", { name: "导出 SVG / PNG / PDF", exact: true }).click();
  await expect(page.getByRole("button", { name: "打开 PDF", exact: true })).toBeVisible();
  for (const [label, signature] of [["打开 PDF", "%PDF"], ["打开 PNG 1", "PNG"], ["打开 SVG 1", "<svg"]]) {
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: label, exact: true }).click();
    const downloaded = await downloading;
    const bytes = await readFile((await downloaded.path())!);
    expect(bytes.subarray(0, 100).toString("utf8")).toContain(signature);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: "/tmp/entwurf-browser-persistent-result.png", fullPage: false });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: "/tmp/entwurf-browser-mobile.png", fullPage: false });
  await page.getByRole("button", { name: "打开设置", exact: true }).click();
  await page.getByLabel("设置分类", { exact: true }).selectOption("storage");
  const diagnosticsDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出脱敏诊断", exact: true }).click();
  const diagnostics = await readFile((await (await diagnosticsDownload).path())!, "utf8");
  expect(() => JSON.parse(diagnostics)).not.toThrow();
  expect(diagnostics).not.toContain("已保存的集合定义");
  expect(diagnostics).not.toContain("浏览器持久化验收");
  expect(errors).toEqual([]);
});

test("two tabs keep their active projects separate while sharing the database", async ({ page, context }) => {
  await page.goto("./"); await createProject(page, "项目 A");
  const other = await context.newPage();
  await other.goto("./"); await createProject(other, "项目 B");
  await createTask(page, "只属于 A");
  await createTask(other, "只属于 B");
  // The compact note home hides the workspace toolbar. Refresh on the task’s source page.
  await page.getByRole("button", { name: "刷新工作区" }).click();
  await other.getByRole("button", { name: "刷新工作区" }).click();
  await expect(page.getByLabel("当前任务")).toContainText("只属于 A");
  await expect(page.getByLabel("当前任务")).not.toContainText("只属于 B");
  await expect(other.getByLabel("当前任务")).toContainText("只属于 B");
  await expect(other.getByLabel("当前任务")).not.toContainText("只属于 A");
});

test("real PDF text and image OCR keep original sources and review evidence", async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  const externalRequests: string[] = [];
  const expectedOrigin = new URL(baseURL!).origin;
  page.on("request", request => { if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== expectedOrigin) externalRequests.push(request.url()); });
  await page.goto("./"); await createProject(page, "PDF 与 OCR 验收"); await createTask(page, "真实二进制来源");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择本机文件并导入" }).click();
  await (await chooser).setFiles(["two-pages.pdf", "bilingual.png", "scanned.pdf"].map(name => fileURLToPath(new URL(`../../../fixtures/public/ingestion/${name}`, import.meta.url))));
  for (const name of ["two-pages.pdf", "bilingual.png", "scanned.pdf"]) await expect(page.getByText(name, { exact: true })).toBeVisible({ timeout: 180_000 });
  await nav(page, "结果");
  await expect(page.getByLabel("节点标题")).toBeVisible();
  await expect(page.getByRole("button", { name: "记录审阅并确认" }).first()).toBeVisible();
  await page.reload();
  await nav(page, "资料与风格");
  for (const name of ["two-pages.pdf", "bilingual.png", "scanned.pdf"]) await expect(page.getByText(name, { exact: true })).toBeVisible();
  for (const name of ["two-pages.pdf", "bilingual.png"]) {
    await page.locator("article.source-record").filter({ has: page.getByText(name, { exact: true }) }).getByRole("button", { name: "重新解析原件" }).click();
    await expect(page.getByText("重新解析原件完成", { exact: true })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  }
  expect(externalRequests).toEqual([]);
});

test("a stale tab cannot overwrite a saved node and keeps its unsaved draft", async ({ page, context }) => {
  await page.goto("./"); await createProject(page, "并发编辑验收"); await createTask(page, "同一任务");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择本机文件并导入" }).click();
  await (await chooser).setFiles({ name: "draft.md", mimeType: "text/markdown", buffer: Buffer.from("# Definition\n\nA function maps each input to one output.\n") });
  await expect(page.getByText("draft.md", { exact: true })).toBeVisible(); await nav(page, "结果");
  const other = await context.newPage(); await other.goto("./"); await nav(other, "结果");
  await other.getByLabel("节点标题").fill("保留但不能覆盖的草稿");
  await page.getByLabel("节点标题").fill("已提交的新标题");
  await page.getByRole("button", { name: "保存节点修改" }).click();
  await expect(page.getByText("保存节点完成", { exact: true })).toBeVisible();
  await other.getByRole("button", { name: "保存节点修改" }).click();
  await expect(other.getByRole("alert")).toBeVisible();
  await expect(other.getByLabel("节点标题")).toHaveValue("保留但不能覆盖的草稿");
  await expect(other.getByText(/草稿已过期/)).toBeVisible();
  await other.getByRole("button", { name: "放弃草稿" }).click();
  await expect(other.getByLabel("节点标题")).toHaveValue("已提交的新标题");
});

test("EXIF-rotated JPEGs retain raw dimensions for source anchor validation", async ({ page }) => {
  await page.goto("./"); await createProject(page, "EXIF 来源验收"); await createTask(page, "相机方向");
  const images = await page.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 400; canvas.height = 160;
    const draw = canvas.getContext("2d")!; draw.fillStyle = "white"; draw.fillRect(0, 0, 400, 160); draw.fillStyle = "black"; draw.font = "32px sans-serif"; draw.fillText("Probability 123", 20, 90);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!), "image/jpeg"));
    const jpeg = new Uint8Array(await blob.arrayBuffer());
    return [6, 8].map(orientation => {
      // APP1 Exif/TIFF: one SHORT Orientation tag. JPEG encoded size stays 400x160.
      const exif = new Uint8Array([255,225,0,34,69,120,105,102,0,0,73,73,42,0,8,0,0,0,1,0,18,1,3,0,1,0,0,0,orientation,0,0,0,0,0,0,0]);
      return { orientation, bytes: [...jpeg.subarray(0,2), ...exif, ...jpeg.subarray(2)] };
    });
  });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "选择本机文件并导入" }).click();
  await (await chooser).setFiles(images.map(image => ({ name: `orientation-${image.orientation}.jpg`, mimeType: "image/jpeg", buffer: Buffer.from(image.bytes) })));
  for (const image of images) await expect(page.getByText(`orientation-${image.orientation}.jpg`, { exact: true })).toBeVisible({ timeout: 30_000 });
  await nav(page, "结果");
  await expect(page.getByLabel("来源锚点 JSON")).toContainText('"width": 400');
  await expect(page.getByLabel("来源锚点 JSON")).toContainText('"height": 160');
});

test("settings categories preserve OCR drafts and save real browser preferences across reload", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("./"); await createProject(page, "设置分类验收");
  await page.getByRole("button", { name: "打开设置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "设置", exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "OCR", exact: true }).click();
  await page.getByLabel("OCR 语言").fill("eng");
  await page.getByRole("button", { name: "存储与诊断", exact: true }).click();
  await page.getByRole("button", { name: "OCR", exact: true }).click();
  await expect(page.getByLabel("OCR 语言")).toHaveValue("eng");
  await page.getByRole("button", { name: "保存 OCR 设置", exact: true }).click();
  await expect(page.getByText("保存 OCR 设置完成", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "ChatGPT 连接", exact: true }).click();
  await expect(page.getByRole("button", { name: "ChatGPT 连接设置", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("设置分类", { exact: true }).selectOption("general");
  await page.getByLabel("界面主题", { exact: true }).selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByLabel("设置分类", { exact: true }).selectOption("storage");
  await expect(page.getByRole("link", { name: "网页依赖清单", exact: true })).toHaveAttribute("href", new URL("licenses/dependency-inventory.json", page.url()).pathname);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await nav(page, "项目");
  await expect(page.getByRole("heading", { name: "今天想画什么笔记？", exact: true })).toBeInViewport();
  await page.reload();
  await expect(page.getByRole("button", { name: "打开设置", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "打开设置", exact: true }).click();
  await page.getByLabel("设置分类", { exact: true }).selectOption("ocr");
  await expect(page.getByLabel("OCR 语言")).toHaveValue("eng");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test("刷新后只恢复参考图指纹，手动导入时拦截相同原件", async ({ page, context, baseURL }) => {
  const blocked: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const local = new URL(baseURL!).origin;
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (/^https?:$/.test(url.protocol) && (url.origin !== local || url.pathname.includes("/api/automation"))) {
      blocked.push(url.origin + url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const reference = { name: "lesson-reference.png", mimeType: "image/png", buffer: await readFile(fileURLToPath(new URL("../public/icon.png", import.meta.url))) };
  const referenceHash = createHash("sha256").update(reference.buffer).digest("hex");
  await page.goto("./");
  await expect(page.getByLabel("选择风格参考图")).toBeEnabled();
  await page.getByLabel("选择风格参考图").setInputFiles(reference);
  await expect(page.getByRole("img", { name: "风格参考图预览" })).toBeVisible();
  await button("思维导图").click();
  await page.getByLabel("笔记内容", { exact: true }).fill("参考图讲义");
  await button("从网页逐页导入").click();
  await expect(page.getByLabel("本页出图要求")).toHaveValue(/参考图讲义/);
  await expect(page.getByRole("img", { name: "本册风格参考图" })).toBeVisible();
  await expect(page.getByText("在 ChatGPT 网页生成并下载原图。这里只整理文字，不会自动发送。", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("本页出图要求")).toHaveValue(/参考图讲义/);
  const restored = await page.evaluate(() => Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.getItem(sessionStorage.key(index)!) ?? "").join("\n"));
  expect(restored).toContain(`"referenceHash":"${referenceHash}"`);
  expect(restored).not.toContain(reference.buffer.toString("base64"));
  await expect(page.getByRole("button", { name: "重新选择参考图", exact: true })).toBeVisible();
  await expect(page.getByText("请在 ChatGPT 图像页附上同一张参考图，再粘贴要求。", { exact: true })).toBeVisible();
  await page.getByLabel("选择本页原图").setInputFiles(reference);
  await expect(page.getByRole("img", { name: "待核对的本页原图" })).toBeVisible();
  await expect(button("确认并保存本页")).toBeEnabled();
  await button("确认并保存本页").click();
  await expect(page.getByRole("alert")).toContainText("选中了风格参考图，请改选本页在 ChatGPT 下载的原图。");
  await expect(page.getByText("原图已保存", { exact: true })).toHaveCount(0);
  expect(blocked).toEqual([]);
  expect(errors).toEqual([]);
});

test("手动导入保留两份本地原图，可跨任务合订、调序并验证 PDF 书签", async ({ page, context, baseURL }, testInfo) => {
  const blocked: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const local = new URL(baseURL!).origin;
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (/^https?:$/.test(url.protocol) && (url.origin !== local || url.pathname.includes("/api/automation"))) {
      blocked.push(url.origin + url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto("./");
  const submit = async (topic: string, source: string) => {
    await button("思维导图").click();
    await page.getByLabel("笔记内容", { exact: true }).fill(topic);
    await button("从网页逐页导入").click();
    await expect(page.getByLabel("本页出图要求")).toHaveValue(new RegExp(topic));
    await page.getByLabel("选择本页原图").setInputFiles(fileURLToPath(new URL(source, import.meta.url)));
    await expect(button("确认并保存本页")).toBeEnabled();
    await expect(button("下载 PDF")).toHaveCount(0);
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath("manual.png") });
    await button("确认并保存本页").click();
    await expect(page.getByText("原图已保存", { exact: true })).toBeVisible();
  };
  await submit("示例甲", "../../../fixtures/public/ingestion/bilingual.png");
  await page.getByRole("main").getByRole("button", { name: "新笔记", exact: true }).click();
  await submit("示例乙", "../public/icon.png");
  await button("合并成册").click();
  const dialog = page.getByRole("dialog", { name: "合并成册" });
  await expect(dialog.getByRole("checkbox", { name: "示例甲" })).not.toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "示例乙" })).toBeChecked();
  await button("全选当前列表").click();
  await button("预览 示例甲").click();
  await expect(dialog.getByRole("img", { name: "生成的笔记图片" })).toBeVisible();
  await page.screenshot({ animations: "disabled", path: testInfo.outputPath("selection.png") });
  await button("下一步").click();
  await expect(page.getByLabel("连续页码")).toBeChecked();
  const first = page.getByLabel("第 1 页书签");
  await expect(first).toHaveValue("示例乙");
  await button("上移第 2 页").click();
  await expect(first).toHaveValue("示例甲");
  await first.fill("第一章 · 讲义");
  await page.getByLabel("PDF 名称").fill("合订本");
  for (const width of [360, 1280]) {
    await page.setViewportSize({width, height: 790});
    expect(await dialog.evaluate(d => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ animations: "disabled", path: testInfo.outputPath("order-" + width + ".png") });
  }
  const download = page.waitForEvent("download");
  await button("导出 PDF").click();
  const result = await download;
  expect(result.suggestedFilename()).toBe("合订本.pdf");
  const { PDFDocument, PDFDict, PDFHexString, PDFName } = await import("pdf-lib");
  await result.saveAs(testInfo.outputPath("bound.pdf"));
  const pdf = await PDFDocument.load(await readFile((await result.path())!));
  expect(pdf.getPageCount()).toBe(2);
  const outline = pdf.catalog.lookup(PDFName.of("Outlines"), PDFDict);
  expect(outline.lookup(PDFName.of("First"), PDFDict).lookup(PDFName.of("Title"), PDFHexString).decodeText()).toBe("第一章 · 讲义");
  expect(outline.lookup(PDFName.of("Last"), PDFDict).lookup(PDFName.of("Title"), PDFHexString).decodeText()).toBe("示例乙");
  expect(blocked).toEqual([]);
  expect(errors).toEqual([]);
});

test("新笔记暂放未完的手动导入，切换任务仍可回到本页且不自动提交", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", req => { if (req.url().includes("/api/automation") || req.url().includes("chatgpt.com")) calls.push(req.url()); });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const fresh = () => page.getByRole("complementary", { name: "任务侧栏" })
    .getByRole("button", { name: "新笔记", exact: true }).click();
  const create = async (title: string) => {
    await page.getByLabel("笔记内容", { exact: true }).fill(title);
    await button("课堂讲义").click();
    await button("从网页逐页导入").click();
    await expect(page.getByLabel("本页出图要求")).toHaveValue(new RegExp(title));
  };
  await page.goto("./");
  await create("正弦定理");
  await fresh();
  await expect(page.getByLabel("笔记内容", { exact: true })).toHaveValue("");
  await button("继续第 1 页").click();
  await expect(page.getByLabel("本页出图要求")).toHaveValue(/正弦定理/);
  await fresh();
  await create("根轴定理");
  await page.locator(".task-sidebar-item").filter({ hasText: "正弦定理" }).first().click();
  await expect(page.getByLabel("本页出图要求")).toHaveValue(/正弦定理/);
  await page.reload();
  await expect(page.getByLabel("本页出图要求")).toHaveValue(/正弦定理/);
  await page.locator(".task-sidebar-item").filter({ hasText: "根轴定理" }).first().click();
  await expect(page.getByLabel("本页出图要求")).toHaveValue(/根轴定理/);
  expect(calls).toEqual([]);
});
