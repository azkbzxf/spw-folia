# spw-folia v0.6.3

内嵌 Folia 0.8.2。这一版给全屏播放页加上「5 秒无操作自动收起按钮」，给 SPW 主窗口顶栏加上「Folia 模式」入口（并可以在配置页开关），同时按 SPW-Lyrics 的 README 结构重写了仓库说明。

## 全屏按钮 5 秒空闲自动隐藏

全屏播放页右上角的设置齿轮、左上角的关闭按钮、右下角的播放页设置按钮以及它左端的模组市场入口，现在会在**鼠标或键盘超过 5 秒没有操作**后一起淡出：`opacity: 0` 且不可点击，不再遮挡歌词。

- 判定输入包括**鼠标移动、鼠标按下、滚轮、任意按键**（`pointermove` / `pointerdown` / `wheel` / `keydown`），任意一次输入都会重新开始 5 秒计时并立即恢复按钮。
- 原先的 2.5 秒淡出与「只需鼠标/按键」的行为已被替换；页面侧计时为 5 秒，宿主窗口的鼠标指针隐藏仍按自己的 2.5 秒计时，两者互不影响。
- **透明背景 / 鼠标穿透模式下按钮常驻**，不参与自动隐藏 —— 这是该模式下必须保留的可见逃生口（`Ctrl+Alt+B` 仍可恢复不透明）。
- 面板 / 菜单展开时的常显规则、设置窗口打开时隐藏按钮等行为保持不变。

## 新增：主窗口顶栏「Folia 模式」入口

SPW 主窗口右上角顶栏现在多了一颗 **Folia 模式** 按钮，位于 SPW-Lyrics 的顶栏歌词管理入口旁边，点击直接打开 Folia 全屏，和其它入口（迷你播放器「更多 → Folia」、托盘菜单、快捷键）走同一条启动链路。

- 图标复用 Folia 图标的块状 F 形状，但不带黑底应用图标的外框：用 Compose Canvas 画 20dp 单色四块圆角 F，颜色取自宿主 `SaltTheme.colors.text`，与相邻线形图标风格统一；按反馈调整了内部比例，让它在顶栏里与 SPW-Lyrics 的图标视觉大小相当。
- 实现方式与 SPW-Lyrics 一致：运行时对宿主字节码做结构发现，定位顶栏 caption 按钮（`captionControl`）的调用点，再用 `afterComposable` 在顶栏调用后追加我们的入口；按钮本体、hover、Tooltip、无障碍名称和主题配色都复用宿主自己的 `captionControl`。
- 不写死 SPW 的混淆类名；顶栏定位结果与「更多」菜单共用同一次字节码索引，并写入 `host-targets.json`（新增 `topBarChecked` / `topBarTarget`；旧缓存升级后只在后台补扫一次）。
- 顶栏定位或注册失败只让这一个入口缺席，不影响菜单、托盘、快捷键。当前在 **SPW 1.21.0** 上实测通过；其它版本的顶栏结构若不同，可能没有这颗按钮。

## 新增：配置页开关「顶栏「Folia 模式」入口」

在 SPW 的 **模组管理 → 配置 → 播放页** 第一项新增开关 **顶栏「Folia 模式」入口**（配置键 `showTopBarEntry`，默认**开启**）。

- 关闭后顶栏的 Folia 按钮**立即消失**，不留空位；重新打开立即恢复，**切换即时生效，不需要重启 SPW**。
- 选择保存在插件的 `config.json` 中，重启 SPW 后保留；已有用户配置里没有这个键时按默认开启处理。
- 关闭只影响顶栏按钮：「更多 → Folia」、托盘菜单、快捷键这些入口照常工作。
- 实现上，顶栏 hook 只要宿主目标可用就始终注册；配置同步在 `showTopBarEntry` 真的变化时更新入口的 Compose 可见性 state，入口关闭时直接返回、不发射任何节点也不解析 `captionControl`。日志会记录 `config showTopBarEntry=false/true (top bar Folia entry hidden/shown)`。

## README 重写

- 中英文 README 按 SPW-Lyrics 的结构重排：居中 logo / 标题 / 简介 / 徽章行 → 主要功能（分主题小节）→ 界面预览 → 安装与使用 → 歌词样式 → 桌面叠加与快捷键 → 模组系统（Beta）→ 文档与帮助 → 相关项目 → 许可证。
- 新增本地 logo 与 10 个本地 SVG 徽章（不依赖外部徽章服务），保留原来的四张截图；内容补上了顶栏入口、5 秒自动隐藏与 `showTopBarEntry` 开关。

## 升级与验证

1. 在 SPW「设置 → 插件 / 创意工坊 → 导入插件」导入本 Release 的 `spw-folia-0.6.3.spmod`（或在创意工坊更新），按提示重启 SPW。
2. 主窗口顶栏应出现块状 F 的「Folia 模式」按钮，点击可进入全屏；不需要它时在 **配置 → 播放页 → 顶栏「Folia 模式」入口** 关闭。
3. 打开 Folia，什么都不动等 5 秒：右上齿轮、左上关闭、右下按钮与模组市场入口一起淡出；移动鼠标、滚轮或按任意键恢复。
4. 打开透明背景 / 鼠标穿透后，上述按钮应保持常驻。

> 下载时请只认 [Releases](https://github.com/azkbzxf/spw-folia/releases) 上仍然存在的版本。模组目录与用户设置会在升级时保留。

## 技术信息

| 项 | 值 |
|---|---|
| 插件版本 | `0.6.3` |
| 内嵌 Folia | 0.8.2 |
| `.spmod` | `spw-folia-0.6.3.spmod`，16,338,642 B（15.58 MB），4,021 个条目 |
| `.spmod` SHA-256 | `3248b45c1629ed7661644236e37d1424ac87e91ed18cfa3d02e6eb05789925dc` |
| 宿主 exe | 242,688 B，SHA-256 `d72e8653e4f99e6f472b358b59a4acd25e45b483d6db3b07b74fd316b41f374a`（与 v0.6.2 相同，本版未改宿主代码） |
| 设置岛 | `settings-ui.js` 853,648 B（打包后的注入产物） |
| WebView2 SDK | 1.0.4314.35（本机实测 Runtime 159.0.4402.78） |
| 权限 | `class-transform`、`library-read`、`key-bindings` |

### 验证记录

- `node packaging/tools/verify-all.mjs`：**12/12** 执行项通过（core + 6 个真实宿主套件）：
  - core：版本三处一致（`0.6.3`）、配置声明 ⇄ 读取双向一致、无重复开关键、无孤儿门禁、**JVM 单测 152/152**；
  - click zones / ghost layer：**60/60**；kit dropdowns 可点：**8/8**；passthrough hit region：**8/8**；self-check「出现问题」：**16/16**；模组市场与激活：PASS；打包布局冒烟：PASS（`consoleErrors = 0`）。
- 真实 SPW **1.21.0** 冒烟：本 Release 的最终 `.spmod` payload 装入本机插件目录后正常启动，日志 `start: id=dev.spw.folia version=0.6.3 spw=1.21.0`，顶栏入口安装成功（`visible=true`），顶栏截图确认按钮显示。
- 顶栏入口：真实 SPW 上点击按钮后日志记录 `Folia top bar entry clicked` → 启动辅助进程（`Folia window requested`）→ 页面就绪；主窗口顶栏可见块状 F 图标。`node .scratch/probe-idle.mjs`（真实宿主 exe）：**10/10**，覆盖 4.9 s 仍可见、5.6 s 已隐藏且不可点击、键盘 / 滚轮唤醒；真实 Folia 全屏空闲后截图确认按钮全部隐藏。
- 开关：真实 SPW 运行中把配置改为 `showTopBarEntry=false` → 顶栏立刻只剩 SPW-Lyrics 等原有图标（无空位）；改回 `true` → 图标恢复；在 `false` 状态下重启 SPW 仍保持隐藏（`visible=false`），恢复原始默认配置后重启显示正常。
- `node packaging/tools/verify-diagnostics.mjs`：**16/16**；文档链接检查通过（187 个 Markdown 文件全部本地链接可解析）。

### 已知限制

- 顶栏入口依赖宿主的顶栏 caption 结构：本版只在 **SPW 1.21.0** 上实测；其它版本可能不出现该按钮（「更多」菜单、托盘与快捷键不受影响）。
- 全屏按钮自动隐藏只在非透明模式下生效；透明背景 / 鼠标穿透时按钮按原有设计常驻。宿主指针隐藏仍为 2.5 秒，与按钮的 5 秒计时独立。
- 模组样式暂不支持透明窗口；模组设置里的 `json_object` / `secret` / `font` 类型不能在本插件里编辑，模组自己的整页设置卡片不渲染。
- 宿主 exe 用 `csc.exe` 构建，不可字节级复现（PE 时间戳 / MVID / PDB GUID）；装配后的 `.spmod` 是确定性的。本版宿主 exe 与 v0.6.2 字节相同。

各版本的更新内容见 [v0.6.2](release-notes-v0.6.2.md) · [v0.6.0](release-notes-v0.6.0.md) 与 Releases 页面。
