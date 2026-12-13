# Entwurf 手机控制

## Android 1.0.3 配对

在电脑上启动 [Windows 手机服务](https://github.com/dieWehmut/Orchester/tree/main/werkzeug/mobile/lan)，打开 Entwurf 的「设置 → 手机配对」或[电脑本机的配对页](http://127.0.0.1:48124/pairing)。选择手机可访问的电脑地址，点击显示二维码。在手机上进入「设置 → 电脑配对 → 扫码配对」，核对地址后确认连接。也可输入地址并点击眼睛图标核对配对码。手机浏览器访问电脑局域网地址的根路径只能查看服务状态。请只在可信网络上使用。

在任务详情中可预览已生成的图片，轻点图片进入全屏。需要更新电脑端的 entwurf-mobile 服务。换码会重启该服务，先前的会话将断开。

在手机上配对、列出项目、新建项目、查看项目任务、新建带可选章节的任务、查看状态和版本数。已有知识版本的任务还显示来源、节点和关联数量。所有项目数据由电脑上的 `entwurf-core` 保存，手机不用访问电脑文件系统。

## 在电脑上运行

从仓库根目录执行。需要 Rust stable，Windows 使用 MSVC 工具链。首次构建需准备 Cargo 依赖，已有完整缓存时可加 `--offline`。

```sh
cargo run --locked -j 1 -p entwurf-web --bin entwurf-mobile -- --root artifacts/mobile-demo --port 48124
```

- `--root` 必填，指向**项目的父目录**。目录不存在时会创建。示例使用 Git 忽略的验收目录，正式使用请另选私有、可备份的目录。
- 服务固定绑定 `127.0.0.1`，默认端口为 `48124`。指定 `--port 0` 会自动选择空闲端口。终端输出 `Gateway` 和 `Pairing code`。按 Ctrl+C 结束。
- 一次启动只允许一次配对。6 位短码有效 5 分钟，连续 5 次失败即失效。会话有效 1 小时。断开、过期、凭据失效或换机后，重启服务获取新码。不要把短码或请求头写进日志、截图或工单。
- 如从 WSL 运行，先确认 Windows 可通过回环访问该端口。保持 `entwurf-mobile` 仅监听回环。上面的命令只启动手机服务，局域网连接还需要 Windows 入口。

## 构建和使用 Android 客户端

独立 Java 工程位于 `apps/mobile/android`，包名 `dev.entwurf.mobile`。使用 Gradle 8.14.3、Android Gradle Plugin 8.13.0、JDK 17 或 21，安装 Android SDK Platform 36。最低 API 24，目标 API 36。无需启动 WebUI、Tauri 或图片生成服务。

在 Windows 主控的 PowerShell 中从仓库根目录执行以下命令。Linux 下可使用同目录的 `./gradlew`。

```powershell
Set-Location apps/mobile/android
.\gradlew.bat --max-workers=1 :app:assembleLan :app:assembleDebug :app:assembleDebugAndroidTest
```

`lan` 与 `release` 的包名和最低 API 一致，关闭调试。构建输出 `app/build/outputs/apk/lan/app-lan-unsigned.apk`，签名后才可安装。调试时使用 `debug`。三个构建共用包名，覆盖安装需要相同的签名。

### 连接电脑

**HTTP 未加密，配对码、会话令牌和项目内容会以明文传输。** 只在可信网络上连接。使用 Tailscale 子网路由时，也要信任子网路由器到电脑的网络。切换到地址可能重用的其他网络前先断开。

`lan` 和 `debug` 打开配对页后自动查找电脑。电脑需运行支持 Entwurf 的发现服务（UDP 48777）和手机入口（默认 TCP 48124）。广播通常不能跨子网。使用已有 Tailscale 子网路由时，在「电脑地址」填电脑的局域网 IPv4，再点「发现电脑」。如果 Wi-Fi 定向查询没有收到该地址的回复，手机会再通过系统默认路由查询。若只有 TCP 入口可用，可直接填写地址和配对码。

核对列表中的设备名和 IP 后点选电脑。选择会清空旧码并填入地址，首次连接仍需输入电脑显示的 6 位配对码。搜索不会发送配对码或会话令牌。成功回应的手动查询地址可用于下次发现。

| 连接方式 | 电脑端准备 | 手机填写的电脑地址 |
| --- | --- | --- |
| 可信局域网或 Tailscale 子网路由（lan、debug） | 启动 Windows 局域网入口。在 `ipconfig` 中确认手机能经局域网或子网路由访问的电脑 IPv4 | 如 `192.168.1.23`、`172.16.0.5:48124` 或 `http://10.0.0.8:48124` |
| USB | 连接手机后执行 `adb reverse tcp:48124 tcp:48124` | `127.0.0.1` 或 `localhost` |
| Android 模拟器 | 确认宿主机回环端口可访问 | `10.0.2.2` 或 `http://10.0.2.2:48124` |

Windows 局域网入口需在 `0.0.0.0:48124` 监听，只接受本机同子网的连接，保留认证和限速，将请求转到 WSL 同端口回环服务并使用回环 Host。手机填写 Windows 的实际内网 IP。不要填写 `0.0.0.0` 或 WSL 虚拟网卡地址，也不要把调试或管理接口转发到局域网。

地址可以省略 `http://` 和默认端口 `48124`。使用其他端口时在 IP 后加 `:端口`。核对地址后输入电脑终端显示的 6 位一次性配对码。更换手机或重新配对前，请重启电脑端手机服务。USB 测试结束后执行 `adb reverse --remove tcp:48124`。

配对后，选择项目或填写项目名并创建。在项目中填写任务标题、可选章节，创建后查看任务 ID 和状态。点击「刷新」读取电脑上的变更。返回前台时自动读取当前页面。断线后，前台按 4、8、16、30 秒的间隔重试读取，之后每 30 秒重试。创建项目或任务不会自动重发，重新提交前请先核对结果。

手机用 Android Keystore 中的 AES-GCM 密钥加密保存最近一次配对的地址、令牌和起始时间。进程重启后仅在原 1 小时内向原地址恢复。密钥不可用时仅保留内存会话。切换电脑前点「断开」，本机会先清除会话，再请求电脑撤销令牌。凭据失效或过期后需要重新配对。

手机上显示的「电脑目录」是工作根目录下的项目子目录。桌面端选择「文件 → 打开项目」，打开这个子目录，核对同名项目和任务。桌面已打开的项目需要重新打开才能载入外部更改。请避免两个入口同时编辑同一项目。若网络中断，先刷新确认写入结果，再决定是否重新提交。

### 检查更新

点任意页面顶部的「检查更新」，从 `dieWehmut/Entwurf` 的 GitHub Releases 查询正式版。标签格式为 `android-v1.0.1`，版本号对应 `10001`。每个版本需要 `Entwurf-Android.apk` 和 `Entwurf-Android.apk.sha256` 两个文件。校验文件可在签名和命名完成后用 `sha256sum Entwurf-Android.apk > Entwurf-Android.apk.sha256` 生成。

发现更高版本后可选择下载。客户端核对 SHA-256、包名、版本及当前签名，随后交给系统确认安装。首次安装可能需要在系统设置中允许此来源。使用调试签名的 APK 无法直接覆盖为其他签名的发行包。

## 无设备自测

以下命令从仓库根目录运行。第一组在随机回环端口测试鉴权、短码失效、路径限制、并发写入、原生持久化和桌面核心重开。构建服务后，第二组用手机端的同一份 Java HTTP 客户端启动真实子进程并往返读写。

```sh
cargo test --locked -j 1 -p entwurf-web --bin entwurf-mobile -- --test-threads=1
cargo build --locked -j 1 -p entwurf-web --bin entwurf-mobile

ENTWURF_MOBILE_BIN="$PWD/target/debug/entwurf-mobile" \
  apps/mobile/android/gradlew -p apps/mobile/android --max-workers=1 \
  :app:assembleLan :app:assembleDebug :app:assembleDebugAndroidTest \
  :app:lintLan :app:lintDebug :app:lintRelease \
  :app:testLanUnitTest --rerun :app:testDebugUnitTest --rerun :app:testReleaseUnitTest --rerun
```

`ENTWURF_MOBILE_BIN` 填当前系统上构建的二进制绝对路径。Windows 文件名为 `entwurf-mobile.exe`。省略该环境变量时会跳过 JVM 真实回环用例，仍会测试三个构建的地址范围、短码、重定向拦截、发现回复、更新元数据、会话加密及断线恢复。JVM 回环用例把项目留在 `app/build/loopback-*` 供检查。自测不需要模拟器、账号或付费服务。

## Windows 主控联调

以下命令仅供主控在已启动的 API 37 模拟器上使用。工作目录为 `apps/mobile/android`。将示例序列号替换为该模拟器的实际值。先安装，再在另一终端启动电脑服务，以免短码过期。

```powershell
$Serial = 'emulator-5554'
adb -s $Serial install -r .\app\build\outputs\apk\debug\app-debug.apk
adb -s $Serial install -r .\app\build\outputs\apk\androidTest\debug\app-debug-androidTest.apk
```

准备专用工作根目录。联调用例会消耗短码，并在该目录内保留一个名称以「手机验收」开头的真实项目。手动配对和自动联调各需要一次单独的服务启动。验证局域网时先启动 Windows 入口，把示例 IP 换成电脑实际内网 IPv4。此路径不需要 `adb reverse`。

```powershell
$Gateway = 'http://10.0.0.8:48124'
$Code = Read-Host '输入本次 6 位短码'
adb -s $Serial shell am instrument -w -e gateway $Gateway -e code $Code -e class dev.entwurf.mobile.LiveControlTest dev.entwurf.mobile.test/androidx.test.runner.AndroidJUnitRunner
```

预期输出 `OK (1 test)`。用例先检查 Android 对目标 IP 和普通域名的明文策略，再操作真实 Activity，创建项目和「第二章」的任务「抛物线与焦点」，重建 Activity，从项目列表重新进入并核对同一任务 ID、章节及草稿状态，最后断开会话。电脑目录应含 `entwurf-<UUID>/project.sqlite3` 和 `project.json`。用桌面端打开这个子目录继续验收。

## 访问边界与接口

电脑端入口为 [src/mobile/main.rs](../../crates/entwurf-web/src/mobile/main.rs)。短码仅用于 `POST /v1/pair`，请求体为 `{"code":"六位数字"}`。其余请求使用 `Authorization: Bearer <token>`。服务仅保存令牌摘要。没有请求日志。服务拒绝带 Origin、未允许的 Host 或查询参数的请求。手机控制接口禁用代理、缓存和重定向。更新下载仅接受受信任的 GitHub HTTPS 地址。

release 仅允许 `127.0.0.1`（`localhost` 会转换为此地址）和 `10.0.2.2`。lan 与 debug 另允许 `10.0.0.0/8`、`172.16.0.0/12` 和 `192.168.0.0/16`。请使用四段十进制 IPv4，各段不能有前导零。公网地址、其他域名、用户名密码、非根路径、查询串和片段均会被拒绝。

[Android 网络安全配置](https://developer.android.com/privacy-and-security/security-config#domain) 按域名或后缀匹配。三个构建都默认禁止明文。lan 和 debug 仅为数字末段 `0` 到 `255` 生成后缀例外，后缀本身无法区分公网和内网。所有手机控制 HTTP 请求都通过 [Gateway](android/app/src/main/java/dev/entwurf/mobile/Gateway.java) 校验完整地址，再构造固定的 API 路径。

| 请求 | 作用 |
| --- | --- |
| `GET /v1/projects` | 刷新父目录下的原生项目，返回 `projects` 列表 |
| `POST /v1/projects` | 提交 `{"name":"几何"}`，返回项目和服务分配的 `key`、`folder` |
| `GET /v1/projects/{key}` | 从原生工作区加载项目和 `tasks` |
| `POST /v1/projects/{key}/tasks` | 提交 `{"title":"三角形","chapter":"第一章"}`，返回新任务，章节可省略 |
| `GET /v1/projects/{key}/tasks/{id}` | 查看任务及当前知识版本的统计 |
| `DELETE /v1/session` | 撤销本次会话 |

列表只发现直接子目录中有有效 `project.json` 的项目。列表读取经核心校验的恢复镜像，打开与写入使用 `Workspace::open`、`Workspace::create` 和 `Workspace::create_task`。打开已有项目时核心可能修复镜像。仅剩 SQLite 的项目可先用桌面打开以恢复镜像。

项目名、任务标题、章节最长 120 个字符。服务端为新项目保留独立的 UUID 目录，只接受已发现或刚创建的项目标识。访问前检查目录和文件，拒绝符号链接、Windows 重解析点、硬链接文件和特殊文件。请选择当前用户独占的可信目录。检查与核心打开文件之间存在时间窗口，无法防御另一个本机进程同时替换文件或挂载点。

接口不提供任意文件读取、删除、来源导入、导出或自动化操作。单次请求体上限 4 KiB，手机端响应上限 2 MiB。列表没有分页，适合小型项目目录。

## 模拟器联调记录

2026-12-13 在 Windows Android SDK 的 API 37 模拟器安装 debug APK 与测试 APK，通过 `adb reverse tcp:48124 tcp:48124` 连接 WSL 的 `entwurf-mobile`。使用新的空根目录，`LiveControlTest` 通过 1 项。Activity 重建后仍能打开同一任务。电脑端另以只读方式从项目的 SQLite 数据库核对了「抛物线与焦点」和「第二章」。本次未覆盖实体手机或桌面窗口并发编辑。测试后执行 `adb reverse --remove tcp:48124` 并停止临时服务。
