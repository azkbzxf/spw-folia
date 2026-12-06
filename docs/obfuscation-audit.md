# 反混淆合规审计（对照 SPW 官方《插件开发建议》）

这份文档是**一次性的审计快照 + 待办清单**，不是常驻规范。规范在
[`workshop-guidance.md`](workshop-guidance.md)（原文存档 + 三条判据），本文只回答
「2026-12-06 这一天，仓库里有哪些地方没做到，以及后来修了哪些」。

> **取证口径**：审计时本机只有 **1.20.0** 镜像
> （`D:\app\steam\steamapps\common\Salt Player for Windows`，`app/ffmpeg-x64.dll` 是
> polyglot ZIP，44,291 个 class 条目）。凡涉及 1.19.x 的判断一律标**未确认**，不拿源码注释
> 当证据。行号以 `05affea` 之后的树为准，改动后可能偏移。

---

## 1. 结论

仓库已经正确吸收了文章的核心方法论（语义锚点 + `@Metadata` + 结构形状 + 缓存 + 不放大），
但有两条链仍靠写死的混淆标识符工作，其中**媒体 getter 就在主路径上、且宿主的
`@Metadata(d2)` 里明明带着 `id/title/artist/album` 却没被采用** —— 这是唯一
「文章点名的失效模式 + 元数据现成却未采用」的组合。

**计数：高 3 / 中 4 / 低 5（合计 12）**，本次修掉 2 条（M1、M4）。

| 严重度 | 条数 | 状态 |
| --- | --- | --- |
| 高 | 3 | 全部**待办**（H1 有前置依赖，见 §2.1） |
| 中 | 4 | **已修 2**（M1、M4），待办 2（M2、M3） |
| 低 | 5 | 待办（均为「可接受但应记账」级别） |

---

## 2. 违规清单

### H1（高，待办）媒体字段的混淆 getter 写死在主路径上

`FoliaPlaybackControls.kt` 的 `MEDIA_ID/MEDIA_TITLE/MEDIA_ARTIST/MEDIA_ALBUM` 写死为
`\u037F/\u0528/\u0529/\u052A`，在主路径上被 `requireMethod` 直接取用；取不到就抛，
`resolveQueueHandles` 整块失败。

加重情节：`PiscesMediaItem` 的 `@Metadata(d2)` 完整保留源级属性名
（`id`/`title`/`artist`/`album`/`albumArtist`/`path`），`HostMemberResolver` 也已有
`metadataPropertyOrder` 等原语 —— 队列状态类与队列元素类都走了元数据路径，**唯独这里绕开了**。

**兜底**：整个队列块包在 `runCatching` 里，失败只让队列渲染失效，播放控制不受影响。
**故障不放大，但功能整块消失**（队列面板空白）。

### 2.1 勘误：为什么 H1 不能照搬 `fieldAccessorsInOrder`（必读）

第一版审计把 `HostMemberResolver.fieldAccessorsInOrder` 列为**合规正面案例**，并建议用它
（靠「字段名 == getter 名」配对）去修 H1。**这个建议是错的**，实测推翻了它。

我在 1.20.0 归档上逐类解析 `Code` 属性里第一条 `getfield` 的
`Fieldref → NameAndType → name`，得到「getter 实际读的是哪个字段」：

| 类 | 字段表 | getter 实际读的字段 | 同名假设 |
| --- | --- | --- | --- |
| `androidx.compose.ui.ས`（队列状态） | `Ϳ Ԩ ԩ Ԫ ԫ Ԭ` | `Ϳ→Ϳ, Ԩ→Ԩ, ԩ→ԩ, Ԫ→Ԫ, ԫ→ԫ, Ԭ→Ԭ` | **成立**（6/6） |
| `androidx.compose.ui.Ɩ`（队列元素） | `Ϳ Ԩ` | `Ϳ→Ϳ, Ԩ→Ԩ` | **成立**（2/2） |
| `com.xuncorp.pisces.PiscesMediaItem` | `Ԩ ԩ Ԫ ԫ Ԭ ԭ` | `Ϳ→Ԩ, Ԩ→ԩ, ԩ→Ԫ, Ԫ→ԫ, ԫ→Ԭ, Ԭ→ԭ` | **不成立**（5/5 全错位） |

`PiscesMediaItem` 的 getter 名比字段名整体**偏移一位**（getter `Ϳ` 读字段 `Ԩ`），因为 `Ϳ` 号
先被那个 `public static final int` 常量占用了。于是 `fieldAccessorsInOrder` 在该类上按
`field.name == getter.name` 匹配会**一个都对不上、静默返回空列表**，调用方再退到
「按 `getDeclaredMethods` 顺序 zip」—— 那正是这条纪律要防的错配。

**所以 H1 的正确改法**：先补一个 `@Metadata(d1)` protobuf 解析器（`d2` 只给属性名 + 声明顺序，
**不给**「属性 → JVM 成员」映射），再按 `d1` 的逐条签名映射取 getter。这是独立任务，
**不应混进 issue #16 之类的小修里**。在那之前，H1 的混淆名常量必须保留，且应改名为
`MEDIA_*_FALLBACK` 并注明「仅最后兜底」——但**不要**用「按位置 zip」去替代它。

取证脚本：`.scratch/check_pairing.py`（改反射配对逻辑前先跑它）。

### H2（高，待办）以 `com.xuncorp.spc.core.queue` 包名做硬前置

`FoliaPlaybackControls.kt` 的 `QUEUE_STATE_CLASS` / `QUEUE_MODE_CLASS` / `QUEUE_PACKAGE` 拿
包名当检索键。**1.20.0 实测该包 0 个类**（`com/xuncorp/spc/` 下仍有 240 个类，只是搬走了），
而 `PlaybackQueueState` 这个**源名**并没有消失 —— 它仍在队列状态类的 `d2` 里。

即：被 R8 改掉的是包名这一层，代码却拿它当锚。当前有 `getPlaybackQueueState()` 泛型返回类型
作为主路径兜底（有效，真实宿主测试通过），所以**故障不放大**，但包名分支是死路。

### H3（高，待办）逐版本混淆名 profile 表先于结构发现运行

`HostTargets.PROFILES` / `PALETTE_PROFILES` 在 `quickLoad()` 里先于结构发现被尝试。
**减轻情节**：每次使用前都过 `validateMenu` 强校验，1.20.0 上三张 profile 全部
`validates=false`，不会误挂 hook。**问题在方向** —— 它让「改表」看起来像适配机制，
而 1.20 那次故障（builder 参数重排、`item$default` 5→10 参）根本改表改不出来。

### M1（中，**已修**）用 `declaredMethods` 顺序取队列模式枚举

旧实现 `stateClass.declaredMethods.firstOrNull { it.returnType.isEnum }` —— 方法表被打乱，
宿主一旦再加一个枚举型属性就会静默取错。1.20.0 上恰好只有一个 enum getter，**是侥幸唯一**。

**改法**：走 `HostMemberResolver.matchByType`（字段顺序优先）+ 要求 `size == 1`，不唯一返回
null 交给固定名兜底。回归测试 `FoliaPlaybackControlsTest` 的
`the queue mode enum is resolved uniquely and really is an enum`；负向对照已做（把唯一性判断
改成恒假 → 该测试立即失败）。

### M2（中，待办）调色板用「第二个颜色 getter」做位置角色分配

位置分配依赖 getter 顺序，与 M1 同源问题。

### M3（中，待办）dismiss 与内容色优先写死的混淆名

`HostMenuDiscovery.PALETTE_CONTENT_COLOR = "\u0528"`、`resolveDismiss` 优先已知混淆名。

### M4（中，**已修**）legacy `scan` 的 bridge 形状规则与自身注释矛盾，该兜底层实际不可用

同一文件里两套互相矛盾的 bridge 定义：`validateMenu` 用 `params.size >= 4` + 首参自指 +
尾部 `(int, Object)`，而 `scan` 的 `resolveParts` 用 `parameterTypes.size == 3` +
第 1/2 参为 `(Function0, Function2)` —— 后者是**接口方法**的形状，不是 `item$default` 的。
1.20.0 实测 `item$default` 是 **10 参**，`== 3` 必不成立。

后果不是抛错，而是这条兜底层**恒不命中**：`deepResolve` 把它当「结构发现的第二意见」，
它永远给不出第二意见，而失败日志只写 `could not locate the 更多 flyout`，看不出
「scan 是因为形状写错才没命中」。

**改法**：判据与 `validateMenu` 逐字一致；顺带删掉因此失去消费方的 `FUNCTION0`/`FUNCTION2` 常量。

### L1–L5（低，待办）

`SPW_VERSION="1.19.0"` 占位常量；`MIN_SUPPORTED` 版本比较当准入门；队列元素类固定名兜底；
调色板整条链已无消费方仍在维护；`salt-ui` 版本钉法（合规但有前提）。

---

## 3. 已经做对的地方

| # | 位置 | 做法 | 用的哪类稳定特征 |
| --- | --- | --- | --- |
| C1 | `HostMemberResolver.metadataPropertyOrder` + `KotlinMetadata.java` | 从 `@Metadata(d2)` 取源级属性名与声明顺序 | **Metadata** |
| C2 | `HostMemberResolver.fieldAccessorsInOrder` | 用「字段表顺序 + 字段名与 getter 名同型」配对，明确拒绝按 `getDeclaredMethods` 顺序 zip | **成员变量布局** —— ⚠️ 见 §2.1，同名假设**不是 R8 的保证**，在 `PiscesMediaItem` 上不成立 |
| C3 | `HostMenuDiscovery` 的 `APP_CONFIG` / `GET_DESKTOP_LYRICS` | 语义锚点：`AppConfig.getDesktopLyrics()` + `PopupMenuScope.item$default` 做类级交叉核对 | **语义（方法体做了什么）** |
| C4 | `HostBytecodeIndex` | 解析字节码以 `this_class` 为准，不信归档条目名 | **类实现的接口 / 引用关系** |
| C5 | `FoliaPlugin.appendFoliaItem` | `scope as? PopupMenuScope` 类型检查后走普通 Kotlin 调用，不做形状猜测 | **接口/类型存在性** |
| C6 | `FoliaPlaybackExtension.syncInitialPlaybackState` | `isPlaying()` 先探接口存在性再调用，失败保持默认态 | **接口方法存在性**（唯一被认可用版本号的场景） |

C3 的实测强度：1.20.0 全归档里同时引用 `AppConfig.getDesktopLyrics` 与
`PopupMenuScope.item$default` 的类**恰好 1 个**，builder 也恰好 1 个。

---

## 4. 稳定锚点白名单（R8 不会改名，可以写死）

| 名字 | 类别 | 依据 |
| --- | --- | --- |
| `com.xuncorp.voxzen.service.PlaybackController`（及其 `playOrPause`/`previous`/`next`/`seekTo`/`getPlaybackQueueState`） | 宿主业务类 | 名字由 Kotlin 属性名决定，1.19 → 1.20 实测未变 |
| `com.xuncorp.pisces.PiscesMediaItem` | 宿主业务类（跨模块 API） | 同上；**但它的成员名是混淆的**，只有类名稳定 |
| `com.xuncorp.voxzen.util.AppConfig.getDesktopLyrics()` | 宿主业务类 | 语义锚点，见 C3 |
| `com.moriafly.salt.ui.popup.PopupMenuScope` 及 `item$default` | 第三方库 | 库作者发布的名字，不在宿主 R8 范围 |
| `dev.nucleusframework.composenativetray.*` | 第三方库 | 同上 |
| `androidx.compose.*` | 第三方库 | 同上 |
| `com.xuncorp.spw.workshop.api.*` | 宿主**公开插件 API** | 契约面，不是混淆面 |

---

## 5. 如果宿主明天发 1.21 并重新混淆，哪些功能会先坏

按概率排序（**推论，非实测**）：

1. **队列面板的曲目信息**（H1）—— 媒体 getter 名漂移即空白，概率最高。
2. **队列渲染**（H2）—— 包名分支本已死，主路径靠泛型返回类型，若宿主改返回类型形状则整块失效。
3. **随机播放开关**（M1 已修）—— 修好后只在「出现第二个 enum getter」时退化为兜底。
4. **菜单项**（H3 + C3）—— 语义锚点扎实，**风险最低**；只有宿主不再读桌面歌词开关或换弹层实现才会坏。

---

## 6. 复跑方式

```bash
# 反射配对的真实性验证（改 HostMemberResolver 前必跑）
python .scratch/check_pairing.py

# 真实宿主上的解析回归（需要宿主 jar）
SPW_HOST_JAR="D:/app/steam/steamapps/common/Salt Player for Windows/app/ffmpeg-x64.dll" \
  ./gradlew test --tests "dev.spw.folia.HostMenuDiscoveryTest" \
                 --tests "dev.spw.folia.FoliaPlaybackControlsTest"
```

宿主 jar 是 polyglot ZIP（伪装成 `app/ffmpeg-x64.dll`），**路径必须传参**，不要写死。
