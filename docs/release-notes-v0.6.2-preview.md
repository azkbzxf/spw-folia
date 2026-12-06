# spw-folia v0.6.2（预览版）

> **这是预览版。** 它包含模组歌词样式的设置面板与一次「记住上一次歌词样式」的底层重写；
> 已在真机（SPW 1.20 / WebView2）与两套自动化门禁上验证，但仍建议你先在本地试用再长期使用。
> 发现问题请到 [Issues](https://github.com/azkbzxf/spw-folia/issues) 反馈，附上插件日志。

## 这一版修的最重要的一件事：重启后歌词样式记不住

如果你选的是**模组歌词样式**，之前的版本在关闭 Folia 再打开（或重启 SPW）后会变回自带样式。
根因不在「记忆没存下来」，而在**播放页把它画错了**：

1. 插件持久化的设置树里 `styleId` 是对的，首帧缓存也是对的；
2. 但第一份 config 在模组**激活之前**就发给了播放页。Folia 的渲染器查不到 `mod:` 条目时会
   **静默回落成 classic**；
3. 播放页按 **config 签名**去重（`updatedAt` 不参与），之后即使再推一份内容相同的 config，
   也不会重新渲染 —— 于是画面永远停在 classic。

修复分两层：

- 发布层在模组尚未注册时先发**内置回落样式**（可见的回落，不是静默的 classic）；
- 模组激活完成（`modsReady`）后重推真正的 `mod:`。这次内容变了、签名变了，播放页才会重画。

真机取证（真 WebView2，9 个真实模组）：启动时 `styleId = mod:room:room`，config 历史为
`sonnet → mod:room:room`，播放页 DOM 出现 `data-folium-owner="room"`，确认模组真的在渲染。

## 「记住上一次歌词样式」从底层重写

旧实现把「当前样式」拆成两个字段（内置 + 模组），再在货架、发布器、设置面板、随机池、
缺失提示五处各写一遍「谁优先」。任何一处漏掉就是「货架高亮房间、画面却是 still」。
现在只有**一个值**：

- `visualizerMode` 就是设置树里的 `styleId`，可以是内置 id，也可以是 `mod:<modId>:<vizId>`；
- 首帧用同步缓存 `spw-folia.styleId.v1`（`localStorage`），重启后**直接**画上次的样式，
  不再先闪一下自带样式；
- 旧版记忆键 `spw-folia.modStyle.v1` 会自动迁移，并写回设置树；
- 用户选过之后，插件回推的旧 `styleId` 不再覆盖它（挡住回声与落盘防抖的竞态）；
- 模组被卸载/禁用、或它的 `client.mjs` 没注册成功时，自动收回内置目标并**写回**设置树。

## 新增：模组歌词样式的设置面板

之前模组在「歌词样式」页只显示「这个样式没有参数」。现在：

- 设置岛按模组声明的 **schema** 自绘控件（数字 / 开关 / 颜色 / 下拉 / 文本）；
- 值直接读写**播放页自己的参数 store**（上游 `createFoliumParamAccess` 的同一个对象），
  改一下立刻作用到渲染，并持久化在 Folia 自己的 `folia_folium_params_v1`；
- 切换模组时面板跟着换；面板顶部的「重置」重置的是**这个模组**的参数；
- 真机实测：`iron-time` 显示 22 个可调项，改 `bloom` 后立即落到
  `folia_folium_params_v1["visualizer:iron-time:iron-time"]`。

仍然不支持：模组自己的**整页**设置卡片（`folium.settingsSections`）与 `folium.storage`。

## 一并发布的上一轮改动

- **透明背景适配**：模组声明自己画满视口（`hostLayers.background: false`）时**保留透明**、
  接受一层品红雾（`hazy`），不再替用户关掉透明窗口；内置不可适配样式仍自动关透明。
- **层叠隔离**：模组内部的高 `z-index` 不再盖住播放页的返回键/齿轮（`isolation: isolate`）。
- **模组市场**：标题栏声明（模组与市场与本插件无关）、排序（推荐 / 最近更新 / 名称，
  与官网一致）、批量选择 / 安装 / 卸载、深色下拉可读性修复。
- **随机池「全不选」**：点击后只清空选择并**留在随机池界面**，不再关掉随机开关、跳回普通
  样式货架；空池用显式哨兵表示，重启后仍显示「未选择」。播放条上的「换一个」在空池时禁用。
- **鼠标穿透**：右下角胶囊在穿透模式下仍然显示且可点（逃生通道）。
- **实时预览**：预览 iframe 改为 contain，不再裁切/溢出；关闭预览后不再遮挡按钮。
- **上游跟进**：内嵌 Folia 0.8.2 的 CJK 分词断句修复（只合并冲突区段，中文歌词不再整行退化）。
- **播放修复**：issue #16 —— 陈旧 paused 回调不再把歌词打回 1 Hz 阶梯；审计 M1 / M4 两处
  「看起来有兜底、其实是死的」宿主解析缺陷。

## 升级与验证

1. 关闭 SPW；
2. 用本 Release 的 `spw-folia-0.6.2.spmod` 覆盖安装（模组目录会保留）；
3. 打开 Folia → 选一个模组样式 → 关闭 Folia 再打开（或重启 SPW）；
4. 期望：**直接**是上次选的样式；设置页里该模组的参数可见、可改、重启后保留。

> 打开 Folia 的快捷键（默认 `Ctrl+Alt+F`）如果被别的程序占用，用**托盘菜单里的「Folia」**，
> 或在 SPW 的「快捷键管理」里改绑。

## 技术信息

| 项 | 值 |
|---|---|
| 插件版本 | `0.6.2`（预览版） |
| 内嵌 Folia | 0.8.2 |
| `.spmod` | `spw-folia-0.6.2.spmod`，16,311,510 B（15.56 MB），4,017 个条目 |
| `.spmod` SHA-256 | `0c3c5d1bc8370ac4e17b5120a57a088997ff6122bd54bb9222600c7ce6011a18` |
| 宿主 exe | 242,688 B，SHA-256 `d72e8653e4f99e6f472b358b59a4acd25e45b483d6db3b07b74fd316b41f374a` |
| 设置岛 | `settings-ui.js` 853,559 B（`vite build`） |
| WebView2 SDK | 1.0.4314.35（实测 Runtime 150.0.4078.83） |
| 权限 | `class-transform`、`library-read`、`key-bindings` |

### 验证记录

- `node packaging/tools/verify-all.mjs`：**12/12** 执行项通过（core + 6 个真实宿主套件，
  含布局冒烟、下拉可点、穿透热区、市场与模组激活）。
- `node packaging/tools/verify-layout.mjs`：13 项全过，`consoleErrors = 0`。
- `poc/settings-ui/scripts/verify-style-memory.mjs`（真实 bundle，Edge）：16/16 通过，
  覆盖首帧缓存、模组面板、切换、旧远端、卸载收回、刷新、旧键迁移。
- `poc/settings-ui/scripts/verify-real-mods.mjs`（真实 WebView2，9 个真实模组）：13/13 通过，
  含「启动时就是模组样式」用例。
- TypeScript：238 个错误 = 既有基线（零新增）；JVM 单测 148/148。

### 已知限制

- 模组设置里的 `json_object` / `secret` / `font` 类型不能在本插件里编辑（会明确标注「不支持」）；
  模组自己的整页设置卡片不渲染。
- 模拟器/市场窗口不激活模组，只读清单与预览图（与之前一致）。
- 宿主 exe 用 `csc.exe` 构建，**不可字节级复现**（PE 时间戳 / MVID / PDB GUID）；装配与
  `.spmod` 本身是确定性的。
