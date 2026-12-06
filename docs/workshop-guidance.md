# 宿主适配的上游准则（SPW 官方开发者文章存档）

这份文档是**外部权威意见的存档**，不是我们自己的发明。它存在的理由很实际：本仓库里每一条
「不要写死混淆名」的纪律都能追溯到同一份来源，而那份来源在 Steam 创意工坊里，链接会失效、
内容会被人转述走样。把它逐条记在这里，将来争论「这个常量到底能不能留」时以本文为准。

> 本文是**判据**，不是教程。具体怎么做在 [`hook-target.md`](hook-target.md)（菜单/hook 的分层
> 解析）、[`upstream-sync.md`](upstream-sync.md) §11（升级后的反射回归）、
> [`lessons.md`](lessons.md) §2（踩过的坑）。

---

## 1. 来源

| 项 | 内容 |
| --- | --- |
| 标题 | 【插件开发建议】关于插件调用 Hook API 时的反混淆：请利用反射与 Metadata 动态定位 |
| 作者 | **GaodaGG**（Salt Player 作者本人，帖内标记 `[developer]`） |
| 位置 | Salt Player for Windows 创意工坊 › Discussions |
| 发帖时间 | 2025-10-20 08:10（当日 08:12 编辑） |
| 链接 | <https://steamcommunity.com/workshop/discussions/18446744073709551615/563671129707950129/?appid=3009140> |
| 性质 | 面向第三方插件开发者的**开发建议**，非强制、非 API 契约 |

抓取时间 2026-12-06；帖内 1 条回复（`Jacob7179`，仅一个 `#1` 表情，无内容）。原文是简体中文，
下面 §2 是**逐句转述**（保留原意，不增删技术主张），§3 起才是我们自己的解释。

---

## 2. 原文要点（逐条）

1. **不要在代码里直接写死（hardcode）明显经过混淆的类名和方法名。**
2. 原因：SPW 每次版本构建时，被混淆的类名与方法名都会**重新生成并发生改变**；写死名称会导致
   播放器一更新，插件就立刻报 `NoSuchMethodException` / `ClassNotFoundException` 而失效。
3. **同一版本内 Windows 与 Linux 的方法名也会不同。**
4. 建议做法：凡是涉及明显被混淆的 API，**务必**通过反射（Reflection）或解析 Metadata
   （如 Kotlin `@Metadata` 注解 / `kotlin-reflect`）来动态获取真实的方法或类。
5. 要依靠**编译后不会改变的特征**做动态检索，例如：
   - Metadata 中保留的函数/属性元数据；
   - 方法的**参数类型组合**；
   - **返回值类型**；
   - 类实现的**接口**；
   - 特定的**成员变量**。
6. 定位成功后建议把 `Method` / `Field` **缓存**起来复用，避免频繁反射或重复解析 Metadata
   影响性能。

原文结尾：「感谢各位开发者对 Salt Player 的支持和大力开发」。

---

## 3. 我们怎么读它：三条判据

原文只给了方向，落地时必须自己划边界，否则「凡是混淆名都不许出现」会变成不可执行的教条。
本仓库的判据如下（`docs/lessons.md` §2 与 `docs/hook-target.md` 的全部纪律都从这三条推出）。

### 3.1 判据一：区分「混淆名」与「稳定锚点」

| 类别 | 例子 | 能不能写死 | 依据 |
| --- | --- | --- | --- |
| **R8 混淆名** | `androidx.compose.ui.\u0266`、`\u037F`、`\u0528`–`\u052B` | **不能**（只许作最后兜底，且失败不放大） | 每次构建重新生成；Win/Linux 不同 |
| **宿主未混淆的业务类/方法** | `com.xuncorp.voxzen.service.PlaybackController.playOrPause()`、`com.xuncorp.pisces.PiscesMediaItem`、`com.xuncorp.voxzen.util.AppConfig.getDesktopLyrics()` | 可以 | 业务名由 Kotlin 属性名决定，R8 不改 |
| **第三方库类** | `com.moriafly.salt.ui.popup.PopupMenuScope`、`dev.nucleusframework.composenativetray.*`、`androidx.compose.*` | 可以（但要能降级） | 库作者自己发布的名字，不在宿主 R8 范围内 |
| **接口方法存在性** | `WorkshopApi.Playback.isPlaying()`（`0.1.0-dev24` 才加，无默认实现） | 可以，但必须**先探存在**再调用 | 老宿主上直接调用是 `NoSuchMethodError`/`AbstractMethodError` |

判据一的推论：**「这个名字会不会被 R8 改」决定它能不能写死，而不是「它看起来像不像乱码」。**
`PlaybackController` 长得像正常英文所以能写死，`Ϳ` 长得像乱码所以不能 —— 这是两个独立的判据。

### 3.2 判据二：优先用「语义」，其次「形状」，最后才是「名字」

原文 §2.5 列的是**编译期稳定特征**，本仓库按可靠性从高到低排：

1. **语义锚点** —— 「这个方法体里做了什么事」。例：宿主「更多」弹层里那一行「桌面歌词」必须读
   `AppConfig.getDesktopLyrics()`；「释放音频引擎」必须调
   `PlaybackController.releaseAudioEngine()`。上游重构参数、改 Compose 签名、重新混淆，都不会让
   「读桌面歌词」这件事消失。（实现：`HostMenuDiscovery` 的 `APP_CONFIG` / `GET_DESKTOP_LYRICS`）
2. **Metadata** —— `@Metadata(d2=…)` 里的源级属性名 + **字段表顺序**。R8 默认保留 metadata；
   属性名稳定，字段表顺序也稳定，只有 `getDeclaredMethods()` 顺序被打乱。（实现：
   `HostMemberResolver.metadataPropertyOrder` / `fieldAccessorsInOrder`）
3. **形状** —— 返回类型、参数类型组合、`(List, int)` 成对、自指参数的 Kotlin 默认参数 bridge、
   实现的接口、成员变量布局。（实现：`HostMenuDiscovery` 的六锚点规则、`HostMemberResolver.listIntPairs`）
4. **名字** —— 只做最后兜底，且**兜底失败必须降级而不是放大**。

判据二的推论：**形状比名字稳，但不是绝对稳。** 1.20 一次重构同时改掉三处形状
（`BlurPopupMenu`→`PopupActionMenu`、builder 参数重排、`item$default` 5 参→10 参），形状路径
当场 0 命中。所以形状只用于「在已知调用者里挑出那一个成员」，**不能**用于「这个类是不是菜单」。

### 3.3 判据三：唯一性 + 缓存 + 不放大

- **唯一性**：候选数 != 1 就报错，绝不 best-effort 挑一个。理由是不对称 —— 在宿主里调错方法会
  静默污染弹层，而抛错只是「这一版没有 Folia 项 + 一条可读日志」。（`HostMenuDiscovery` 的
  `unique(...)`；`docs/lessons.md` §2.3）
- **缓存**（原文第 6 条）：解析结果写 `host-targets.json`，按 `spwVersion` 键控，同一 build 之后
  每次启动零成本；`Method`/`Field` 句柄一次性解析并缓存（`@Volatile` + 双检），**状态值每次实时
  读，不回放缓存**。字节码索引约 1.3–1.5 s，**绝不允许进 `start()` 同步路径**。
- **不放大**：任何一层失败都只降级当前功能。菜单解析失败 → 没有 Folia 菜单项，其余功能照旧；
  队列解析失败 → 队列不画，播放控制照旧（`FoliaPlaybackControls` 的「控制必需、队列尽力而为」）。

---

## 4. 本仓库的落地清单（改代码前对照）

| 你要做的事 | 必须遵守 | 实现位置 |
| --- | --- | --- |
| 新增一个宿主 hook | 先找语义锚点；没有语义锚点才用形状；形状候选必须唯一 | `HostMenuDiscovery.kt` |
| 读宿主某个成员 | 先 `@Metadata` 属性名 + 字段表顺序；其次返回类型形状；最后才是写死 id | `HostMemberResolver.kt` |
| 保留一个混淆名常量 | 必须写在 `*_FALLBACK` 命名下 + 注释说明「为什么它只是兜底」+ 兜底失败不抛 | `FoliaPlaybackControls.kt` |
| 用宿主新 API | 先确认「接口方法在该版本是否存在」；不存在时**不调用**（不是 catch 了事） | `HostTargets.Version` |
| 加一个新 profile | 可以，但它是**回归基准**，不是适配机制；未知 build 不需要新行 | `HostTargets.PROFILES` |
| 升级宿主版本 | 跑 `HostMenuDiscoveryTest` / `FoliaPlaybackControlsTest`（真实宿主 jar）+ `repro/VerifyResolver2` | `upstream-sync.md` §11 |

**明确不属于本文管辖的**：插件自己的类名/方法名、协议字段、设置树键名、CSS 类名、上游 Folia
（`work/folia/**`）内部标识符 —— 那些不在 R8 的射程内。

> **本仓库的现状与待办**见 [`obfuscation-audit.md`](obfuscation-audit.md)：2026-12-06 的一次
> 全仓审计（高 3 / 中 4 / 低 5），含已修项、待办项，以及一条**必须读的勘误** ——
> 「字段名 == getter 名」不是 R8 的保证，按它配对会在某些类上静默错配。

---

## 5. 与上游另外两篇的关系

同一时期 Salt Player 作者还发过两篇面向插件开发者的文章，**不属本文存档范围**，但读的时候容易
混淆，列在这里防止引用错：

| 文章 | 主题 | 与本仓库的关系 |
| --- | --- | --- |
| 【开发者倡议】减少创意工坊插件的重复依赖打包 | 建议插件复用 **SPW Media Runtime**（已集成 FFmpeg / libmpv / WebView2）而不是各自打包 | 与本仓库**部分相关**：我们随包分发 WebView2 托管 dll（`native/Microsoft.Web.WebView2.*.dll` + `WebView2Loader.dll`），但它们只是 .NET 侧的托管/加载器胶水，不是 FFmpeg/libmpv 那类大件；真正的 WebView2 Runtime 由系统提供。**尚未评估**是否该改用共享运行时 |
| 【插件开发建议】关于插件调用 Hook API 时的反混淆 | **本文** | 直接适用 |

那篇的链接：<https://steamcommunity.com/workshop/discussions/18446744073709551615/574930338696989328/?appid=3009140>
（2025-10-21 发布，标题含「减少创意工坊插件的重复依赖打包」）。

---

## 6. 维护须知

- **不要**把本文改成「我们的做法介绍」—— 它是上游意见的存档，改动原文转述要标注。
- 原文若被作者编辑/删除，本文的 §2 是当时的快照；发现内容变化时在 §1 表格里加一行「复核时间」。
- 新增任何「写死宿主标识符」的代码，评审时以 §3.1 的表格为准；表格里没有的类别，默认**不许写死**。
