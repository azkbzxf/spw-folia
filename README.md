<p align="center">
  <img src="docs/images/spw-folia-logo.svg" width="160" height="160" alt="spw-folia 图标">
</p>

<h1 align="center">spw-folia</h1>

<p align="center">
  把 <a href="https://github.com/chthollyphile/folia-major">Folia</a> 的歌词可视化带进 <a href="https://github.com/Moriafly/SPW">Salt Player for Windows（SPW）</a>。
</p>

<p align="center"><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=3825012802"><img src="docs/badges/workshop.svg" alt="创意工坊"></a> <a href="https://github.com/azkbzxf/spw-folia/releases/tag/v1.0.0"><img src="docs/badges/release.svg" alt="v1.0.0"></a> <img src="docs/badges/spw-121.svg" alt="SPW 1.21.0"> <img src="docs/badges/windows-x64.svg" alt="Windows 10/11 x64"> <a href="https://github.com/chthollyphile/folia-major"><img src="docs/badges/folia.svg" alt="Folia 0.8.6"></a> <a href="#界面预览"><img src="docs/badges/styles.svg" alt="20 种歌词样式"></a> <a href="docs/mods.md"><img src="docs/badges/mods.svg" alt="模组（Beta）"></a> <a href="#文档与帮助"><img src="docs/badges/guide.svg" alt="文档指南"></a> <a href="https://github.com/azkbzxf/spw-folia/issues"><img src="docs/badges/issues.svg" alt="问题反馈"></a> <a href="LICENSE"><img src="docs/badges/agpl.svg" alt="AGPL-3.0"></a></p>

<p align="center"><sub><strong>中文</strong> | <a href="README.en.md">English</a></sub></p>

打开插件后，播放歌曲即可进入 Folia 无边框全屏可视化：20 种歌词样式跟着 SPW 正在播放的音乐逐字渲染，支持设置页实时预览、透明桌面叠加、全局快捷键，还能从模组市场安装社区歌词动画并自动更新。

## 主要功能

### 20 种歌词样式，实时渲染

- 完整内嵌 Folia 生产级可视化引擎（v0.8.6），提供 20 种原版样式（货架顺序与上游 `order` 升序一致）：调谐 tune、商籁 sonnet、凝彩 tempera、绘光 lumiere、花火 hanabi、町景 machi、雾笺 nebbia、米偌 miro、隐喻 metaphor、流光 classic、心象 cadenza、云阶 partita、浮名 fume、倾诉 tilt、回环 claddagh、莫奈 monet、时计 pendolo、群唱 cappella、镜台 diorama、静止 still。
- 转场、辉光、逐字时间轴、动态背景都由 Folia 自己的渲染代码完成；主题、背景与强调色从当前歌曲封面派生，切歌即变。
- 可以勾选若干样式组成随机池，每首歌换一种且不连续重复；播放面板上的骰子按钮还能当场重抽。
- 「全局渲染」组可以统一调整歌词画布分辨率（`0.5×` ~ `2×`）与抗锯齿，单个样式也能在自己的「渲染」组里单独覆盖。

### 逐字同步与播放控制

- 逐字歌词、翻译字幕、播放 / 暂停 / 跳转 / 倍速都与 SPW 同步，画面随音乐起伏。长前奏或句子间超过 3 秒的间奏会显示与上游一致的**预备倒计时点**（六个逐字计时的点）。
- 底部播放条可以直接操作：播放 / 暂停、上一首 / 下一首、拖动进度、随机 / 循环，还能打开播放队列点选切歌。
- 也可以**直接点画面**：中间暂停、左右两侧切歌。这一层不挡画面本身的操作 —— 「町景」照常按住拖动转视角、滚轮缩放、右键平移，拖就是拖、点就是点。
- 全屏界面按钮在鼠标或键盘超过 **5 秒**没有操作时自动隐藏（右上角设置齿轮、左上角关闭按钮、右下角播放页设置按钮及模组市场入口），移动鼠标或按任意键立即恢复。

### 所见即所得的设置

- 「歌词样式」窗口左边就是播放页本身的样子（真实歌曲、真实歌词、真实背景），拖动任何滑块立刻看到结果。
- 导入字体包（`.ttf` / `.otf` / `.woff` / `.woff2`，单个 ≤ 50 MB）或从系统字体里挑；字重、字号、整体透明度、字幕样式与背景、即将歌词模糊都可调。
- **文字颜色**可单独选「浅色 / 深色 / 跟随系统」，透明窗口下另有一份独立选择（默认都跟随系统，也就是原来的样子）。
- 记住上一次选的歌词样式（包括模组样式）；样式缩略图首次绘制后缓存在本机，弱机器可以在「配置 → 播放页 → 歌词样式预览动画」关掉预览动画。
- 设置保存在 SPW 的插件数据目录里。

### 桌面叠加与快捷入口

- 在播放页右下角按钮面板打开「播放页透明背景」，窗口就变成真正的透明窗口，只留歌词与特效浮在桌面或其它窗口之上，适合直播 / OBS 叠加；下一行的「鼠标穿透」让你一边放歌词一边照常操作电脑。
- 「模组管理 → 配置 → 播放页 → 保持屏幕唤醒」（默认开）会在播放页开着时阻止屏保与显示器休眠，歌词不会被屏保盖掉；关掉即恢复系统设置。
- SPW 的「快捷键管理」提供可重绑动作：打开 / 关闭 Folia（默认 **Ctrl+Alt+F**）、`播放页透明背景：开 / 关`（默认 **Ctrl+Alt+G**）、`播放页透明背景 + 鼠标穿透：开 / 关`（默认 **Ctrl+Alt+Shift+G**）。**Ctrl+Alt+B** 用于从透明状态恢复不透明。
- 入口不止一个：迷你播放器「更多 → Folia」、最小化后右键托盘图标、主窗口顶栏的 **Folia 模式** 按钮（块状 F 图标，紧邻 SPW-Lyrics 的顶栏歌词入口）。顶栏按钮可以在配置页「播放页 → 顶栏「Folia 模式」入口」关闭，切换即时生效，关闭后其它入口不受影响。支持多显示器，**Alt + 左键**可跨屏拖动窗口；**ESC** 先关设置面板、没有面板时关窗口。

### 模组（Beta）

- 可以把 Folium 模组市场的模组装进来：在 SPW 插件配置页「模组 → 模组市场」进入，或从播放页右下角胶囊左端打开市场窗口；也支持手动导入模组 zip。
- 支持的扩展点：**歌词动画**加入「歌词样式」货架与 20 种内置样式并列（可调 schema 参数、可进随机池），**进度条按钮**挂在播放条上。其它扩展点（模组整页设置卡片、存储持久化等）暂不支持。
- 市场安装会下载 zip、核对市场公布的 SHA-256，对不上就不落盘。**已从市场安装的模组在市场清单出现兼容的更新版本时会自动下载并更新**（同样先校验 SHA-256、原子替换，保留你原来的启用 / 禁用状态）；如果新版本声明的 Folia 版本范围不接受本插件内嵌版本，则只标「可更新」并给出手动「更新」按钮，不会静默替换。自动更新失败不会循环重试，仍可在市场里手动重试。模组是第三方代码，签名只在界面展示、不在插件里校验 —— 请只安装你信任的来源。

### 自检、隐私与稳定性

- 「模组管理 → 配置 → 支持与反馈 → 出现问题」（播放页右上角救生圈按钮同效）会逐项检查运行环境，缺什么就提示什么；环境齐全时会打开已预填环境信息与日志的反馈页，同时打开日志文件夹并选中日志文件。详见 [排障文档](docs/runtime-requirements.md)。
- 插件自身不开 HTTP 服务，也不做后台请求；只读取播放状态与当前歌曲 / 歌词 / 封面，不写入音乐库。**唯一的网络请求来自 Beta 模组系统**（打开「模组市场」时读市场的 `catalog.json`，自动更新已安装模组时或你点「安装」时下载对应的那个 zip），见 [模组系统](docs/mods.md)。

## 界面预览

<p align="center">
  <img src="docs/images/fullscreen-chrome.jpg" width="49%" alt="全屏播放页，右上角设置齿轮">
  <img src="docs/images/settings-ui.jpg" width="49%" alt="歌词样式设置页：左边是播放页的真实样子">
</p>
<p align="center">
  <img src="docs/images/transparent-background.jpg" width="49%" alt="播放页透明背景：歌词直接叠在桌面上">
  <img src="docs/images/style-grid.png" width="49%" alt="20 种歌词样式一览">
</p>
<div align="center"><sub>全屏播放页 · 歌词样式设置页 · 播放页透明背景 · 20 种歌词样式</sub></div>

## 安装与使用

当前正式版 **v1.0.0**，内嵌 Folia 0.8.6（20 种歌词样式）。最低支持 **SPW 1.19.0**（v0.6.3 已在 SPW 1.21.0 上验收；历史版本 1.19.0 / 1.19.2 / 1.19.3 亦已验收）；仅支持 Windows 10/11 x64，需要 WebView2 Runtime 与 .NET Framework 4.8。完整环境要求与闪退排查见[运行环境与排障](docs/runtime-requirements.md)。

1. 在 [Steam 创意工坊](https://steamcommunity.com/sharedfiles/filedetails/?id=3825012802) 订阅插件，或从 [GitHub Releases](https://github.com/azkbzxf/spw-folia/releases/latest) 下载最新的 `.spmod` 文件，在 SPW「设置 → 插件 / 创意工坊 → 导入插件」中导入并启用。
2. 授予「类变换」（`class-transform`，菜单与顶栏入口需要）、「读取曲库」（`library-read`）与「快捷键」（`key-bindings`，快捷键需要）权限；漏授可以在插件权限页补授后重启 SPW。
3. 插件管理器提示时**重启 SPW**。
4. 播放歌曲，通过迷你播放器「更多 → Folia」、主窗口顶栏的「Folia 模式」按钮、最小化后的托盘右键菜单或快捷键 **Ctrl+Alt+F** 打开全屏。

首次运行会直接打开「歌词样式」设置窗口，之后记住上次的面板状态直接进入可视化器。右上角 ⚙ 打开设置，**ESC** 先关设置面板、没有面板时关窗口。

要让歌词悬浮在桌面上：播放页右下角按钮面板 → 打开「播放页透明背景」；需要边放歌词边操作电脑时再打开「鼠标穿透」，**Ctrl+Alt+B** 恢复不透明。鼠标或键盘 5 秒无操作后全屏按钮自动隐藏；透明背景 / 鼠标穿透模式下按钮常驻，随时可作逃生口。

> 下载时请只认 [Releases](https://github.com/azkbzxf/spw-folia/releases) 页面上仍然存在的版本。v0.4.7 ~ v0.4.12 只在本地构建过、从未发布；v0.4.13 发布后因严重缺陷已下架，由 v0.4.14 修复替代。

**[运行环境与排障](docs/runtime-requirements.md)** · **[模组系统（Beta）](docs/mods.md)** · **[更新记录](https://github.com/azkbzxf/spw-folia/releases)**

## 歌词样式

- **内置 20 种**（与上游货架同序）：调谐 · 商籁 · 凝彩 · 绘光 · 花火 · 町景 · 雾笺 · 米偌 · 隐喻 · 流光 · 心象 · 云阶 · 浮名 · 倾诉 · 回环 · 莫奈 · 时计 · 群唱 · 镜台 · 静止。
- **预备倒计时点**：开头超过 3 秒的前奏、或两句之间超过 3 秒的间奏，会插入上游 `attachInterludes` 生成的 `......` 行 —— 六个点按间奏时长等分逐字点亮，和 Folia 原版表现一致。
- **随机池**：勾选任意几种样式组成随机池，每首歌从中选一种且不连续重复；空池会明确显示「未选择」，不会偷偷改回普通样式。
- **模组样式**：从 Folium 模组市场安装的歌词动画会出现在货架最后一组，和内置样式一起进入随机池，并按模组声明的 schema 提供参数字段。
- **已知边界**：不包含 Folia 的智能动感节拍特效（OBS 接口不暴露节拍事件，关闭智能动感时所有样式与 Folia 一致）；「全局渲染」只对吃像素密度的样式生效，流光 / 云阶 / 倾诉 / 回环 / 群唱 / 静止是纯 DOM/CSS，本来就不按像素密度绘制；模组样式暂不支持透明窗口。设置项生效情况见 [docs/known-inert-settings.md](docs/known-inert-settings.md)。

## 桌面叠加与快捷键

- **透明背景**：窗口用色键透明，只留歌词与特效；适合直播 / OBS 叠加。**鼠标穿透**让点击落到桌面，可一边放歌词一边操作其它窗口。
- **保持屏幕唤醒**：播放页开着时阻止屏保与显示器休眠（默认开），关闭即恢复系统设置。
- **快捷键**：在 SPW「快捷键管理」里可重绑 —— 打开 / 关闭 Folia（默认 **Ctrl+Alt+F**）、`播放页透明背景：开 / 关`（默认 **Ctrl+Alt+G**）、`播放页透明背景 + 鼠标穿透：开 / 关`（默认 **Ctrl+Alt+Shift+G**）；**Ctrl+Alt+B** 用于从透明状态恢复不透明。
- **窗口与入口**：迷你播放器「更多 → Folia」、托盘右键、主窗口顶栏「Folia 模式」按钮与快捷键都能打开；支持多显示器，**Alt + 左键**可跨屏拖动窗口。全屏按钮 5 秒无输入自动隐藏，透明 / 穿透模式下保持常驻。透明机制与逃生口清单见 [docs/live-transparency.md](docs/live-transparency.md)。

## 模组系统（Beta）

从官方 [Folium 模组市场](https://folium-compound.cielaniska.top/) 安装社区与官方模组，让它们在这个插件里生效。**Beta：模组是第三方代码，行为与稳定性由模组作者负责。**

- 支持 `visualizers`（歌词动画样式，可进随机池、可调 schema 参数）与 `progressButtons`（进度条按钮，挂在播放条上）；不支持模组自己的整页设置卡片、背景类型以及需要 Node 运行时的入口。
- 安装路径：SPW 插件配置页「模组 → 模组市场」/「导入模组…」，或播放页右下角胶囊左端打开市场窗口；市场只列上游分类为「歌词动画」的模组，已安装的模组始终可见。
- 安装时核对市场公布的 SHA-256，不匹配直接丢弃；模组签名只在界面展示、不做校验。模组运行在 WebView2 页面里，不能访问文件系统，`folium.storage` 等接口不可用；`folium.playback` / `folium.omni` / `folium.equalizer` 需要宿主适配层，本插件暂不提供。
- **自动更新**：已从市场安装的模组，在市场清单里出现更高版本且新版本声明的 Folia 版本范围接受内嵌版本时，自动按同一安装通道更新（校验 SHA-256、原子替换、保留启用 / 禁用状态与用户设置）；无需逐个手点。你只需打开模组市场（或在配置页打开市场面板），插件读取清单后自动完成。若新版本明确声明不支持本体内嵌版本、或读不到内嵌版本，则只标「可更新」并给出手动「更新」按钮。失败会保留旧版本、标出「更新失败」并可手动「重试更新」，不会对同一目标循环重试；具体错误在插件日志里。
- 内嵌 Folia 0.8.6；模组声明的 Folia 版本区间如果对不上，市场只标出「模组未跟进新版本」，仍允许自行安装尝试。

完整支持范围、边界与排障见 [docs/mods.md](docs/mods.md)，实现契约见 [docs/mod-system.md](docs/mod-system.md)。

## 文档与帮助

- **使用指南**：[运行环境与排障](docs/runtime-requirements.md) · [日志与「出现问题」自检](docs/logging-and-diagnostics.md) · [设置项生效情况](docs/known-inert-settings.md) · [模组系统（Beta）](docs/mods.md) · [透明窗口与鼠标穿透](docs/live-transparency.md) · [Folia 复刻规格](docs/folia-spec/fullscreen-shell.md)
- **开发指南**：[架构](docs/architecture.md) · [通信协议](docs/protocol.md) · [原生宿主](docs/host-app.md) · [音频与时间轴](docs/audio-timeline.md) · [设置 UI](docs/settings-ui-impl.md) · [Hook 机制](docs/hook-target.md) · [上游 Folia 同步](docs/upstream-sync.md) · [打包发布](docs/release.md) · [开发陷阱与纪律](docs/lessons.md) · [反混淆合规审计](docs/obfuscation-audit.md)
- **自己构建**：工具链 JDK 25、Gradle wrapper、Node 24 + pnpm 与 Windows 自带的 `csc.exe`（.NET Framework 4.8），无需 .NET SDK / Android SDK。打包流水线、payload 清单与发布检查表见 [docs/release.md](docs/release.md)。
- **版本记录**：[v1.0.0 更新说明](docs/release-notes-v1.0.0.md) · [v0.7.0 更新说明](docs/release-notes-v0.7.0.md) · [v0.6.3 更新说明](docs/release-notes-v0.6.3.md) · [v0.6.2 更新说明](docs/release-notes-v0.6.2.md) · [v0.6.0 更新说明](docs/release-notes-v0.6.0.md) · [全部 Releases](https://github.com/azkbzxf/spw-folia/releases)
- **问题反馈**：[GitHub Issues](https://github.com/azkbzxf/spw-folia/issues) · 交流群：**1075038382**。反馈问题时请附 SPW 版本、插件版本与复现步骤。

只读取播放状态与当前歌曲 / 歌词 / 封面，不写入音乐库；插件自身不开 HTTP 服务，也不做后台请求。唯一的网络请求来自 Beta 模组系统：打开模组市场时读取市场清单，并自动下载已安装模组的更新包（或在你点「安装」时下载所选模组的那一个 zip）。完整的数据访问与存储方式见 [docs/mod-system.md](docs/mod-system.md) 与 [docs/runtime-requirements.md](docs/runtime-requirements.md)。

## 相关项目

- [Folia](https://github.com/chthollyphile/folia-major) —— 歌词可视化上游（AGPL-3.0，作者 chthollyphile）。可视化器、设置界面与 web 产物都来自 Folia 的工作（内嵌 v0.8.6）。
- [Salt Player for Windows](https://github.com/Moriafly/SPW) —— 宿主程序与创意工坊插件 API（作者 Moriafly）。
- [SPW-Lyrics](https://github.com/GaBoron/SPW-Lyrics) —— 为 SPW 提供自动歌词匹配、歌词编辑与逐字打轴；本插件的顶栏入口实现参考了它的做法，两者可以在 SPW 顶栏并排使用。
- [Folium 模组市场](https://folium-compound.cielaniska.top/) —— 官方模组市场。
- [spw-island（Dynamic Lyrics Island for SPW）](https://github.com/gaboron/spw-island) —— 仅作为行为参考（GPL-3.0），未复制任何代码。

## 许可证

本项目采用 [AGPL-3.0-or-later](LICENSE) 许可证。与 Folia、Salt Player 均无隶属关系；本仓库包含 Folia 的衍生作品，分发时希望它有用，但不提供任何担保。第三方组件的许可与权利声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，插件与原生宿主的源码提供说明见 [docs/licensing.md](docs/licensing.md)。
