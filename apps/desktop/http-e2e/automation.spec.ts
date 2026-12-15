import { expect, test } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { access as fileAccess, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

for (const entry of ["task", "home"] as const) test(`real HTTP coordinator persists a fixture image then acknowledges from ${entry}`, async ({ page, baseURL }) => {
  test.skip(!process.env.ENTWURF_HTTP_TEST_DATA_DIR, "Requires an explicitly configured isolated fixture data directory.");
  expect(new URL(baseURL!).port, "Never attach a fixture provider to the installed companion").not.toBe("48123");
  const clientId = randomUUID();
  const bootstrap = await fetch(`${baseURL}/api/bootstrap`, { headers: { "X-Entwurf-Client": clientId } });
  expect(bootstrap.ok).toBe(true);
  const { session_token } = await bootstrap.json();
  const pairing = await fetch(`${baseURL}/api/automation/pairing`, { headers: { "X-Entwurf-Session": session_token, "X-Entwurf-Client": clientId } });
  expect(pairing.ok).toBe(true);
  const access = await pairing.json();
  const bytes = await readFile(fileURLToPath(new URL("../../../fixtures/public/ingestion/bilingual.png", import.meta.url)));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const socket = new WebSocket(access.websocket_url);
  let starts = 0, acknowledgements = 0, holdArtifact = false;
  let receivedPrompt = "";
  let browserSession = "", browserClient = "";
  page.on("response", async response => {
    if (new URL(response.url()).pathname === "/api/bootstrap" && response.ok()) {
      browserSession = (await response.json()).session_token;
      browserClient = response.request().headers()["x-entwurf-client"];
    }
  });
  const command = async (name: string, args: unknown) => fetch(`${baseURL}/api/command`, {
    method: "POST", headers: {"Content-Type":"application/json", "X-Entwurf-Session":browserSession, "X-Entwurf-Client":browserClient},
    body: JSON.stringify({command:name, args}),
  });
  let heldRun: {run_id:string;task_id:string;base_version_id:string;prompt_sha256:string} | null = null;
  const uploads: string[] = [];
  page.on("response", async response => {if(new URL(response.url()).pathname === "/api/uploads" && response.request().method() === "POST" && response.ok()) uploads.push(...(await response.json()).map((file:{path:string})=>file.path));});
  const errors: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Fixture extension authentication timed out")), 10_000);
      socket.onopen = () => socket.send(JSON.stringify({ type: "authenticate", token: access.extension_token }));
      socket.onerror = () => { clearTimeout(timer); reject(new Error("Fixture extension connection failed")); };
      socket.onmessage = event => {
        const message = JSON.parse(String(event.data));
        if (message.type === "error") { errors.push(message.code); clearTimeout(timer); reject(new Error(`Fixture extension: ${message.code}`)); }
        if (message.type === "authenticated") { socket.send(JSON.stringify({ type: "probe", available: true, reason: "fixture_ready" })); clearTimeout(timer); resolve(); }
        if (message.type === "start") {
          starts++; const run = message.run;
          receivedPrompt = run.prompt;
          socket.send(JSON.stringify({ type: "status", run_id: run.run_id, phase: "generating", detail: "fixture_generating" }));
          if(holdArtifact) {heldRun=run;return;}
          socket.send(JSON.stringify({ type: "artifact", run_id: run.run_id, task_id: run.task_id, base_version_id: run.base_version_id, mime_type: "image/png", sha256, bytes_base64: bytes.toString("base64") }));
        }
        if (message.type === "artifact_accepted") acknowledgements++;
      };
    });
    await page.goto("/");
    if (entry === "home") {
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("打开资料库").click();
      const picking = page.waitForEvent("filechooser");
      await page.getByRole("dialog").getByRole("button", { name: "添加本地文件" }).click();
      await (await picking).setFiles({ name: "彩虹.md", mimeType: "text/markdown", buffer: Buffer.from("# 彩虹\n\n阳光在水滴中发生折射、反射和色散。") });
      await expect(page.locator(".note-attachments")).toContainText("彩虹.md");
      await page.getByRole("button", { name: /^笔记风格/ }).click();
      await page.getByRole("radio", { name: "手写笔记" }).click();
      await page.getByLabel("笔记内容", { exact: true }).fill("画出彩虹形成的过程");
      await button("生成图片").click();
      await expect(page.getByRole("img", { name: "生成的笔记图片" })).toBeVisible({ timeout: 20_000 });
      await expect.poll(() => acknowledgements).toBe(1);
      for (const part of ["画出彩虹形成的过程", "折射、反射和色散", "手写笔记"]) expect(receivedPrompt).toContain(part);
      const download = page.waitForEvent("download");
      await page.getByRole("link", { name: "保存原图" }).click();
      expect(await readFile((await (await download).path())!)).toEqual(bytes);
      await page.reload();
      await button("打开资料库").click();
      const picker = page.getByRole("dialog", { name: "从资料库选择" });
      await picker.getByLabel("搜索资料").fill("折射");
      await picker.getByRole("checkbox", { name: "彩虹.md" }).click();
      await picker.getByRole("button", { name: "添加资料", exact: true }).click();
      await expect(button("生成图片")).toBeEnabled();
      const saved = await (await command("workspace_snapshot", {})).json();
      expect(saved.project.generated_images).toMatchObject([{ sha256, byte_len: bytes.length }]);
      expect([starts, acknowledgements]).toEqual([1, 1]);
      expect(errors).toEqual([]);
      return;
    }
    await page.getByRole("button", { name: "文件", exact: true }).click();
    await page.getByRole("menuitem", { name: "新建项目", exact: true }).click();
    await page.getByLabel("项目名称").fill("真实 HTTP 自动入库"); await page.getByRole("button", { name: "新建项目", exact: true }).click();
    await page.getByRole("button", { name: "文件", exact: true }).click();
    await page.getByRole("menuitem", { name: "新建任务", exact: true }).click();
    await page.getByLabel("任务标题").fill("本地扩展夹具"); await page.getByRole("button", { name: "创建任务", exact: true }).click();
    const chooser = page.waitForEvent("filechooser"); await page.getByRole("button", { name: "选择本机文件并导入" }).click();
    await (await chooser).setFiles({ name: "fixture.md", mimeType: "text/markdown", buffer: Buffer.from("# Test\n\nA local fixture verifies image storage.\n") });
    await expect(page.getByText("fixture.md", { exact: true })).toBeVisible();
    const tasks = () => page.getByRole("navigation").getByRole("button", { name: /^任务/ }).click();
    await tasks(); await page.getByLabel("图片生成提示").fill("Local fixture only, no ChatGPT request.");
    await expect(page.getByRole("button", { name: "启动一次图片生成" })).toBeEnabled();
    await page.getByRole("button", { name: "启动一次图片生成" }).click();
    await expect(page.getByRole("img", { name: /ChatGPT 生成图片/ })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => acknowledgements).toBe(1);
    await page.reload(); await tasks();
    await expect(page.getByRole("img", { name: /ChatGPT 生成图片/ })).toBeVisible();
    expect(starts).toBe(1); expect(errors).toEqual([]);
    const download = page.waitForEvent("download"); await page.getByRole("button", { name: "下载原始图片" }).click();
    expect(await readFile((await (await download).path())!)).toEqual(bytes);
    holdArtifact=true;
    await page.getByLabel("图片生成提示").fill("Another local fixture for stale rejection.");
    await expect(page.getByRole("button",{name:"启动一次图片生成"})).toBeEnabled();
    await page.getByRole("button",{name:"启动一次图片生成"}).click();
    await expect.poll(()=>heldRun !== null).toBe(true);
    await page.getByRole("navigation").getByRole("button",{name:/^结果/}).click();
    await page.getByLabel("节点标题").fill("Changed while fixture generation waits");
    await page.getByRole("button",{name:"保存节点修改"}).click();
    await expect(page.getByText("保存节点完成",{exact:true})).toBeVisible();
    const alternate = await readFile(fileURLToPath(new URL("../src-tauri/icons/icon.png", import.meta.url)));
    socket.send(JSON.stringify({type:"artifact",...heldRun!,mime_type:"image/png",sha256:createHash("sha256").update(alternate).digest("hex"),bytes_base64:alternate.toString("base64")}));
    await tasks();
    await expect(page.getByRole("button",{name:"查看原始图片"})).toBeVisible();
    await expect(page.getByRole("button",{name:"继续导入图片"})).toHaveCount(0);
    const before = await (await command("workspace_snapshot", {taskId:heldRun!.task_id})).json();
    const review = async () => {
      await page.getByRole("button",{name:"查看原始图片"}).click();
      const preview = page.getByRole("img",{name:/原始生成图片/});
      await expect(preview).toBeVisible();
      await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
      const download = page.waitForEvent("download");
      await page.getByRole("link",{name:"下载原始图片"}).click();
      expect(await readFile((await (await download).path())!)).toEqual(alternate);
    };
    const uploadsBeforeReview = uploads.length;
    await review(); await page.reload(); await tasks(); await review();
    await page.getByRole("button",{name:"停止观察"}).click();
    await expect(page.getByText("观察已停止",{exact:true})).toBeVisible();
    await page.reload(); await tasks(); await review();
    expect(uploads.length).toBe(uploadsBeforeReview);
    expect(starts).toBe(2); expect(acknowledgements).toBe(1); expect(errors).toEqual([]);
    expect(await (await command("workspace_snapshot", {taskId:heldRun!.task_id})).json()).toEqual(before);
    // The UI offers no stale import. Exercise the backend rejection and owned
    // upload cleanup directly, in addition to the typed client's cleanup unit test.
    for (let attempt = 0; attempt < 2; attempt++) {
      const body = new FormData(); body.append("files", new Blob([alternate], {type:"image/png"}), "stale.png");
      const uploaded = await fetch(`${baseURL}/api/uploads`, {method:"POST", headers:{"X-Entwurf-Session":browserSession,"X-Entwurf-Client":browserClient},body});
      expect(uploaded.ok).toBe(true);
      const [{path}] = await uploaded.json(); uploads.push(path);
      const rejected = await command("import_generated_image", {taskId:heldRun!.task_id, baseVersionId:heldRun!.base_version_id, runId:heldRun!.run_id, promptSha256:heldRun!.prompt_sha256, path, expectedSha256:createHash("sha256").update(alternate).digest("hex"), mimeType:"image/png"});
      expect(rejected.ok).toBe(false); expect((await rejected.json()).error).toMatch(/stale|version/i);
      expect((await command("discard_uploads", {paths:[path]})).ok).toBe(true);
    }
    for (const path of uploads) {
      let exists=true;try{await fileAccess(process.env.ENTWURF_HTTP_TEST_DATA_DIR+path);}catch{exists=false;}
      expect(exists).toBe(false);
    }
    expect(await (await command("workspace_snapshot", {taskId:heldRun!.task_id})).json()).toEqual(before);
    expect(acknowledgements).toBe(1);
    heldRun=null;

  } finally {
    if (heldRun) {
      const result = await fetch(`${baseURL}/api/command`,{method:"POST",headers:{"Content-Type":"application/json","X-Entwurf-Session":session_token,"X-Entwurf-Client":clientId},body:JSON.stringify({command:"automation_access",args:{}})}).then(response=>response.json());
      await fetch(`${baseURL}/api/automation/runs/${heldRun.run_id}/cancel`,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${result.token}`},body:"{}"});
    }
    socket.close();
  }
});
