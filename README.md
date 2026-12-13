# Entwurf

Entwurf 是本地优先的知识图工具，提供 Windows 10/11 x64 桌面应用、本机 WebUI 和 GitHub Pages 网页版。三个入口使用同一界面和 Rust 知识核心：桌面与本机 WebUI 保存到本地文件和 SQLite，网页版保存到当前浏览器的 IndexedDB。界面使用简体中文，代码与数据字段使用英文。

当前提供 **v0.1 候选版本**：五页工作台支持 PDF/Markdown/LaTeX/图片导入、来源审阅、节点编辑、版本比较和矢量导出。自包含 Windows 适配器与 PDFium 随安装包交付。ChatGPT 图片生成作为独立任务结果保存；结构化知识规划继续使用 TaskEnvelope / ResultEnvelope 人工交接。当前自动化与三个入口的实际验收进度见 [共享网页与自动化验收](docs/development/automation-web-acceptance.md)。

来源、公式和布局校验通过后，可导出 SVG、300 DPI PNG、A3 矢量 PDF、文件哈希清单及可重导入的 Knowledge IR。完整范围见 [v0.1 开发计划](docs/plans/entwurf-v0.1.md)，实际测试证据与仍未验证的环境见 [验收状态](docs/development/progress.md)。公开合成样本的通过结果不代表真实教材章节验收。

## 使用桌面应用

安装 Windows x64 NSIS 包后启动 Entwurf，通过「文件」菜单新建或打开项目；新建时填写项目名，再选择本地目录。首页中央输入任务标题后按 Enter 创建任务，章节可选；左侧任务栏用于切换已有任务，「管理项目」可展开项目表单。

「设置」支持搜索和分类，可查找主题、OCR、ChatGPT 连接、存储与诊断。桌面标题栏右上角提供最小化、最大化 / 还原和关闭按钮；未保存的节点草稿会阻止关闭。

Windows 版启动后会显示 Entwurf 系统托盘图标。点击最小化后，窗口隐藏到托盘，本机服务继续运行；单击图标或右键选择「显示窗口」可恢复，右键「退出」可关闭应用。退出仍会检查未保存草稿。若任务栏右下角没有直接显示图标，可展开「显示隐藏的图标」。

「资料与风格」分别导入知识来源与风格参考图；参考图不会自动成为知识来源。PDF 文字层可直接解析，扫描页和图片 OCR 需要本机 Tesseract 的 `chi_sim` 与 `eng` 语言包。

在「结果」页核对待确认项、编辑节点并编译预览，校验通过后导出。再次生成会保留手工修改；纠错、版本和版式修复均有撤销入口。导出的 `knowledge.ir.json` 可在同一项目的新空任务中重导入；它依赖项目保留的原始资料，单独复制 JSON 不会携带源文件。

人工 GPT 流程只复制提示文本。如需参考已导入的风格图，请在 ChatGPT 对话中手动附加对应图片；提示中的本机路径不会上传图片。返回的图片引用会保留为未应用状态，本地编译仅采用兼容的分组与分页建议。

项目目录保存原始资料副本、SQLite、恢复镜像、不可变版本和导出文件，备份时请复制整个目录。应用本地运行且无遥测；「设置」中的脱敏诊断只在主动导出时写入所选本地文件。

## Android 手机控制

[Entwurf 手机端](apps/mobile/README.md) 通过一次性短码与独立的电脑服务配对，可以在指定目录内列出、创建和查看项目、任务及章节。项目由桌面共用的 Rust 核心保存。在桌面选择「文件 → 打开项目」，打开手机显示的项目子目录即可继续编辑。

使用 debug APK 时，先启动电脑端手机服务和 Windows 局域网入口。手机与电脑连接到同一可信子网后，填写电脑的内网 IPv4（如 `192.168.1.23`，默认端口 `48124`），再输入电脑显示的 6 位配对码。HTTP 未加密，请勿在公共网络使用。也可以使用 USB 转发或模拟器宿主地址。

## 网页与图片生成

安装版启动后，本机 WebUI 位于 `http://127.0.0.1:48123/`。GitHub Pages 地址为 [dieWehmut.github.io/Entwurf](https://diewehmut.github.io/Entwurf/)；浏览器数据库按网站和浏览器隔离，不会自动与桌面项目同步。网页构建、存储和部署说明见 [共享网页工作区](docs/development/web.md)。

导入知识资料后，在任务页打开「ChatGPT 连接设置」。默认使用浏览器扩展进行后台图片生成：在已登录 ChatGPT 的 Chrome 或 Edge（116 及以上）中安装配套扩展并连接本机服务。每个任务使用同一浏览器配置中的独立窗口和新对话，不抢焦点，保留原有会话与草稿。锁屏期间请保持 Windows 登录会话、浏览器、本机服务和网络运行；睡眠、注销或关闭浏览器后无法继续。真实锁屏会话和账号验收仍见 [共享网页与自动化验收](docs/development/automation-web-acceptance.md)。

Windows 客户端模式使用本机已登录的 ChatGPT，直接调用可用的 UI Automation 控件，不要求解锁或前台焦点。请保持客户端与本机服务运行；客户端锁屏生图及原图下载仍待实机验证。网页版通过本机配对窗口连接同一个服务，本机 WebUI 与桌面自动连接。配对和刷新不会发送提示。

填写「图片生成提示」，点击「启动一次图片生成」。匹配当前任务和知识版本的原图自动保存到该入口的项目中，并显示来源与 SHA-256；可在任务页、结果页查看并下载原始图片。连接中断后继续观察原运行，不自动重发。「停止观察」不会撤回已经提交给 ChatGPT 的请求。

若 Windows 任务在发送前暂停，连接恢复后可重新填入原提示，点击「继续未发送的任务」。该按钮只在本机适配器确认从未发送时启用，并继续原运行；刷新或重连不会代替你点击。已经发送或无法确认发送状态的任务继续观察原结果。

生成期间若修改了任务版本，可查看、下载本机服务保留的原图；停止观察后也能取回。若图片已经入库但确认中断，可点击「确认已保存图片」完成确认，原图和知识修改都会保留。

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
