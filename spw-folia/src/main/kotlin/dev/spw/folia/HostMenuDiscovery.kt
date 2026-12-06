package dev.spw.folia

import java.io.File

/**
 * Structural discovery of the SPW "更多" flyout entry points from host **bytecode**.
 *
 * Why this file exists
 * --------------------
 * Every SPW release runs the host through R8 again, which renames the whole
 * `PlayerMoreMenuFlyout` facade (`androidx.compose.ui.<greek letter>`), its four-item helper and
 * the `MenuFlyoutScope` / `PopupState` interfaces. Up to v0.4.4 the plugin carried hardcoded
 * per-version name profiles in [HostTargets] and refused unknown builds, so a rename broke the
 * `Folia` entry until a profile was hand-written. This module replaces that with a *structural*
 * walk over the host's call graph ([HostBytecodeIndex]): every step pins down one role by its
 * shape (parameter lists, a self-referential Kotlin default-argument bridge, call sites of
 * Compose entry points) and never by an obfuscated name.
 *
 * Discipline (inherited from SPW-Lyrics' `HostPlayerMenuDiscovery`)
 * ---------------------------------------------------------------
 *  * each step must resolve to exactly **one** candidate; anything else throws
 *    `IllegalStateException` with the role name and the candidate count. No best-effort picks:
 *    invoking the wrong method in the host would corrupt the flyout silently.
 *  * class names handed to callers are **binary dotted** names (`androidx.compose.ui.ɦ`) while the
 *    index speaks JVM **internal** names (`androidx/compose/ui/ɦ`); the conversion happens once,
 *    here, because v0.4.4 shipped the raw internal form and every `Class.forName` failed.
 *  * optional decorations (palette colour, native label renderer) degrade to `null`; the flyout
 *    entry itself is the only hard requirement.
 *
 * Verified on SPW 1.19.3 (`app/ffmpeg-x64.dll`, 2026-10-30): the six required roles resolve
 * uniquely and reproduce the hand-verified names in [HostTargets.PROFILES] — menu facade
 * `androidx.compose.ui.ɦ` (U+0266), helper `Ϳ` (U+037F), scope `त` (U+0924), bridge `Ϳ`,
 * popup state `ל` (U+05DC), dismiss `ԩ` (U+0529).
 */
internal object HostMenuDiscovery {

    /** Everything needed to append one item to the live flyout on this host build. */
    data class MenuTarget(
        /** Binary dotted name of the Compose file facade that owns the four-item helper. */
        val menuClass: String,
        /** Name of the static helper that appends the host's own items. */
        val addItemsMethod: String,
        /** Parameter types in order, as reflection-style binary names (used by `hookMethod`). */
        val addItemsParams: List<String>,
        /** Binary dotted name of the `MenuFlyoutScope` interface. */
        val scopeClass: String,
        /** Static Kotlin default-argument bridge `item(onClick, content)` on [scopeClass]. */
        val scopeBridge: String,
        /** Binary dotted name of the popup state type, when it could be resolved. */
        val popupStateClass: String?,
        /** `dismiss()` name on the popup state; closes the flyout after a click. */
        val popupDismiss: String?,
        /** Index of [scopeClass] inside [addItemsParams] — the hook reads its callback argument. */
        val scopeParameter: Int,
        /** Index of [popupStateClass] inside [addItemsParams]. */
        val popupParameter: Int,
        /** Optional host-native label renderer, reused so Folia items match host styling. */
        val labelMethod: String? = null,
        /** Where this target came from, for the plugin log (`scan`). */
        val origin: String = "scan",
    ) {
        /** `Track, PiscesMediaItem, …` — log-friendly signature without package prefixes. */
        val shortSignature: String
            get() = addItemsParams.joinToString(", ") { it.substringAfterLast('.') }
    }

    /** `PaletteAccessor(Composer)` → palette object → `colorMethod(): Color(long)`. */
    data class PaletteTarget(
        val accessorClass: String,
        val accessorMethod: String,
        val paletteClass: String,
        val colorMethod: String,
        val origin: String = "scan",
    )

    /**
     * Result of one discovery pass. [menu] is mandatory; [palette] and the per-role
     * [diagnostics] lines are informational (a host build may legitimately drop them).
     *
     * [candidateCounts] records how many candidates each role matched on this host build
     * (`owner`, `popup`, `entry`, `popupState`, `itemBridge`, `builder`, `scopeParameter`,
     * `popupParameter`, `dismiss`, `label`, `palette`). On the success path every required role is
     * `1`; the map is meant for cache files and support logs, so a future build that starts
     * drifting can be diagnosed without re-running the scan. Roles that were never reached (because
     * an earlier step threw) are simply absent.
     */
    data class Discovery(
        val menu: MenuTarget,
        val palette: PaletteTarget?,
        val diagnostics: List<String> = emptyList(),
        val candidateCounts: Map<String, Int> = emptyMap(),
    )

    // ------------------------------------------------------------------- shapes ----

    /** Host service that only the "更多" flyout facade tears down. */
    private const val PLAYBACK_CONTROLLER = "com/xuncorp/voxzen/service/PlaybackController"
    private const val RELEASE_AUDIO_ENGINE = "releaseAudioEngine"

    /** `BlurPopupMenu(...)` call site inside the flyout entry composable. */
    private const val POPUP_CALL =
        "(Lkotlin/jvm/functions/Function0;Lkotlin/jvm/functions/Function2;" +
            "Lkotlin/jvm/functions/Function1;Landroidx/compose/runtime/Composer;II)V"

    /** Host-native flyout row (`TextLabel`-style composable) — reused for our own item. */
    private const val LABEL_CALL =
        "(Ljava/lang/String;Landroidx/compose/ui/Modifier;Lkotlin/jvm/functions/Function2;" +
            "ZLandroidx/compose/runtime/Composer;II)V"

    private const val COMPOSER = "Landroidx/compose/runtime/Composer;"
    private const val FUNCTION0 = "Lkotlin/jvm/functions/Function0;"
    private const val FUNCTION2 = "Lkotlin/jvm/functions/Function2;"
    private const val UNIT = "Lkotlin/Unit;"
    private const val MUTABLE_STATE = "Landroidx/compose/runtime/MutableState;"

    // Anchors that R8 cannot rename: host data/navigation types and Compose runtime types.
    private const val TRACK = "Lcom/xuncorp/voxzen/data/entity/Track;"
    private const val MEDIA_ITEM = "Lcom/xuncorp/pisces/PiscesMediaItem;"
    private const val NAVIGATOR = "Lcom/xuncorp/voxzen/ui/navigation/Navigator;"
    private const val STATE = "Landroidx/compose/runtime/State;"

    /** `ACC_STATIC` from the JVM class-file access flags. */
    private const val ACC_STATIC = 0x0008

    /** Palette content colour getter (`Ԩ`, U+0528) in the 1.19.x palettes. */
    private const val PALETTE_CONTENT_COLOR = "\u0528"

    private const val PALETTE_ACCESSOR_PREFIX = "(Landroidx/compose/runtime/Composer;)Landroidx/compose/ui/"

    /* ---------------------------------------------------------------------------------------
     * 语义锚点（SPW-Lyrics 的做法）
     *
     * 上面那些 `TRACK` / `MEDIA_ITEM` / `NAVIGATOR` / `STATE` / `POPUP_CALL` 都是**形状锚点**：
     * 它们描述「参数长什么样」。宿主每次重构（1.20 把 builder 从 8 参数改成 scope-at-end、
     * 把 `BlurPopupMenu` 换成 `PopupActionMenu-XcdEroU`、给 `item` 加三个参数）都会让形状变掉，
     * 于是同一处逻辑在 1.19 能用、1.20 就 0 命中。过去两个版本我们一直在「改常量」，那是
     * 治标：下一次重构还会坏。
     *
     * 下面这组是**语义锚点**：它们描述「这个方法体里做了什么事」，而行为是产品的语义，不是
     * 编译产物的形状。上游重构重排参数、改 Compose 签名、重新混淆类名，都不会让「读桌面歌词
     * 开关」这件事消失。
     *
     * 顺序即优先级：先用最稳的语义锚点定位 builder 被**谁**调用，再用 scope bridge 的形状在
     * 那个方法体里认出 scope 类型。形状只用于「在已知调用者里挑出那一个 bridge」，不再用于
     * 「这个类是不是菜单」。
     * ------------------------------------------------------------------------------------- */

    /**
     * 宿主「桌面歌词开关」的读取点：`com.xuncorp.voxzen.util.AppConfig.getDesktopLyrics()`。
     *
     * 为什么这个比形状锚点稳：
     *  - `AppConfig` 是宿主**跨版本未混淆**的业务类（1.19.x / 1.20.0 实测同名），它的 getter
     *    名字由 Kotlin 属性名决定，上游只要还叫「桌面歌词」就不会改；
     *  - 「更多」弹层里那一行「桌面歌词」checkbox 必须读这个值来决定勾选态 —— 这是**功能语义**，
     *    不是实现细节。SPW-Lyrics 正是用它定位到 `PlayerMoreMenuFlyout` 的 builder。
     *
     * 它是**首选**锚点；拿不到时退回形状锚点（老宿主 / 未来改了属性名）。
     */
    private const val APP_CONFIG = "com/xuncorp/voxzen/util/AppConfig"
    private const val GET_DESKTOP_LYRICS = "getDesktopLyrics"

    /**
     * 菜单 scope 接口的**未混淆**二进制名。
     *
     * 这是这套语义锚点里唯一一个「类名」常量，而且它跟混淆名相反 —— `com.moriafly.salt.ui.popup.PopupMenuScope`
     * 是 Salt UI 的公开 UI 库类型（1.19.x / 1.20.0 实测都叫这个），上游从来没有混淆它。用它做
     * **类级预筛**（只读字符串判断「这个类碰没碰 scope」），具体方法仍然按结构挑。
     */
    private const val POPUP_MENU_SCOPE_NAME = "com/moriafly/salt/ui/popup/PopupMenuScope"

    /** Kotlin 给带默认值的接口方法生成的桥名；`PopupMenuScope.item$default` 的具体名字。 */
    private const val ITEM_DEFAULT = "item\$default"

    // -------------------------------------------------------------------- entry ----

    /**
     * Resolves the flyout targets from an already built [HostBytecodeIndex.Index].
     *
     * Throws [IllegalStateException] when any **required** role is ambiguous or missing; returns
     * [Discovery] with `palette = null` when only the optional colour palette cannot be pinned
     * down (the caller falls back to its own constants).
     */
    fun discover(index: HostBytecodeIndex.Index): Discovery {
        val diagnostics = ArrayList<String>(8)
        val counts = LinkedHashMap<String, Int>(12)
        val menu = discoverMenu(index, diagnostics, counts)
        val palette = discoverPalette(index, diagnostics, counts)
        return Discovery(menu, palette, diagnostics.toList(), counts.toMap())
    }

    /** Convenience overload: reads the host code source and discovers in one call. */
    fun discover(host: Class<*>): Discovery = discover(HostBytecodeIndex.read(host))

    /** Convenience overload for an extracted host image (`ffmpeg-x64.dll` / jar / class dir). */
    fun discover(source: File): Discovery = discover(HostBytecodeIndex.read(source))

    // --------------------------------------------------------------------- menu ----

    private fun discoverMenu(
        index: HostBytecodeIndex.Index,
        diagnostics: MutableList<String>,
        counts: MutableMap<String, Int>,
    ): MenuTarget {
        // 1. The facade class that owns the flyout.
        //
        //    **语义锚点，但必须两个条件同时成立**：类里既有「读桌面歌词开关」的方法，又有
        //    「调 item bridge」的方法。单用 `getDesktopLyrics` 不够 —— 实测 1.20 有 **8 个类**
        //    引用它（桌面歌词窗口、热键处理、若干 Compose 文件），只按它挑会选中不含菜单的那一个
        //    （第一版就是这么写的：`owner=1` 命中了 `com/xuncorp/voxzen/desktop/Ԩ`，随后
        //    `itemBridge=0`）。
        //
        //    加 `item$default` 这个词做**类级**预筛（只读字符串，不做结构判定）：它把候选从 8 个
        //    收敛到真正在画弹层的那一个类。之后的步骤仍然按结构挑具体方法。
        //
        //    兜底（老宿主）：`PlaybackController.releaseAudioEngine` 的调用方。
        val ownerBodiesAll = index.methods().toList()
        val semanticOwners = ownerBodiesAll.asSequence()
            .filter { body ->
                body.calls.any { call ->
                    call.owner == APP_CONFIG && call.name == GET_DESKTOP_LYRICS
                } || body.calls.any { call ->
                    call.owner == POPUP_MENU_SCOPE_NAME && call.name == ITEM_DEFAULT
                }
            }
            .map { it.method.owner }
            .distinct()
            .toList()

        /* 类级交叉核对：只有「既读桌面歌词、又调 item bridge」的类才是菜单 facade。用一次
         * 逐类扫描拿到这两个事实，避免把 `semanticOwners` 的并集当成候选（那是 8 个类）。 */
        val bothCalls = LinkedHashMap<String, Pair<Boolean, Boolean>>()
        for (body in ownerBodiesAll) {
            val owner = body.method.owner
            val existing = bothCalls[owner] ?: (false to false)
            var desktopLyrics = existing.first
            var itemBridge = existing.second
            for (call in body.calls) {
                if (call.owner == APP_CONFIG && call.name == GET_DESKTOP_LYRICS) desktopLyrics = true
                if (call.owner == POPUP_MENU_SCOPE_NAME && call.name == ITEM_DEFAULT) itemBridge = true
            }
            bothCalls[owner] = desktopLyrics to itemBridge
        }
        val menuFacades = bothCalls.filter { (_, flags) -> flags.first && flags.second }.keys.toList()

        val owner = if (menuFacades.size == 1) {
            diagnostics += "菜单 facade 类定位 = 语义锚点（桌面歌词开关 + item bridge 同在一个类）"
            menuFacades.single()
        } else {
            diagnostics +=
                "菜单 facade 类定位 = 形状兜底（语义候选 ${menuFacades.size} 个：$menuFacades）"
            unique(
                ownerBodiesAll.asSequence()
                    .filter { body ->
                        body.calls.any { it.owner == PLAYBACK_CONTROLLER && it.name == RELEASE_AUDIO_ENGINE }
                    }
                    .map { it.method.owner }
                    .distinct()
                    .toList(),
                "播放器菜单 facade 类",
                "owner",
                counts,
            )
        }
        diagnostics += "菜单 facade 类 = ${codepoints(owner)}"

        val ownerBodies = index.methods().filter { it.method.owner == owner }

        // 2–4. The popup composable call site → the method that opens it → the popup state type.
        //
        //    **从 1.20 起这一段整体是「可选」的**（issue：升级到 SPW 1.20 后「更多」里没有 Folia）。
        //    1.19.x 的弹窗调用是 `BlurPopupMenu(Function0, Function2, Function1, Composer, II)V`，
        //    而 1.20 换成了 `PopupActionMenu-XcdEroU(...)` —— Compose 把 inline/composable 的名字
        //    mangle 成带 `-<hash>` 后缀的形态，签名也完全不同，写死的 POPUP_CALL 因此 0 命中。
        //    以前这三步是硬前置，一步失败整条链就断，于是 1.20 上连后面的 builder 都跑不到。
        //
        //    现在：能认出来就沿用（拿到 popupState 给 popupParameter / dismiss 用），认不出就跳过，
        //    **不再阻断**。菜单项本身只需要 scope + item bridge + builder，这三样在 1.19 和 1.20
        //    上是同一套结构。
        val popup = runCatching {
            unique(
                ownerBodies.flatMap { it.calls }.filter { it.descriptor == POPUP_CALL }.distinct(),
                "弹出菜单调用点",
                "popup",
                counts,
            )
        }.getOrNull()
        val entry = popup?.let {
            runCatching {
                unique(ownerBodies.filter { body -> body.calls.contains(it) }, "菜单入口方法", "entry", counts)
            }.getOrNull()
        }
        val popupStateType = entry?.let {
            runCatching {
                unique(
                    parameterDescriptors(it.method.descriptor).orEmpty()
                        .filter { descriptor -> descriptor.startsWith("L") && descriptor != COMPOSER },
                    "弹出菜单状态类型",
                    "popupState",
                    counts,
                )
            }.getOrNull()
        }
        if (popup != null && popupStateType != null) {
            diagnostics += "弹出菜单调用点 = ${codepoints(popup.owner)}.${codepoints(popup.name)}"
            diagnostics += "菜单入口方法 = ${codepoints(entry.method.name)}${codepoints(entry.method.descriptor)}"
            diagnostics += "弹出菜单状态类型 = ${codepoints(popupStateType)}"
        } else {
            diagnostics += "弹出菜单调用点 = 未识别（1.20 的 PopupActionMenu 签名，按可选跳过）"
        }

        // 5. The Kotlin default-argument bridge on the menu scope: static, receiver first, and it
        //    ends with Kotlin's `(int, Object)` default-argument tail. Its owner is the scope
        //    interface itself — that is how the scope class is found.
        //
        //    **1.20 起不能按参数个数认**：1.19 的 `item$default` 是
        //    `(scope, Function0, Function2, int, Object)` = 5 个参数，1.20 的 `item` 多了 Modifier /
        //    两个 Function2 / 两个 boolean，`item$default` 变成 10 个
        //    `(scope, Function2, Function0, Modifier, Function2, Function2, boolean, boolean, int, Object)`。
        //    旧规则「恰好 3 个参数」在 1.19 上指的是**接口方法本身**，而 1.20 的接口方法是 7 个业务
        //    参数 —— 两边对不上，于是 `itemBridge=0`，整条菜单链断在这里。
        //
        //    新规则只看形态，不看个数，1.19 / 1.20 都命中：
        //      · static，返回 void；
        //      · 第一个参数是 return 自己的 owner（Kotlin 的 receiver 形参）；
        //      · 第二个参数是 `Function2`、第三个是 `Function0` —— 即 `item(content, onClick, …)`。
        //        **这一条不可省**：`toggleItem$default` 的第二个参数是 `Function2`、第三个是 `Z`
        //        （初始选中态），`submenu$default` 的是 `Function2, Modifier`。只有 `item` 的第三位
        //        是 Function0。少这一条会同时命中三个 bridge（实测 1.20 的 builder 三者都调），
        //        `unique` 就会报「3 个候选」。
        //
        //        ⚠️ 别按「第二位是 Function0」写：`item` 的参数序是 **content 在前、onClick 在后**
        //        （`item(content: Function2, onClick: Function0, …)`），第一版写成 Function0 在前，
        //        结果 0 命中。
        //      · 末尾恰好是 `(int, Object)` —— Kotlin 给带默认值的方法生成的默认参数尾部。
        val itemBridge = unique(
            ownerBodies.flatMap { it.calls }
                .filter { call ->
                    val params = parameterDescriptors(call.descriptor)
                    params != null && params.size >= 4 &&
                        params[0] == "L${call.owner};" &&
                        params[1] == FUNCTION2 &&
                        params[2] == FUNCTION0 &&
                        params[params.size - 1] == "Ljava/lang/Object;" &&
                        params[params.size - 2] == "I" &&
                        returnDescriptor(call.descriptor) == "V"
                }
                .distinct(),
            "菜单项 bridge 方法",
            "itemBridge",
            counts,
        )
        val scopeClass = itemBridge.owner
        diagnostics += "菜单项 bridge 方法 = ${codepoints(scopeClass)}.${codepoints(itemBridge.name)}"

        // 6. The ordinary (non-composable) builder that appends the host's items.
        //
        //    **这一处的定位方式已经改成「语义优先、形状兜底」**（更像 SPW-Lyrics 的
        //    `HostPlayerMenuDiscovery`）。过去这里是纯形状规则（「参数里必须有 Track / MediaItem /
        //    Navigator / State / scope，外加 popupState」），每换一版宿主就得改常量：1.20 把
        //    builder 的参数表重排成 `(Track, PiscesMediaItem, Navigator, Clipboard,
        //    PlaybackLyricsContent, String, State, PopupMenuScope)` 并**去掉了 popup state**，
        //    同一段逻辑立刻 0 命中 —— 那就是「升级到 1.20 后「更多」里没有 Folia」。
        //
        //    新规则分两级，只保留「同一个方法体里既读了桌面歌词开关、又调了 item bridge」这一条
        //    语义判据；参数形状只用于挑选一流的兜底：
        //
        //    ① **语义锚点（首选）**：方法体里出现 `AppConfig.getDesktopLyrics()` —— 弹层里
        //       「桌面歌词」那一行的勾选态来源，是功能语义而非编译产物形状。上游重排参数、
        //       改 Compose 签名、重新混淆类名都不会让它消失。
        //    ② **形状兜底**：老宿主 / 将来改了属性名时，退回「静态 + 返回 Unit + 调 item bridge
        //       + 有 scope 参数」，并要求唯一命中。
        //
        //    两级都**必须唯一**：`unique` 在不唯一时报错，绝不 best-effort 挑一个（挑错的后果是
        //    往错误的调用上挂 hook，症状比不出现更难查）。
        val semanticBuilders = ownerBodies.filter { body ->
            (body.flags and ACC_STATIC) != 0 &&
                returnDescriptor(body.method.descriptor) == UNIT &&
                body.calls.contains(itemBridge) &&
                body.calls.any { call ->
                    call.owner == APP_CONFIG && call.name == GET_DESKTOP_LYRICS &&
                        call.descriptor == "()Z"
                }
        }.map { it.method }

        val builder = if (semanticBuilders.isNotEmpty()) {
            diagnostics += "普通菜单 builder 定位 = 语义锚点（AppConfig.getDesktopLyrics）"
            unique(semanticBuilders, "普通菜单 builder 方法", "builder", counts)
        } else {
            diagnostics += "普通菜单 builder 定位 = 形状兜底（未命中语义锚点）"
            val baseAnchors = listOf(TRACK, MEDIA_ITEM, NAVIGATOR, STATE, "L$scopeClass;")
            fun builderCandidates(anchors: List<String>) = ownerBodies.filter { body ->
                (body.flags and ACC_STATIC) != 0 &&
                    returnDescriptor(body.method.descriptor) == UNIT &&
                    body.calls.contains(itemBridge) &&
                    body.method.descriptor.let { descriptor ->
                        val params = parameterDescriptors(descriptor)
                        params != null &&
                            params.none { it == COMPOSER } &&
                            anchors.all { anchor -> params.contains(anchor) }
                    }
            }.map { it.method }
            val strict = builderCandidates(baseAnchors + listOfNotNull(popupStateType))
            val relaxed = if (strict.isNotEmpty()) strict else builderCandidates(baseAnchors)
            unique(relaxed, "普通菜单 builder 方法", "builder", counts)
        }
        diagnostics += "普通菜单 builder 方法 = ${codepoints(builder.name)}${codepoints(builder.descriptor)}"

        // 7. Callback parameter indices, so the hook can pull the scope and popup state out of args.
        //
        //    `scopeParameter` is mandatory (the hook needs the scope object out of the argument array).
        //    `popupParameter` is **optional from 1.20 on**: that builder no longer takes the popup
        //    state at all (see step 6), so requiring it would fail on every 1.20 build. `-1` means
        //    「this build has no popup argument」; the hook must not touch it then. Closing the flyout
        //    after a click falls back to the scope's own dismiss, which the builder calls anyway.
        val builderParams = parameterDescriptors(builder.descriptor)
            ?: throw IllegalStateException("普通菜单 builder 方法 descriptor 无法解析：${builder.descriptor}")
        val scopeParameter = unique(
            builderParams.indices.filter { builderParams[it] == "L$scopeClass;" },
            "菜单 builder 的 scope 参数下标",
            "scopeParameter",
            counts,
        )
        val popupParameter = builderParams.indices
            .filter { builderParams[it] == popupStateType }
            .takeIf { it.size == 1 }
            ?.single()
            ?: run {
                diagnostics += "菜单 builder 的 popup 参数下标 = 无（1.20 起 builder 不再接收 popup state）"
                -1
            }

        // 8. `dismiss()`: called from the facade's one-argument popup-state helper, no args, void.
        //    Optional for the same reason as steps 2–4: with no popup state there is nothing to look
        //    it up through. `null` = 「this build has no dismiss to call」; the hook then relies on
        //    the scope's own close (the builder already wires `onClick` → dismiss internally).
        val dismiss = popupStateType?.let { stateType ->
            runCatching {
                unique(
                    ownerBodies.filter { body ->
                        val params = parameterDescriptors(body.method.descriptor)
                        params != null && params.size == 1 && params[0] == stateType &&
                            returnDescriptor(body.method.descriptor) == UNIT
                    }.flatMap { it.calls }
                        .filter { it.owner == internalName(stateType) && it.descriptor == "()V" }
                        .distinct(),
                    "弹出菜单关闭方法",
                    "dismiss",
                    counts,
                ).name
            }.getOrNull()
        }
        diagnostics += "弹出菜单关闭方法 = ${dismiss?.let(::codepoints) ?: "无（按可选跳过）"}"

        // 9. Optional: the host's own row renderer, reused so Folia's item looks native.
        val label = runCatching {
            unique(
                ownerBodies.flatMap { it.calls }.filter { it.descriptor == LABEL_CALL }.distinct(),
                "菜单项 label 渲染方法",
                "label",
                counts,
            ).name
        }.getOrElse { failure ->
            diagnostics += "菜单项 label 渲染方法未解析（降级为 null）：${failure.message}"
            null
        }
        label?.let { diagnostics += "菜单项 label 渲染方法 = ${codepoints(it)}" }

        return MenuTarget(
            menuClass = dotted(owner),
            addItemsMethod = builder.name,
            addItemsParams = builderParams.map { binaryName(it) },
            scopeClass = dotted(scopeClass),
            scopeBridge = itemBridge.name,
            // `popupStateType` is a *descriptor* (`Landroidx/compose/ui/ל;`); every consumer of
            // `popupStateClass` (Class.forName, the dismiss lookup, the cache file) needs the
            // binary dotted name, so strip the L…; wrapper first. v0.4.4 shipped a raw descriptor
            // here in the scan path, which made every reflective lookup fail.
            popupStateClass = popupStateType?.let { internalName(it)?.let(::dotted) },
            popupDismiss = dismiss,
            scopeParameter = scopeParameter,
            popupParameter = popupParameter,
            labelMethod = label,
            origin = "scan",
        )
    }

    // ------------------------------------------------------------------ palette ----

    /**
     * The flyout's content colour palette: a `@Composable` accessor returning a palette object
     * whose every colour is a `MutableState<Long>` (background first, content second in
     * constructor order — 1.19.x names the content getter `Ԩ`, U+0528).
     *
     * Optional: returns `null` (with a diagnostic) instead of failing the whole discovery.
     */
    private fun discoverPalette(
        index: HostBytecodeIndex.Index,
        diagnostics: MutableList<String>,
        counts: MutableMap<String, Int>,
    ): PaletteTarget? {
        val hits = ArrayList<PaletteTarget>(4)
        for (accessor in index.methods()) {
            if ((accessor.flags and ACC_STATIC) == 0) continue
            val descriptor = accessor.method.descriptor
            if (!descriptor.startsWith(PALETTE_ACCESSOR_PREFIX) || !descriptor.endsWith(";")) continue
            val palette = internalName(returnDescriptor(descriptor) ?: continue) ?: continue

            // A palette keeps one MutableState per colour and exposes one `()J` getter per colour.
            val stateFields = index.type(palette)?.fields?.count { it.descriptor == MUTABLE_STATE } ?: 0
            if (stateFields < 5) continue
            val getters = index.methods().filter { body ->
                body.method.owner == palette && body.method.descriptor == "()J" &&
                    (body.flags and ACC_STATIC) == 0
            }
            if (getters.size < 5) continue

            // Content colour: the known getter when the build still names it, else the second
            // colour getter (constructor order: background first, content second).
            val content = getters.firstOrNull { it.method.name == PALETTE_CONTENT_COLOR }
                ?: getters.getOrNull(1) ?: continue
            hits += PaletteTarget(
                accessorClass = dotted(accessor.method.owner),
                accessorMethod = accessor.method.name,
                paletteClass = dotted(palette),
                colorMethod = content.method.name,
                origin = "scan",
            )
        }

        val distinct = hits.distinct()
        counts["palette"] = distinct.size
        if (distinct.size != 1) {
            diagnostics += "调色板候选不唯一（${distinct.size} 个），降级为 null：" +
                distinct.joinToString { "${codepoints(it.accessorClass)}.${codepoints(it.accessorMethod)}" }
            return null
        }
        val palette = distinct.single()
        diagnostics += "调色板 = ${codepoints(palette.paletteClass)}.${codepoints(palette.colorMethod)}() " +
            "via ${codepoints(palette.accessorClass)}.${codepoints(palette.accessorMethod)}"
        return palette
    }

    // -------------------------------------------------------------- descriptors ----

    /** Splits a method descriptor into its parameter descriptors; `null` when malformed. */
    private fun parameterDescriptors(descriptor: String): List<String>? {
        if (!descriptor.startsWith("(")) return null
        val out = ArrayList<String>(8)
        var i = 1
        while (i < descriptor.length) {
            when (val c = descriptor[i]) {
                ')' -> return if (i + 1 < descriptor.length) out else null
                'L' -> {
                    val end = descriptor.indexOf(';', i)
                    if (end < 0) return null
                    out += descriptor.substring(i, end + 1)
                    i = end + 1
                }
                '[' -> {
                    val start = i
                    while (i < descriptor.length && descriptor[i] == '[') i++
                    if (i >= descriptor.length) return null
                    if (descriptor[i] == 'L') {
                        val end = descriptor.indexOf(';', i)
                        if (end < 0) return null
                        out += descriptor.substring(start, end + 1)
                        i = end + 1
                    } else {
                        out += descriptor.substring(start, i + 1)
                        i++
                    }
                }
                'Z', 'B', 'C', 'S', 'I', 'J', 'F', 'D' -> {
                    out += c.toString()
                    i++
                }
                else -> return null
            }
        }
        return null // missing ')'
    }

    /** Return descriptor (`V`, `L…;`, `[…`); `null` when malformed. */
    private fun returnDescriptor(descriptor: String): String? {
        val close = descriptor.indexOf(')')
        if (close < 0 || close + 1 >= descriptor.length) return null
        return descriptor.substring(close + 1)
    }

    /** `Landroidx/compose/ui/ɦ;` → `androidx/compose/ui/ɦ`. */
    private fun internalName(descriptor: String): String? =
        if (descriptor.startsWith("L") && descriptor.endsWith(";")) {
            descriptor.substring(1, descriptor.length - 1)
        } else {
            null
        }

    /** Internal name (`a/b/C`) → binary dotted name (`a.b.C`) for `Class.forName`. */
    private fun dotted(internalName: String): String = internalName.replace('/', '.')

    /**
     * Descriptor → reflection-style binary name, matching `Class.getName()` (what the host's
     * `hookMethod` matches on): `L…;` dotted, arrays kept in `[…` form, primitives spelled out.
     */
    private fun binaryName(descriptor: String): String {
        if (descriptor.startsWith("L") && descriptor.endsWith(";")) {
            return dotted(descriptor.substring(1, descriptor.length - 1))
        }
        if (descriptor.startsWith("[")) return "[" + binaryName(descriptor.substring(1))
        return when (descriptor) {
            "Z" -> "boolean"
            "B" -> "byte"
            "C" -> "char"
            "S" -> "short"
            "I" -> "int"
            "J" -> "long"
            "F" -> "float"
            "D" -> "double"
            "V" -> "void"
            else -> descriptor
        }
    }

    // ------------------------------------------------------------------- utils ----

    /**
     * Renders a name with every non-ASCII code point as `U+XXXX`, so obfuscated host names survive
     * log files, copy-paste and terminal fonts (the flyout names are Greek/Hebrew/Armenian letters).
     */
    fun codepoints(name: String): String = buildString {
        for (c in name) {
            if (c.code < 0x80) append(c) else append("U+%04X".format(c.code))
        }
    }

    /**
     * Exactly one candidate or a hard failure naming the role and the count.
     *
     * [counts] is recorded before the check so the caller's diagnostics keep the per-role census
     * even on the failure path (the thrown message alone cannot carry the whole chain).
     */
    private fun <T> unique(candidates: List<T>, role: String, key: String, counts: MutableMap<String, Int>): T {
        counts[key] = candidates.size
        if (candidates.size != 1) {
            throw IllegalStateException(
                "$role：期望唯一命中，实际 ${candidates.size} 个（候选统计：${counts.entries.joinToString(", ") { "${it.key}=${it.value}" }}）",
            )
        }
        return candidates.single()
    }
}
