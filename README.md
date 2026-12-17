# Entwurf

Entwurf 用来把课程资料整理成图解笔记、思维导图和讲义。Windows 10/11 x64 桌面应用、本机 WebUI 和 GitHub Pages 网页版共用简体中文界面与 Rust 核心。桌面和本机 WebUI 使用文件与 SQLite，网页版使用当前浏览器的 IndexedDB。

**0.1.5** 支持在 ChatGPT 网页生成图片、附上风格参考图、先试一页、逐页收图和跨任务合订。知识工作台另有 PDF、Markdown、LaTeX 和图片导入、来源审阅、节点编辑与版本比较。图片原件与知识结构分开保存。

来源、公式和布局校验通过后，可导出 SVG、300 DPI PNG、A3 矢量 PDF、文件哈希清单及可重导入的 Knowledge IR。完整范围见 [v0.1 开发计划](docs/plans/entwurf-v0.1.md)，实际测试证据与仍未验证的环境见 [验收状态](docs/development/progress.md)。公开合成样本的通过结果不代表真实教材章节验收。

## 使用桌面应用

在首页输入主题，或者用附件按钮添加本地资料。点「资料库」可以按任务、文件名或正文搜索并选取多份资料。资料按原任务分组，点「选本组」保留原有顺序。搜索时只会选中该组内符合条件的条目。再选择笔记形式、风格和生成页数。Ctrl + Enter 与生成按钮作用相同。

| 笔记形式 | 产物 | 使用建议 |
| --- | --- | --- |
| 图解笔记 | 单张原图 | 适合解释一个过程或比较几个概念 |
| 思维导图 | 单张横向图 | 适合从主题向右展开知识分支 |
| 课堂讲义 | 每册 2 至 16 张 | 题目配题图或讲解图，含推导、变式与答案 |
| 复习资料 | 每册 2 至 16 张 | 梳理关键关系、易错点和自测题 |

若希望每份 PDF 或每份底稿独占一页，把本册页数设为所选资料数。例如选 14 份课件并设 14 页。页数少于资料数时，相邻资料会合并。超长资料可分册或选取相应章节。版式、公式与题图由网页模型生成，打印前请逐页对照原件。

桌面版会按 PDF 的可见边界提取文字。遇到 OCR 没有返回文字的页，生成前会列出文件名和页码。请对照原页，确认有没有需要补充的公式或图示。继续时只会使用本次可读的内容。文件导入时的提示不会作为讲义正文发送。

「文件」菜单可新建和打开项目。左侧「新笔记」可以暂放正在收图的讲义，点「继续第几页」或切回相应任务即可恢复。未完成的出图要求按项目、任务和版本保存在当前窗口的会话存储中。刷新页面可以继续，关闭窗口或清理浏览器数据可能丢失待办进度。已入库的原图保留在项目中。

「设置」支持搜索和分类，可查找主题、OCR、ChatGPT 连接、存储与诊断。桌面标题栏右上角提供最小化、最大化 / 还原和关闭按钮；未保存的节点草稿会阻止关闭。

Windows 版启动后会显示 Entwurf 系统托盘图标。点击最小化后，窗口隐藏到托盘，本机服务继续运行；单击图标或右键选择「显示窗口」可恢复，右键「退出」可关闭应用。退出仍会检查未保存草稿。若任务栏右下角没有直接显示图标，可展开「显示隐藏的图标」。

「资料与风格」分别导入知识来源与风格参考图；参考图不会自动成为知识来源。PDF 文字层可直接解析，扫描页和图片 OCR 需要本机 Tesseract 的 `chi_sim` 与 `eng` 语言包。

在「结果」页核对待确认项、编辑节点并编译预览，校验通过后导出。再次生成会保留手工修改；纠错、版本和版式修复均有撤销入口。导出的 `knowledge.ir.json` 可在同一项目的新空任务中重导入；它依赖项目保留的原始资料，单独复制 JSON 不会携带源文件。

使用结构化知识规划时，按 TaskEnvelope 和 ResultEnvelope 手工交接。若需让 ChatGPT 看到风格参考图，请在网页上另行附加。文档中的本机路径不会上传图片。

移动项目时请复制整个目录，包括原文、已保存图片、SQLite、版本记录与导出文件。重新打开后，应用从当前目录的 `sources` 和 `generated` 读取并校验保留的文件。诊断信息仅在主动导出时写入所选本地文件。

## Android 手机控制

[Entwurf 手机端](apps/mobile/README.md) 通过一次性短码与独立的电脑服务配对，可以在指定目录内列出、创建和查看项目、任务及章节。项目由桌面共用的 Rust 核心保存。在桌面选择「文件 → 打开项目」，打开手机显示的项目子目录即可继续编辑。

使用 debug APK 时，先启动电脑端手机服务和 Windows 局域网入口。手机与电脑连接到同一可信子网后，填写电脑的内网 IPv4（如 `192.168.1.23`，默认端口 `48124`），再输入电脑显示的 6 位配对码。HTTP 未加密，请勿在公共网络使用。也可以使用 USB 转发或模拟器宿主地址。

## 网页与图片生成

Windows 安装版启动后可访问[本机 WebUI](http://127.0.0.1:48123/)。[GitHub Pages 网页版](https://diewehmut.github.io/Entwurf/) 与本机使用不同的存储位置，不会自动同步。构建和部署说明见[共享网页工作区](docs/development/web.md)。

### 添加风格参考图

在附件菜单点「添加风格参考图」，选择一张 PNG、JPEG 或 WebP。图片大小不超过 4 MiB，解码后不超过 2500 万像素。参考图示范配色、笔触和排版，正文来自主题和选中的资料。用「添加本地文件」导入图片则是读取内容。

- 自动流程需要 0.1.3 版浏览器扩展。点「核对出图内容」，展开待发送的要求，检查每页选材。可以先「只生成第 1 页」，确认样式后再继续。每次生成都会把参考图原件及本页要求发到 ChatGPT，原图可能含有元数据。请先核对图片内容。
- 用「从网页逐页导入」时，请在 ChatGPT 图像网页自行附上参考图。下载后只导入实际生成的原图。
- 刷新后继续自动生成，要重新选择同一份参考原件。连接服务只保存它的校验值。若扩展无法核实附件，请检查任务窗口。扩展不会自动以纯文字重试。

### 在 ChatGPT 网页上出图

所有快速笔记任务都从 [ChatGPT 图像](https://chatgpt.com/images) 开始。请在浏览器中登录有图像生成功能的账号。网页连接和出图会受账号可用性与额度影响。手机远程控制和浏览器扩展使用各自的配对入口。

- **连接扩展后逐页生成。** 按[浏览器扩展说明](sidecars/chatgpt-browser/README.md)安装、登录并在[连接页](http://127.0.0.1:48123/pair.html)配对。确认待发送的主题、风格、选中的文件名与提取的文字后点生成。扩展只使用 ChatGPT 网页图像入口。项目会逐页接收、校验并保存原图，再开始下一页。请让浏览器、本机服务和网络保持可用。
- **使用平时的浏览器手动收图。** 填写主题或选资料后点「从网页逐页导入」，检查本页出图要求，点「复制要求」和「打开 ChatGPT 图像」。在网页里粘贴并提交一次，下载原图。回到 Entwurf 选择 PNG、JPEG 或 WebP，核对预览后点「确认并保存本页」。该流程不会自动提交或启动扩展任务。每张原图上限 32 MiB、2400 万像素。来源由使用者确认，文件摘要仅用于校验原件是否变动。

若连接中断，请先点「继续查看进度」检查原任务。网页可能已经收到请求，请勿重复提交。需要处理其他内容时，点「暂存并新建」。在空白笔记中点「返回待确认的任务」，或从左侧选回原任务，再点「继续查看进度」。恢复时只查询原来的请求，当前页保存后需要再次确认才会继续生成其余页面。

### 导出与合订

在预览中逐页检查原图，可以下载已保存的部分或导出整册。若要合并不同任务的图片，从预览、任务结果或首页附件菜单打开「合并成册」。勾选所需图片，进入「排序与书签」调整顺序、书签和文件名，可启用连续页码。旧版本默认隐藏，只有主动显示后才能选入。导出仅使用当前项目的已保存图片，无需再次生图。

每个 PDF 最多 128 页，原图总量上限 160 MiB。导出时逐张校验 SHA-256，按原图比例居中放入横向或纵向 A4 页面，保留至少 8 毫米打印边距。可选页码位于图片下方。WebP 按原尺寸转成 PNG 以嵌入 PDF，项目中的原图保持原样。

## 开发

Windows 原生开发需要 Rust MSVC、Visual Studio C++ Build Tools 与 Windows SDK、Node.js 22.12+、pnpm、.NET 10 SDK、WebView2 Runtime。Tesseract 与 `chi_sim`/`eng` 数据为可选 OCR 能力。

在原生 Windows PowerShell 5.1 或 PowerShell 7 中，从本地 Windows 工作树运行：

```powershell
.\scripts\windows\check-prerequisites.ps1
.\scripts\windows\test.ps1
.\scripts\windows\build.ps1
# 生成未签名 NSIS 安装包：
.\scripts\windows\build.ps1 -Bundle
```

脚本只检测和使用工具，不自动安装。完整构建说明、路径与输出位置见 [Windows 开发指南](docs/development/windows.md)。依赖下载与首次工具安装需要联网；本地导入、编辑和导出不需要 API Key。

仅预览前端，可在 Windows、Linux 或 WSL 运行：

```sh
cd apps/desktop
pnpm install --frozen-lockfile
pnpm dev
pnpm test
pnpm build
```

Rust 核心测试可独立运行 `cargo test --locked -p entwurf-core -p entwurf-cli`。仓库中的 Rust CLI 是开发验收工具，首版产品不承诺公共 CLI 接口。原生 Windows 安装包、WebView2 与 ChatGPT 前台会话的验收不能由 WSL 前端预览替代。

## 目录

| 路径 | 职责 |
| --- | --- |
| `apps/desktop` | React/Vite 前端与 Tauri 壳 |
| `apps/mobile/android` | 独立 Java 手机端与联调测试 |
| `crates/entwurf-web/src/mobile` | 电脑回环服务 `entwurf-mobile` |
| `crates` | Rust 解析、IR、存储、编译和验证；内部开发工具 |
| `packages/contracts` | JSON Schema 与共享契约 |
| `sidecars/gpt-bridge` | 随包交付的 Windows UI Automation 适配器与独立结构化规划检测 |
| `sidecars/chatgpt-browser` | 复用浏览器登录会话的图片自动化扩展 |
| `scripts/windows` | 原生 Windows 检测、构建与测试 |
| `fixtures` | 可公开合成样本；私有教材放 `fixtures/private/` |
| `docs` | 计划、架构与验收说明 |

## 许可证与字体

Entwurf 自有代码以 [Apache-2.0](LICENSE) 发布。第三方字体保留各自许可证，Apache-2.0 不覆盖它们：

- `assets/fonts/LXGWWenKai-Regular.ttf` 与 `apps/desktop/public/fonts/LXGWWenKai-Regular.ttf`：LXGW WenKai，© 2021–2026 LXGW、© 2020 The Klee Project Authors，SIL OFL 1.1。完整版权、保留名称与许可见 [OFL.txt](assets/fonts/OFL.txt)，前端分发目录附同一副本。
- `apps/desktop/public/fonts/DejaVuSansMono.ttf`：DejaVu Sans Mono，Bitstream Vera 基础字体 © 2003 Bitstream, Inc.，DejaVu 修改为公有领域；上游许可证亦保留 Arev 字形 © 2006 Tavmjong Bah 的许可。见 [DejaVu-LICENSE.txt](assets/fonts/DejaVu-LICENSE.txt)，前端分发目录附同一副本。

许可证文本分别来自 [Apache Software Foundation](https://www.apache.org/licenses/LICENSE-2.0.txt)、[LXGW WenKai](https://github.com/lxgw/LxgwWenKai) 和 [DejaVu Fonts](https://dejavu-fonts.github.io/License.html)。构建会生成并随包分发 [第三方许可证清单](apps/desktop/src-tauri/resources/licenses/THIRD-PARTY-NOTICES.txt) 与 [依赖目录](apps/desktop/src-tauri/resources/licenses/dependency-inventory.json)。
