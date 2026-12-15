# Entwurf · ChatGPT Images

## 安装与连接

1. 将扩展压缩包解压。打开 Chrome 或 Edge 116 及以上版本的扩展管理页，启用开发者模式，选择“加载已解压的扩展程序”，选中包含 `manifest.json` 的 `entwurf-chatgpt-browser` 文件夹。
2. 在同一浏览器配置中登录 ChatGPT，打开 [图像](https://chatgpt.com/images)。安装或更新扩展后，刷新一次此页面，保留至少一个 ChatGPT 标签页。
3. 在 Entwurf 打开本机服务，复制扩展配对信息。点击浏览器工具栏上的 Entwurf 扩展图标，粘贴配对信息，点击“连接本机服务”。配对信息只用于本机，请勿分享。
4. 在 Entwurf 明确发起生成。扩展为每张图单独打开不抢焦点的窗口，在图像输入框提交一次。需要多张讲义配图时，由 Entwurf 逐张安排任务。已有对话和草稿保持原样。
5. 等待 Entwurf 确认原图已写入资料库。期间请保持浏览器、本机服务和网络可用，勿编辑、跳转或关闭任务页面。浏览器可能在下载目录保留原图。

扩展只在 `https://chatgpt.com/images` 发起任务。登录过期时，请在浏览器重新登录。出现 `image_intent_unverified` 时，请检查图像页是否显示“描述新图片”等提示。页面变化导致无法确认图像模式时，扩展会停下。出现 `submission_uncertain` 时，请先查看任务页，避免重复提交。取消任务只能停止本机后续处理，网页可能仍在生成。

## 用一张图片示范风格

0.1.2 支持从 Entwurf 0.1.4 的附件菜单选择「添加风格参考图」。请先预览内容，确认后才会逐页附上图片原件。参考图限一张 PNG、JPEG 或 WebP，最大 4 MiB。该图会改用临时名称，文件中的元数据会保留。若扩展没有识别到上传控件、图片预览或对应的文件，停止本页并检查网页，可以改用手动导入。

更新扩展时，请先处理现有任务。将新版压缩包解压到独立目录，在扩展管理页重新加载对应版本。确认显示 0.1.2 后刷新 ChatGPT 图像页，在受信任的浏览器配置中重新检查配对。旧版本仍可生成纯文字要求的图片。

## Browser and submission boundaries

This extension uses the signed-in Chrome or Edge profile. It has no native app,
Codex or general chat fallback. It does not automate login. No prompt is sent
during installation, pairing, discovery, reconnection or recovery.

- Existing ChatGPT tabs receive only a control availability probe. A
  `composer_detected` response is a discovery hint. A frozen page can report
  `existing_session_requires_verification`. Neither confirms a signed-in account.
- An explicit start creates a separate unfocused window with one fresh active
  tab. The extension binds the identifiers returned at creation and checks them
  against the browser before preparation and submission. The page must be
  `https://chatgpt.com/images` with no query, fragment, draft or chat history.
- A unique visible editor must have an English or Chinese image creation hint or
  a selected image control in the composer. Navigation links and passive menu
  items do not qualify. The adapter checks the mode, editor, exact text and login
  controls again immediately before clicking Send. It waits for controls without
  repeating the write or click.
- A new `/c/<id>` page is allowed only after submission. The exact new user turn
  must precede a unique assistant response. The adapter requires generation to
  end and one loaded image with a scoped download control to remain stable for
  1.5 seconds. Ambiguous outputs stop the run.
- The browser download must match the response's exact download link when
  available. Otherwise its referrer must match the bound conversation. A shared
  Images gallery referrer also requires the matching tab ID. The adapter reads
  only a browser-observed ChatGPT or oaiusercontent.com image URL or a same-origin
  browser blob. It never reads local paths or uses screenshots. Original PNG,
  JPEG and WebP bytes are decoded and checked against a 32 MiB and 64 million
  pixel limit.
- The extension never reads cookies, extracts account credentials or calls
  private conversation APIs. The adapter checks the newly submitted turn without
  exporting conversation text. The protocol contains no arbitrary navigation,
  shell or script execution commands.

## Local protocol

The authenticated Entwurf companion on port 48123 supplies `extension_token`
and `websocket_url` via `GET /api/automation/pairing`. The extension accepts only
`ws://127.0.0.1:<port>/api/automation/extension` or the same path on localhost,
without user information, query parameters or fragments. It stores the token in
the local extension settings and sends it in the first WebSocket frame.
The server must acknowledge authentication and authorize each task.

The client authenticates with `{"type":"authenticate","token":"...","style_reference_v1":true}`.
The optional flag advertises attachment support. After pairing, status returns
`style_reference: true` only for a capable browser. A reference start requires
`expected_provider: "browser"` on the local HTTP request and an explicit
`style_reference` containing `sha256`, `mime_type` and padded `base64`. The
extension receives these fields in `run.style_reference` and the digest in
`run.reference_sha256`. Only the digest belongs in saved run metadata.
The browser verifies the bytes and the sole visible attachment before sending.
A changed or unconfirmed attachment blocks submission, including after reload.

The server responds with `{"type":"authenticated"}` and can then send these messages.

```jsonl
{"type":"start","run":{"run_id":"run-1","task_id":"task-1","base_version_id":"version-1","prompt":"Generate an image...","prompt_sha256":"sha256-of-exact-UTF8-prompt"}}
{"type":"status","run_id":"run-1"}
{"type":"cancel","run_id":"run-1"}
{"type":"artifact_accepted","run_id":"run-1"}
{"type":"probe"}
```

The extension reports status and sends an attributed artifact.

```jsonl
{"type":"keepalive"}
{"type":"probe","available":true,"adapter":"chatgpt-browser","origin":"https://chatgpt.com","reason":"composer_detected"}
{"type":"status","run_id":"run-1","phase":"generating"}
{"type":"artifact","run_id":"run-1","task_id":"task-1","base_version_id":"version-1","mime_type":"image/png","bytes_base64":"...","sha256":"...","attribution":{"provider":"chatgpt-web-images","entry_url":"https://chatgpt.com/images","run_id":"run-1","task_id":"task-1","base_version_id":"version-1","prompt_sha256":"...","image_sha256":"...","mime_type":"image/png","width":1024,"height":1024,"captured_at":"2026-01-01T12:00:00.000Z"}}
```

One run can be active at a time. Each run binds its ID to a task, base version
and prompt digest. The extension persists the intent and deadline before the
only Send click. Local phases `submit_intent`, `submitted` and
`submission_uncertain` map to wire phases `submitting`, `generating` and
`paused`. Other phases include `preparing`, `downloading`, `awaiting_import`,
`completed`, `failed` and `cancelled`. Local cancellation reports
`external_generation_stopped:false`.

The extension keeps attribution in the local run record even after successful
import. The record omits prompt text, conversation addresses and temporary image
links. Pending image bytes remain in IndexedDB until import acknowledgement or
cancellation. Reconnection can replay a verified pending artifact. The server
must deduplicate by run ID and SHA-256 and acknowledge only after the destination
database commits. Unverified legacy artifacts pause for review. Cleanup closes
only the bound task tab if the page and draft remain safe to close.

## Background work and verification

An authenticated worker sends keepalives every 20 seconds and uses a one-minute
reconnect alarm. The task page holds a scoped Web Lock while working with a
15-minute lease. Generation observation stops after ten minutes. Probes allow
two seconds, byte capture allows 60 seconds and other page operations allow
15 seconds. Observation can retry after timeout. Send and Download never retry
automatically. Browser suspension, sleep, logout or expired sessions may interrupt
a run.

Run `npm ci --ignore-scripts` and `npm test` for offline DOM, transport,
authentication, download, durable attribution and import acknowledgement fixtures.
These checks use simulated browser controls and image bytes. Signed-in account,
locked desktop and installed database acceptance each require separate evidence.

This is an independent implementation. The architectural reference was
`fwerkor/local-shell-mcp` revision
`3e651c27967b09e5ef6270474f9e48ee7e10110e`. No source was copied.
