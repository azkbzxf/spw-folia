@file:OptIn(UnstableSpwWorkshopApi::class, com.moriafly.salt.ui.UnstableSaltUiApi::class)
@file:Suppress("unused")

package dev.spw.folia

import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import com.moriafly.salt.ui.popup.PopupMenuScope
import com.xuncorp.spw.workshop.api.ActionShortcut
import com.xuncorp.spw.workshop.api.PluginContext
import com.xuncorp.spw.workshop.api.PluginPermission
import com.xuncorp.spw.workshop.api.SpwPlugin
import com.xuncorp.spw.workshop.api.UnstableSpwWorkshopApi
import com.xuncorp.spw.workshop.api.WorkshopApi
import com.xuncorp.spw.workshop.api.hook.HookHandle
import com.xuncorp.spw.workshop.api.hook.MethodHook
import com.xuncorp.spw.workshop.api.hook.MethodHookParam
import java.awt.Color
import java.awt.Toolkit
import java.awt.event.KeyEvent
import java.awt.event.WindowAdapter
import java.awt.event.WindowEvent
import java.io.File
import java.lang.reflect.Field
import java.lang.reflect.Method
import java.time.LocalDateTime
import java.util.Collections
import java.util.WeakHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import javax.swing.JComponent
import javax.swing.JFileChooser
import javax.swing.JFrame
import javax.swing.JLabel
import javax.swing.KeyStroke
import javax.swing.SwingConstants
import javax.swing.SwingUtilities
import javax.swing.filechooser.FileNameExtensionFilter

/**
 * spw-folia workshop plugin.
 *
 * Adds a "Folia" entry to the SPW 更多 (more) flyout of the mini-player bar and opens the real
 * Folia fullscreen visualizer when it is clicked: the plugin spawns the native helper
 * `spw-folia-host.exe` (C# + WebView2, ships Folia's production web bundle) and drives it over
 * the protocol-v1 JSON-lines bridge in [FoliaHostBridge].
 *
 * Why hookMethod instead of appendContent (SPW 1.19.0, R8-obfuscated host build):
 *  - appendContent needs a *parameter name* of the target call, resolved from Kotlin
 *    @Metadata + MethodParameters. In this host build R8 renamed the JVM methods while
 *    @Metadata JvmMethodSignature keeps the original names, and no MethodParameters
 *    attribute is emitted, so the host hook engine cannot associate metadata parameter
 *    names with the real JVM method -> "UI call missing or ambiguous (0 calls)".
 *  - hookMethod only needs className + JVM method name + full JVM parameter type list.
 *    We hook the non-composable helper that adds the four host menu items and append
 *    our item to the MenuFlyoutScope after it returns.
 *
 * Host targets are resolved at runtime by [HostTargets] instead of being pinned to one build:
 * SPW is R8-obfuscated, so 1.19.1/1.19.2 renamed every class and method we touch (the 1.19.0
 * pair `ē`/`ন`/`Ⴈ` became `घ`/`Ը`/`ะ`). Known builds are matched by a validated profile, unknown
 * ones by a structural classpath scan, and the outcome is cached per host version.
 */
class FoliaPlugin(
    pluginContext: PluginContext
) : SpwPlugin(pluginContext) {

    private var methodHook: HookHandle? = null

    /**
     * 「更多」菜单之外的第二条入口：SPW 主窗口顶栏的「Folia 模式」按钮
     * （`afterComposable` 挂在宿主顶栏 caption 按钮的调用点之后，见 [FoliaTopBarEntry]）。
     *
     * 与 [methodHook] 完全独立：任一入口定位/注册失败只影响自己，不影响另一个。
     */
    private var topBarHook: HookHandle? = null

    /**
     * v0.3.2: the user-editable shortcut that opens/closes the visualizer. Registered through the
     * host's [com.xuncorp.spw.workshop.api.KeyBindingManager], so SPW's own 快捷键 settings own the
     * key combination (in-app by default, global when the user enables it there).
     */
    private var toggleShortcut: AutoCloseable? = null

    /**
     * Tray (minimised-icon) right-click entry, in the same section as 桌面歌词.
     *
     * The entry toggles like the 呼出 / 关闭 shortcut: open a window when none is running, close the
     * running one otherwise (clicking it while Folia is on screen must not be a no-op).
     */
    private val trayMenu: FoliaTrayMenu by lazy { FoliaTrayMenu(::log, ::toggleFoliaWindow) }

    /**
     * v0.4.0: the two player-page transparency shortcuts (透明背景 / 透明背景 + 鼠标穿透).
     *
     * They are separate actions rather than one cycling action so both get their own line in SPW's
     * 快捷键管理, each with its own user-editable combination. The handlers only rewrite the settings
     * tree; the native host owns the window colour key and applies the tree (see [FoliaTransparency]).
     */
    private var transparentShortcut: AutoCloseable? = null
    private var transparentPassthroughShortcut: AutoCloseable? = null

    /** Flags the last transparency shortcut asked for; see [checkTransparencyExpectation]. */
    @Volatile
    private var expectedTransparency: Triple<Boolean, Boolean, Long>? = null





    /**
     * 配置 page switch 「顶栏「Folia 模式」入口」 (`showTopBarEntry`) 的 Compose 镜像。
     *
     * [installTopBarHook] 始终注册调用点 hook；[FoliaTopBarEntry] 读这份 state 决定是否发射按钮。
     * 配置同步在值真正变化时更新它（见 [FoliaConfigSync.onTopBarEntryChanged]），Compose 随即使
     * 顶栏重组：关 → 按钮消失，开 → 同一颗 hook 把按钮带回来。默认开，与配置声明一致。
     */
    private val topBarEntryVisible = mutableStateOf(true)

    /**
     * v0.4.12: every 配置 page switch (显示播放条 / 显示问题反馈按钮 / 打开过渡动画 / 详细日志 /
     * 保持屏幕唤醒 / 顶栏「Folia 模式」入口) is read and pushed by this one object. It treats the
     * config FILES as the source of truth and reloads them, because the host's change callback
     * proved unreliable on a real machine and `ConfigManager.getConfig()` hands back a cached helper
     * (see [FoliaConfigSync]).
     */
    private val configSync: FoliaConfigSync = FoliaConfigSync(
        log = ::log,
        onTopBarEntryChanged = { visible -> topBarEntryVisible.value = visible },
    ) {
        // v0.4.13 (issue: 三个配置开关全部不生效): the spawn-time flags must follow the switch too.
        // v0.4.12 assigned them only once inside registerConfigSync(), so toggling 打开过渡动画 while
        // Folia was not running left `--no-curtain` stale for every later launch — the switch looked
        // saved but the next window still behaved like the old value. Re-assigning here (on every
        // push) means the next spawn always reflects the current file.
        bridge.curtainEnabled = configSync.transitionAnimation
        bridge.verboseLog = configSync.verboseLog
        if (bridge.isRunning()) bridge.sendSettings(withInjectedMembers(settingsTree))
    }

    /** Legacy Swing fallback, only used when the native helper cannot be found/spawned. */
    private var swingFallbackWindow: JFrame? = null

    /** Guards against duplicate items when the menu content recomposes. Key = scope backing list. */
    private val appendedLists = Collections.synchronizedMap(WeakHashMap<Any, Boolean>())

    private val bridge = FoliaHostBridge(File(pluginContext.pluginPath), ::log)

    /**
     * issue #23（第二轮）：**只有市场**的那个窗口的桥。
     *
     * 用户要求「商店不再依赖 folia 的主界面，从配置中进入商店只弹出商店的小窗口」。实现上是第二个
     * `FoliaHostBridge` 实例（见它的 `marketOnly` KDoc）：同一个宿主 exe、同一套协议，但窗口形态
     * 换成小窗、`--url` 指向 `mod-market.html?market=1`、独立的 WebView2 profile 与日志文件。
     *
     * **它刻意不接 `onSettingsFromPage`**：设置树只有播放页那一份写者（`docs/lessons.md` §3.1 的
     * 单写者铁律）。市场窗口只读设置树里的 `mods`，从不回写 —— 而且从结构上它就写不了：回写通路
     * 由 `subscribeSettingsRoundTrip()` 武装，那个 hook 挂在 `App.tsx` 上，市场窗口根本不挂它。
     */
    private val marketBridge = FoliaHostBridge(File(pluginContext.pluginPath), ::log, marketOnly = true)
    private val settingsStore = FoliaSettingsStore(::log)

    /**
     * issue #23: the mod directory (`<pluginPath>/mods`), which is **the** authority for "which mods
     * are installed / enabled". The page never writes it and never keeps a second list; it can only
     * ask for [onModAction] actions. Every disk operation runs on a background worker (see
     * [runModAction]) because a 30 MB download must not block the bridge's stdout thread.
     */
    private val modStore = FoliaModStore(File(pluginContext.pluginPath), ::log)

    /**
     * Serialises mod actions. Install downloads and unpacks, uninstall deletes, setEnabled rewrites
     * `mod-system.json` — two of those racing would produce exactly the states the individual methods
     * go out of their way to avoid (a half-replaced directory, a state file written from a stale
     * read). One worker thread, in arrival order.
     *
     * ## Why it is a `var` re-created in [start] instead of a `val`
     *
     * **PF4J can call `stop()` and then `start()` on the SAME plugin instance.** Field initialisers
     * run once per instance, so a `val` holding a `shutdownNow()`-ed executor stays terminated
     * forever, and every later `execute()` throws `RejectedExecutionException`. That is exactly what
     * happened on a real machine: SPW started two instances during one launch, the first `stop()`ed,
     * and from then on every 「安装」 in the market was dropped with
     * `mods: install dropped (java.util.concurrent.RejectedExecutionException)` — no download, no
     * progress bar, nothing. The user saw a dead 安装 button.
     *
     * So the lifecycle owns this: [stop]/[delete] shut it down, [start] makes a fresh one. Same for
     * [settingsStore], whose own executor has the identical problem.
     */
    private var modActions: ExecutorService = newModActions()

    private fun newModActions(): ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "spw-folia-mods").apply { isDaemon = true }
    }

    /** Persisted tree, read by the shortcut handlers and written by the host-bridge reader thread. */
    @Volatile
    private var settingsTree: String = "{}"

    /** Host build this process runs on, e.g. 1.19.2. */
    private val hostVersion: HostTargets.Version? =
        HostTargets.Version.parse(pluginContext.spwVersion)

    /** Menu injection target for this host build; null until [HostTargets] resolved it. */
    @Volatile
    private var menuTarget: HostTargets.MenuTarget? = null

    /** Fields of MenuFlyoutScope implementations that hold the item list, cached per class. */
    private val scopeListFields = ConcurrentHashMap<String, Field?>()

    override fun start() {
        instance = this
        log(
            "start: id=${pluginContext.pluginId} version=${pluginContext.pluginVersion} " +
                "spw=${pluginContext.spwVersion} channel=${pluginContext.spwChannel} path=${pluginContext.pluginPath}"
        )
        /* PF4J may start the SAME instance again after [stop]. Everything [stop] shut down has to be
         * brought back here, or the second session runs on dead executors — see [modActions]'s KDoc for
         * the real failure that caused (every 安装 silently dropped, no download, no progress bar). */
        if (modActions.isShutdown) modActions = newModActions()
        settingsStore.reopen()
        // v0.3.2 (issue #9): the "loaded" success toast is gone — a notification on every start is
        // pure noise. Only failures toast (see the class-transform and hook paths below); normal
        // startup is proven by the log line above.
        settingsTree = settingsStore.load()
        // v0.4.0: read the 配置 page switch before the first spawn so the very first Folia open
        // already honours it (the host spawns later, from the menu/tray/shortcut handlers).
        registerConfigSync()
        // issue #23: one scan before the first settings push, so the tree the page receives already
        // carries the mod list (the settings island has no other channel). It is a `stat` per mod plus
        // one small `mod.json` read — a handful of files — so it stays off the "never block start()"
        // list that the 1.3 s host-bytecode index is on; the *actions* that download or unpack run on
        // [modActions] instead.
        refreshMods("startup")
        bridge.settingsTree = withInjectedMembers(settingsTree)
        bridge.hostVersion = pluginContext.spwVersion
        // Fallback snapshot keeps the state line flowing at 100 ms even if the PF4J extension is
        // not instantiated yet (proves the bridge/clocks even on a bare host); the extension
        // replaces it as soon as PF4J creates it from META-INF/extensions.idx.
        bridge.snapshotProvider = {
            FoliaPlaybackExtension.get()?.snapshot() ?: PlaybackSnapshot(0L, 0L, false, 1.0)
        }
        // Playback transitions (pause / resume / seek / buffering) must reach the page at once:
        // waiting for the next 100 ms pump tick leaves the page extrapolating from the old PLAYING
        // clock before snapping back to the frozen/fresh position — visible as the whole picture
        // jerking back (and, when the timeline is pinned, alternating between frames). The bridge
        // runs this on its single pump thread, so it stays ordered with the periodic state lines.
        FoliaPlaybackExtension.setUrgentStatePush { bridge.requestStateNow() }
        bridge.lyricsProvider = { FoliaPlaybackExtension.get()?.lyricsJson() }
        bridge.trackProvider = { FoliaPlaybackExtension.get()?.trackJson() }
        // v0.3.0 playback bar: queue snapshot + controls (reflection over the host player).
        bridge.queueProvider = { FoliaPlaybackControls.queueJson() }
        bridge.onSettingsFromPage = { tree ->
            val cleanTree = stripInjectedMembers(tree)
            settingsTree = cleanTree
            bridge.settingsTree = withInjectedMembers(cleanTree)
            settingsStore.persist(cleanTree)
            // v0.4.0: a refusal of the shortcut's transparency request arrives through this path.
            checkTransparencyExpectation(cleanTree)
        }
        bridge.onClosed = { reason -> log("folia window closed (reason=$reason); plugin stays loaded") }
        // issue #23: the page's mod actions. The host only forwards; the disk work happens here.
        bridge.onModAction = { line -> runModAction(line) }
        // The replay on `ready` asks for the list that the scan already produced, so a window opened
        // long after start-up still gets it without a second directory walk.
        bridge.modsProvider = { modsJson }
        // v0.4.7: when the helper dies for a diagnosable reason, tell the user *what* it was instead
        // of letting the window blink out and leaving the exit code buried in the log.
        bridge.onHostExitReason = { text ->
            log("host exit reason: $text")
            toast("Folia 窗口已关闭：$text", WorkshopApi.Ui.ToastType.Error)
        }
        /* issue #23（第二轮）：市场窗口那第二个进程的三条回调。
         *
         * 与播放页**共享**的是「动作」与「清单」：两个窗口里的市场面板都能装/卸/启停，磁盘工作全部
         * 落在同一个串行 worker（[modActions]）上，所以两个窗口同时点也不会互相踩。
         *
         * 刻意**不接** `onSettingsFromPage`：市场窗口不拥有设置树（见 [marketBridge] 的 KDoc）。 */
        marketBridge.onModAction = { line -> runModAction(line) }
        marketBridge.modsProvider = { modsJson }
        marketBridge.onClosed = { reason -> log("mod market window closed (reason=$reason); plugin stays loaded") }
        // 不弹 toast：用户自己关掉的那个小窗口不该被告知「出错了」。真正的失败（exe 缺失/崩溃）已经在
        // 播放页那条路径上有了提示，这里只留日志。
        marketBridge.onHostExitReason = { text -> log("mod market host exit reason: $text") }
        startExtensionWatch()
        // Registered before the hook checks: the shortcuts are independent of the 更多 menu injection
        // and should keep working even when a host build's flyout target cannot be resolved.
        registerToggleShortcut()
        registerTransparencyShortcuts()

        val version = hostVersion
        if (version == null || version < HostTargets.Version.MIN_SUPPORTED) {
            log(
                "unsupported SPW version ${pluginContext.spwVersion} " +
                    "(need >= ${HostTargets.Version.MIN_SUPPORTED}); hook not installed"
            )
            return
        }
        if (!runCatching { WorkshopApi.manager.isPermissionGranted(PluginPermission.CLASS_TRANSFORM) }
                .getOrDefault(false)
        ) {
            log("CLASS_TRANSFORM not granted; hook not installed")
            toast("spw-folia: class-transform permission missing", WorkshopApi.Ui.ToastType.Error)
            return
        }
        // Tray right-click entry: independent of the 更多 flyout target, so it is attempted even if
        // that resolution fails. Degrades to a single log warning (no toast) on unsupported builds.
        runCatching { trayMenu.install() }
            .onFailure { log("WARNING: tray menu item disabled: ${it::class.java.name}: ${it.message}") }
        installHookForHostBuild()
        maybeShowUpdateNotice()
        log("start done")
    }

    /**
     * v0.5.0: 一次性更新通知。
     *
     * 位置在两道 gate **之后** —— 版本不支持、或缺 class-transform 权限时 `start()` 已经 return，
     * 插件根本不可用；那种情况下弹「已更新至 0.5.0」是误导，而且这两条路径各有自己的错误提示。
     *
     * 只弹一次，靠 [FoliaUpdateNotice.shouldShow]（该版本 + 未提示过）与持久化标记保证。判定逻辑
     * 本身在 `FoliaUpdateNoticeTest` 里覆盖，这里只负责「读标记 → 判定 → 弹 → 弹成功才写标记」。
     *
     * 任何异常都只记日志：一条通知不值得影响插件启动。
     */
    private fun maybeShowUpdateNotice() {
        runCatching {
            val manager = runCatching { WorkshopApi.manager.createConfigManager() }.getOrNull()
            val helper = manager?.let { runCatching { it.getConfig() }.getOrNull() }
            val noticed = FoliaUpdateNotice.readNoticedVersion(helper)
            if (!FoliaUpdateNotice.shouldShow(PLUGIN_VERSION, noticed)) {
                log("update notice: skipped (version=$PLUGIN_VERSION noticed=$noticed)")
                return
            }
            // v0.5.0 hotfix: 必须等界面起来再弹。真机实测（SPW 1.19.3）插件在 22:43:53.803 调
            // toast，而 SPW 自己的 `App start` 日志到 22:43:54.236 才写 —— 界面尚未构建时调用
            // `WorkshopApi.ui.toast` 既不抛异常也不显示，是被**静默丢弃**的。首发时标记因此被写进
            // 磁盘，用户却一次都没看到，等于把这条通知永久作废。所以：等主窗口真的显示之后再弹，
            // 且只有真的发出去了才写标记。
            awaitUiThenShowNotice(helper)
        }.onFailure { log("update notice failed: ${it::class.java.name}: ${it.message}") }
    }

    /**
     * Waits for SPW's first window to become displayable, then shows the notice on the AWT thread.
     *
     * Runs on a daemon thread so plugin start-up is never blocked. Polling `Window.getWindows()` is
     * the only signal available from a plugin: the workshop API exposes no "UI ready" callback, and a
     * fixed sleep would be a guess (cold start is slower than a warm one by more than 2x).
     *
     * The whole thing is bounded by [NOTICE_UI_WAIT_MS]. If no window ever appears (headless test
     * hosts, a crash before first paint), the notice is **not** shown and the marker stays unwritten,
     * so a later start can still deliver it.
     */
    private fun awaitUiThenShowNotice(helper: com.xuncorp.spw.workshop.api.config.ConfigHelper?) {
        val worker = Thread({
            val deadline = System.currentTimeMillis() + NOTICE_UI_WAIT_MS
            while (System.currentTimeMillis() < deadline) {
                val ready = runCatching {
                    java.awt.Window.getWindows().any { it.isDisplayable && it.isShowing }
                }.getOrDefault(false)
                if (ready) {
                    log("update notice: UI ready after ${NOTICE_UI_WAIT_MS - (deadline - System.currentTimeMillis())}ms wait")
                    SwingUtilities.invokeLater { showUpdateNoticeNow(helper) }
                    return@Thread
                }
                Thread.sleep(NOTICE_UI_POLL_MS)
            }
            log("update notice: UI never became visible within ${NOTICE_UI_WAIT_MS}ms; not shown, will retry next start")
        }, "spw-folia-update-notice")
        worker.isDaemon = true
        worker.start()
    }

    /** Shows the notice (already determined to be due) and records it only if it actually went out. */
    private fun showUpdateNoticeNow(helper: com.xuncorp.spw.workshop.api.config.ConfigHelper?) {
        runCatching {
            var accepted = false
            runCatching {
                WorkshopApi.ui.toast(FoliaUpdateNotice.message(PLUGIN_VERSION), WorkshopApi.Ui.ToastType.Success)
                accepted = true
            }.onFailure {
                log("update notice: toast threw ${it::class.java.name}: ${it.message}")
            }
            if (!accepted) return@runCatching
            val wrote = FoliaUpdateNotice.writeNoticedVersion(helper, PLUGIN_VERSION)
            log(
                "update notice: shown for $PLUGIN_VERSION (marker ${if (wrote) "saved" else "NOT saved; will show again next start"})"
            )
        }.onFailure { log("update notice: show failed ${it::class.java.name}: ${it.message}") }
    }

    /**
     * Installs the flyout hook on this host build.
     *
     * Known builds (cache + profiles) resolve instantly and are hooked before `start()` returns —
     * the historical behaviour, and still the fastest path because it costs zero bytecode work. An
     * unknown build needs a structural index of the host archive (~1.4 s on 1.19.3, 42k classes), so
     * it runs on a background thread to keep host UI start-up free of that one-off stall; the
     * registration is retried because the hook API only accepts the starting/started plugin.
     */
    private fun installHookForHostBuild() {
        val dir = File(pluginContext.pluginPath)
        val version = pluginContext.spwVersion
        if (HostTargets.quickLoad(dir, version, ::log)) {
            installHook()
            if (HostTargets.topBar != null) installTopBarHook()
            else log("host top bar target unavailable on $version; Folia 模式 top-bar entry will be missing")
            return
        }
        log("host build $version: targets not fully cached; resolving host bytecode in the background")
        // The host class locates its own code source, which is more reliable than `java.class.path`
        // (a single polyglot `ffmpeg-x64.dll` on shipped builds). Read lazily inside the worker so a
        // missing or odd WorkshopApi instance can never break `start()`.
        val worker = Thread({
            val hostClass = runCatching { WorkshopApi.instance.javaClass }.getOrElse { failure ->
                log("host class unavailable for structural discovery: ${failure::class.java.name}: ${failure.message}")
                null
            }
            val target = HostTargets.deepResolve(dir, version, hostClass, ::log)
            if (target == null) {
                log("WARNING: could not locate the 更多 flyout in ${pluginContext.spwVersion}; the Folia menu item will be missing")
            } else {
                for (attempt in 1..HOOK_RETRY_COUNT) {
                    if (installHook()) break
                    Thread.sleep(HOOK_RETRY_DELAY_MS)
                    log("hook retry $attempt/${HOOK_RETRY_COUNT} after registration failure")
                }
            }
            val topBar = HostTargets.topBar
            if (topBar == null) {
                if (configSync.showTopBarEntry) {
                    log("WARNING: could not locate the top bar caption entry in ${pluginContext.spwVersion}; the Folia 模式 top-bar entry will be missing")
                } else {
                    log("host top bar target unavailable on ${pluginContext.spwVersion}; Folia 模式 entry is switched off in config")
                }
                return@Thread
            }
            for (attempt in 1..HOOK_RETRY_COUNT) {
                if (installTopBarHook()) return@Thread
                Thread.sleep(HOOK_RETRY_DELAY_MS)
                log("top bar hook retry $attempt/${HOOK_RETRY_COUNT} after registration failure")
            }
        }, "spw-folia-target-resolve")
        worker.isDaemon = true
        worker.start()
    }

    override fun stop() {
        log("stop")
        for (shortcut in listOf(toggleShortcut, transparentShortcut, transparentPassthroughShortcut)) {
            runCatching { shortcut?.close() }.onFailure { log("shortcut unregister failed: $it") }
        }
        toggleShortcut = null
        transparentShortcut = null
        transparentPassthroughShortcut = null
        expectedTransparency = null
        runCatching { configSync.stop() }.onFailure { log("config sync stop failed: $it") }
        // issue #23: retire the mod worker. `shutdownNow` interrupts an in-flight download, which is
        // what we want on stop; `install()` always cleans its staging directory in a finally block,
        // so an interrupted install leaves no half-written mod behind.
        runCatching { modActions.shutdownNow() }.onFailure { log("mod worker stop failed: $it") }
        runCatching { methodHook?.unhook() }.onFailure { log("unhook failed: $it") }
        methodHook = null
        runCatching { topBarHook?.unhook() }.onFailure { log("top bar unhook failed: $it") }
        topBarHook = null
        runCatching { trayMenu.uninstall() }.onFailure { log("tray unhook failed: $it") }
        FoliaPlaybackExtension.setUrgentStatePush(null)
        runCatching { bridge.stop() }.onFailure { log("bridge stop failed: $it") }
        // issue #23（第二轮）：市场窗口是**独立的进程**，插件停/重载时必须一起收掉，否则它会带着
        // 一个已经不存在的插件继续跑（用户再点「模组市场」也唤不回它 —— 新插件实例的 marketBridge 是空的）。
        runCatching { marketBridge.stop() }.onFailure { log("market bridge stop failed: $it") }
        runCatching { settingsStore.shutdown() }
        runCatching { FoliaPlaybackExtension.get()?.shutdown() }
        SwingUtilities.invokeLater { swingFallbackWindow?.dispose() }
        instance = null
    }

    override fun delete() {
        log("delete")
        FoliaPlaybackExtension.setUrgentStatePush(null)
        runCatching { bridge.stop() }.onFailure { log("bridge stop failed: $it") }
        // issue #23（第二轮）：市场窗口是**独立的进程**，插件停/重载时必须一起收掉，否则它会带着
        // 一个已经不存在的插件继续跑（用户再点「模组市场」也唤不回它 —— 新插件实例的 marketBridge 是空的）。
        runCatching { marketBridge.stop() }.onFailure { log("market bridge stop failed: $it") }
        runCatching { settingsStore.shutdown() }
        // A reload re-creates the plugin in place, so the old worker must not outlive it: a daemon
        // thread stuck in a download would keep writing into a mod directory nobody watches any more.
        runCatching { modActions.shutdownNow() }
        runCatching { FoliaPlaybackExtension.get()?.shutdown() }
    }

    override fun update() {
        log("update")
    }

    /**
     * PF4J instantiates `@Extension` classes from `META-INF/extensions.idx` after the plugin class
     * loads. Logs when the playback extension appears (or never does) so the integration log always
     * tells whether the playback bridge is wired.
     */
    private fun startExtensionWatch() {
        val worker = Thread({
            val startedAt = System.currentTimeMillis()
            var reported = false
            while (System.currentTimeMillis() - startedAt < EXTENSION_WATCH_MS) {
                val extension = FoliaPlaybackExtension.get()
                if (extension != null) {
                    log("playback extension discovered: ${extension::class.java.name}")
                    reported = true
                    break
                }
                Thread.sleep(500L)
            }
            if (!reported) {
                log(
                    "WARNING: PlaybackExtensionPoint extension was not instantiated within " +
                        "${EXTENSION_WATCH_MS / 1000}s - check META-INF/extensions.idx in the plugin jar"
                )
            }
        }, "spw-folia-ext-watch")
        worker.isDaemon = true
        worker.start()
    }

    // ---------------------------------------------------------------- hook ----

    private fun installHook(): Boolean {
        val target = HostTargets.menu ?: menuTarget
        if (target == null) {
            log("installHook: no host menu target resolved yet")
            return false
        }
        val result = runCatching {
            WorkshopApi.hookRegistrar.hookMethod(
                target.menuClass,
                target.addItemsMethod,
                target.addItemsParams,
                object : MethodHook() {
                    override fun after(call: MethodHookParam) {
                        try {
                            val args = call.args
                            // The indices come from the resolved target: the profiles carry the
                            // 1.19.x constants (5 / 2) and structural discovery derives them from
                            // the builder's parameter list, so a reshuffled signature cannot
                            // silently feed us the wrong argument.
                            val scopeIndex = target.scopeParameter
                            val popupIndex = target.popupParameter
                            /* `popupParameter` 从 SPW 1.20 起是 **-1**：那个版本的 builder 不再接收
                             * popup state（参数表结尾直接是 scope），见 HostMenuDiscovery 第 6–7 步。
                             * 所以只校验 scope；popup 缺席时传 null，`appendFoliaItem` 里所有对它的
                             * 使用都已经是可空的（它只用来在点击后关掉弹层，而 1.20 的 scope 自己会关）。 */
                            if (scopeIndex !in args.indices) {
                                log(
                                    "after: scope argument index out of range " +
                                        "(scope=$scopeIndex args=${args.size}, ${target.origin})"
                                )
                                return
                            }
                            val scope = args[scopeIndex]
                            if (scope == null) {
                                log("after: null MenuFlyoutScope")
                                return
                            }
                            val popupState = if (popupIndex in args.indices) args[popupIndex] else null
                            appendFoliaItem(scope, popupState, target)
                        } catch (t: Throwable) {
                            log("after hook error: ${t::class.java.name}: ${t.message}")
                        }
                    }
                }
            )
        }
        result.onSuccess {
            methodHook = it
            menuTarget = target
            log("hookMethod installed: $it (${target.origin})")
            // v0.3.2 (issue #9): no success toast on every start — the hook is an implementation
            // detail, not something to interrupt playback for. Failures still toast below.
        }.onFailure {
            log("hookMethod FAILED: ${it::class.java.name}: ${it.message}")
            toast("spw-folia: hook failed (${it.message})", WorkshopApi.Ui.ToastType.Error)
        }
        return result.isSuccess
    }

    /**
     * 在 SPW 主窗口顶栏插入「Folia 模式」入口。
     *
     * 与 `更多` 菜单的 `hookMethod` 不同，这里用 Workshop 的 Compose 调用点 hook：
     * `afterComposable(目标方法, 调用方类, parameterTypes = 空)` 会在宿主顶栏 caption 按钮渲染之后
     * 追加一颗 [FoliaTopBarEntry]，样式完全复用宿主自己的 `captionControl`（见 [FoliaTopBarEntry]）。
     * 做法与 SPW-Lyrics 的 `HostUiHooks` / `HostUiBridge.Entry()` 相同。
     *
     * hook 无条件注册（只要顶栏目标可用），是否发射按钮由配置开关 `showTopBarEntry` 通过
     * [topBarEntryVisible] 决定：这样开关是热的（无需重启或重装 hook），关闭时 [FoliaTopBarEntry]
     * 在读取 state 后立刻返回，不会在顶栏留下空位。
     *
     * 失败只记日志、不弹 toast：顶栏入口是锦上添花，菜单 / 托盘 / 快捷键仍然可用。
     */
    private fun installTopBarHook(): Boolean {
        val target = HostTargets.topBar
        if (target == null) {
            log("installTopBarHook: no host top bar target resolved yet")
            return false
        }
        val result = runCatching {
            WorkshopApi.hookRegistrar.afterComposable(
                target.captionClass,
                target.captionMethod,
                target.captionCaller,
                parameterTypes = emptyList(),
            ) {
                FoliaTopBarEntry(
                    target = target,
                    visible = topBarEntryVisible,
                    onError = { message -> log("top bar: $message") },
                    onClick = {
                        log("Folia top bar entry clicked")
                        openFolia()
                    },
                )
            }
        }
        result.onSuccess {
            topBarHook = it
            log("afterComposable installed: top bar entry ${target.summary} (visible=${topBarEntryVisible.value}, $it)")
        }.onFailure {
            log("top bar hook FAILED: ${it::class.java.name}: ${it.message}")
        }
        return result.isSuccess
    }

    /**
     * Appends one "Folia" item to the live MenuFlyoutScope.
     *
     * Host's own helper adds its four items through the Kotlin default-argument bridge
     * `MenuFlyoutScope.item(onClick, content)` — a static JVM method on the scope interface itself,
     * whose name is resolved per host build by [HostTargets]. It calls the interface implementation
     * `item(onClick, enabled=true, content)`, exactly like the host's four items, so the popup
     * renders our item too.
     */
    /**
     * Appends one "Folia" item to the live menu scope — **type-safe, no reflection**.
     *
     * ## 为什么这一段被整段重写
     *
     * 以前这里从头到尾是反射：找 `item$default` 的签名、按位置拼 10 个实参、手工拼 `$default`
     * 掩码位、必要时给每个位置塞类型合法的零值。每一步都在**替宿主维护「它长什么样」**：
     *  - 1.19 的 `item$default` 是 `(scope, Function0, Function2, int, Object)`；
     *  - 1.20 是 `(scope, Function2, Function0, Modifier, Function2, Function2, Z, Z, int, Object)`；
     *  - 掩码给 `-1` 才对，给 `null` 会在反射拆箱时抛 NPE（实测：「hook 装上了但菜单项永远不出现」）。
     *
     * 任何一次上游重构都会让这段静默失效，而**构建日志一片绿**。
     *
     * 现在 `build.gradle.kts` 里有 `compileOnly("io.github.moriafly:salt-ui:…")`（做法照
     * SPW-Lyrics），`scope` 直接就是 `PopupMenuScope`，调用是一次普通 Kotlin 调用：
     * 参数名、参数类型、默认值全由编译器校验。宿主换版本时**构建期**就红，而不是等用户报
     * 「菜单里没有 Folia」。
     *
     * `scope` 的静态类型进不来（hook 的 `args` 是 `Any?`），所以这里只做一次 `as? PopupMenuScope`
     * 的**类型检查**——那正是「宿主确实用的是这个 Salt UI 类型」的运行时确认；不是则记录并放弃，
     * 不做任何形状猜测。
     */
    private fun appendFoliaItem(scope: Any, popupState: Any?, target: HostTargets.MenuTarget) {
        val dedupeKey = scopeBackingList(scope) ?: scope
        if (appendedLists.putIfAbsent(dedupeKey, true) != null) {
            return
        }
        val menuScope = scope as? PopupMenuScope
        if (menuScope == null) {
            /* 宿主换了菜单类型（不是 Salt UI 的 PopupMenuScope）。**不做兜底猜测**：猜错的后果是
             * 往一个不认识的调用上挂 item，症状比「不出现」更难查。这一行日志就是排查入口。 */
            log(
                "appendFoliaItem skipped: scope is ${scope.javaClass.name}, not " +
                    "com.moriafly.salt.ui.popup.PopupMenuScope (host changed its menu type)"
            )
            return
        }
        try {
            appendFoliaMenuItem(menuScope, "Folia") {
                log("Folia item clicked")
                runCatching { dismissPopup(popupState, target) }
                    .onFailure { log("dismissPopup failed: ${it::class.java.name}: ${it.message}") }
                openFolia()
            }
            log("Folia item appended (scope=${scope.javaClass.name}, type-safe)")
        } catch (t: Throwable) {
            log("appendFoliaItem error: ${t::class.java.name}: ${t.message}")
        }
    }

    /**
     * The MenuFlyoutScope implementation keeps its items in a `List` field. 1.19.0 and 1.19.2 both
     * name it Ϳ, but the field is discovered by type so a rename cannot break the recomposition
     * de-duplication (a null result simply degrades to keying on the scope instance).
     */
    private fun scopeBackingList(scope: Any): Any? {
        val field = scopeListFields.computeIfAbsent(scope.javaClass.name) { _ ->
            runCatching {
                scope.javaClass.declaredFields.firstOrNull {
                    java.util.List::class.java.isAssignableFrom(it.type) &&
                        !java.lang.reflect.Modifier.isStatic(it.modifiers)
                }?.apply { isAccessible = true }
            }.getOrNull()
        } ?: return null
        return runCatching { field.get(scope) }.getOrNull()
    }

    private fun dismissPopup(popupState: Any?, target: HostTargets.MenuTarget) {
        if (popupState == null) return
        val dismiss: Method? = target.popupDismiss?.let { name ->
            popupState.javaClass.methods.firstOrNull {
                it.name == name && it.parameterCount == 0 && it.returnType == Void.TYPE
            }
        }
        if (dismiss == null) {
            log("dismissPopup: no dismiss method on ${popupState.javaClass.name}")
            return
        }
        dismiss.isAccessible = true
        dismiss.invoke(popupState)
    }

    // -------------------------------------------------------------- shortcut ----

    /**
     * Registers the open/close shortcut with the host.
     *
     * The binding itself lives in SPW (快捷键管理): the default shortcut is in-app only and
     * `hasGlobal = true` lets the user promote it to a system-wide key there. Requires the
     * `key-bindings` permission declared in build.gradle.kts; without it the menu entry keeps
     * working and only the shortcut is skipped.
     */
    private fun registerToggleShortcut() {
        val granted = runCatching {
            WorkshopApi.manager.isPermissionGranted(PluginPermission.KEY_BINDINGS)
        }.getOrDefault(false)
        if (!granted) {
            log("KEY_BINDINGS not granted; shortcut not registered (menu entry unaffected)")
            return
        }
        runCatching {
            WorkshopApi.manager.keyBindingManager.register(
                actionId = TOGGLE_ACTION_ID,
                title = "呼出 / 关闭 Folia 歌词",
                defaultShortcut = ActionShortcut(KeyEvent.VK_F, ActionShortcut.CONTROL or ActionShortcut.ALT),
                hasGlobal = true,
                handler = Runnable { toggleFoliaWindow() }
            )
        }.onSuccess {
            toggleShortcut = it
            log("shortcut registered action=$TOGGLE_ACTION_ID default=Ctrl+Alt+F global=configurable")
        }.onFailure {
            log("shortcut registration failed: ${it::class.java.name}: ${it.message}")
        }
    }

    // ------------------------------------------------------------------ config ----

    /**
     * v0.4.8: mirrors the 配置 page's 打开过渡动画 switch (declared in `preference_config.json`).
     *
     * SPW renders that page from the declaration and stores the value in the plugin's `config.json`
     * through its own ConfigManager; the plugin never shows its own UI for it. The value decides
     * whether the native helper is spawned with `--no-curtain`; the listener fires when the user
     * edits the page, so no SPW restart is needed. The animation itself is Folia's own page splash —
     * the host only times its fade-out, so there is nothing to configure here.
     */
    /**
     * v0.4.12: hands the config manager to [FoliaConfigSync], which does the first read, registers
     * the fast-path listener and starts the disk watcher.
     *
     * The switches are owned by SPW's ConfigManager (`preference_config.json` → one file per group)
     * and the plugin never renders its own UI for them; it only mirrors them. Two are spawn-time
     * (`transitionAnimation` → `--no-curtain`, `verboseLog` → `--verbose-log`) and three are hot
     * (`showProblemButton`, `previewAnimation`, `keepScreenAwake`), injected into the settings tree
     * so the page remounts the 救生圈 button / the style shelf without a restart, and the C# host
     * picks `keepScreenAwake` off that same tree to hold the display awake.
     *
     * v0.4.17 (issue #18 item 2): `showPlaybackBar` is no longer one of them. The switch moved to the
     * player page's own menu and the page owns it; the plugin only reads its old `config.json` value
     * as a one-time migration hint (`showPlaybackBarLegacy`).
     */
    private fun registerConfigSync() {
        val manager = try {
            WorkshopApi.manager.createConfigManager()
        } catch (t: Throwable) {
            log("config manager unavailable: ${t::class.java.name}: ${t.message}; config switches stay at defaults")
            return
        }
        runCatching { configSync.start(manager) }
            .onFailure { log("config sync start failed: ${it::class.java.name}: ${it.message}") }
        bridge.curtainEnabled = configSync.transitionAnimation
        bridge.verboseLog = configSync.verboseLog
    }

    /**
     * Applies the root-level members the page must receive but must never persist.
     *
     * Six of them today, and they differ in where the truth lives:
     *  - `systemFonts` — derived data enumerated locally, stripped on the way back by
     *    [FoliaSystemFonts.withoutSystemFontsJson];
     *  - `showProblemButton` (v0.4.11) — a 配置 page switch owned by the plugin, rewritten from
     *    [FoliaConfigSync] on every push instead of trusted from the incoming tree;
     *  - `previewAnimation` (v0.4.15) — the same kind of switch, same rule;
     *  - `keepScreenAwake` (issue #22 item 3) — the same kind of switch again: 配置 page switch, read
     *    by [FoliaConfigSync], consumed by the C# host to hold the display awake while the player
     *    page is open. Plugin-owned, so also stripped on the way back;
     *  - `showPlaybackBarLegacy` (v0.4.17) — a one-time MIGRATION hint, not a setting: the old
     *    `config.json` value, offered to the page so it can seed its own switch. The page owns that
     *    switch now, so this member is stripped on the way back and never trusted from the echo;
     *  - `mods` (issue #23) — the installed-mod list, owned by the mod directory on disk and
     *    re-scanned after every action. Derived data like `systemFonts`: the island reads it, the page
     *    never persists it.
     *
     * One helper for all of them matters because four call sites publish the tree (startup, host
     * open, shortcut edits, page echo); missing one used to mean "the setting silently stops
     * applying after the first echo from the page".
     */
    private fun withInjectedMembers(tree: String): String =
        withMods(withSystemFonts(configSync.applyTo(tree)))

    // ------------------------------------------------------------------ mods ----

    /**
     * Re-scans the mod directory and caches the list as one line of JSON ([modsJson]).
     *
     * Returns the list so a caller can log what changed. Never throws: a broken mod is a reported
     * state, not an exception, and a scan failure must not stop the settings push that follows it.
     */
    private fun refreshMods(reason: String): String {
        val mods = runCatching { modStore.scan() }.getOrElse { failure ->
            log("mods: scan failed ($reason): ${failure::class.java.name}: ${failure.message}")
            emptyList()
        }
        val json = FoliaModStore.toJson(mods)
        modsJson = json
        val enabled = mods.count { it.enabled && it.clientEntry != null }
        log("mods: $reason -> ${mods.size} installed, $enabled active (${json.length} bytes)")
        return json
    }

    /**
     * Re-scans **and** publishes, on both channels the page can read.
     *
     * Two channels because there are two consumers and they cannot share one: the player page gets
     * `{"t":"mods",…}` through the host (it needs the raw list to activate clients), while the
     * settings island only ever sees `getSettings()` / `settings` events, so it reads the same list
     * as a top-level `mods` member of the tree. Both are pushed on every change — a full list every
     * time, never a delta, so a dropped message cannot leave a partial view behind.
     */
    private fun pushMods(reason: String) {
        val json = refreshMods(reason)
        // issue #23（第二轮）：两个窗口都要拿到新清单。市场窗口自己就是那个面板，它没有别的刷新
        // 通路（它不挂 `App.tsx`，所以也没有 `settings` 事件以外的输入），漏推一次就等于「装完了
        // 但列表还是旧的」。两个 bridge 各自独立，谁没在跑就跳过。
        //
        // 三条推送**逐个写出来**而不是抽一个「对两个桥各跑一次」的 helper：这里要的不只是「跑两次」，
        // 而是**每条推送都有自己的失败日志**（哪个窗口没收到、为什么），抽成 helper 以后错误串就只剩
        // 一个标签，排查「一个窗口刷新了另一个没有」时正好丢掉最有用的那一半。
        runCatching { bridge.sendMods(json) }
            .onFailure { log("mods: send failed ($reason, player): ${it::class.java.name}: ${it.message}") }
        runCatching { marketBridge.sendMods(json) }
            .onFailure { log("mods: send failed ($reason, market): ${it::class.java.name}: ${it.message}") }
        if (bridge.isRunning()) {
            runCatching { bridge.sendSettings(withInjectedMembers(settingsTree)) }
                .onFailure { log("mods: settings re-push failed ($reason): ${it::class.java.name}: ${it.message}") }
        }
        if (marketBridge.isRunning()) {
            // 市场窗口同样只读设置树里的 `mods`（`useInjectedMods`），所以那份树也得推给它。
            runCatching { marketBridge.sendSettings(withInjectedMembers(settingsTree)) }
                .onFailure { log("mods: market settings re-push failed ($reason): ${it::class.java.name}: ${it.message}") }
        }
    }

    /**
     * Handles one `modAction` line forwarded by the host, on the serialised worker.
     *
     * The bridge reader thread returns immediately: a download can take a minute, and blocking the
     * stdout pump would stall the 100 ms state stream (the page's clock) for its whole duration.
     *
     * Every outcome is reported through the **existing** `log` channel — `{"t":"log","level":…,
     * "msg":…}` back to the host, which is already the "plugin says something" path for this
     * protocol (`docs/lessons.md` §3: 「宿主只搬运」, and no second transport for one feature). The
     * actionable outcome of every action is the re-pushed mod list, so the page never has to match a
     * reply to a request.
     */
    private fun runModAction(line: String) {
        val action = Json.stringField(line, "action") ?: run {
            log("mods: modAction without action, dropped")
            return
        }
        val actionId = Json.stringField(line, "actionId")
        try {
            dispatchModAction(action, actionId, line)
        } catch (t: RejectedExecutionException) {
            /* v0.5.3: 这条 catch 以前把**永久性故障**当成「插件正在退出」吞掉了。
             *
             * 实测症状：SPW 一次启动里起了两个实例，第一个 `stop()` 之后 PF4J 又对同一个实例调了
             * `start()`，而 `modActions` 当时是 `val`（初始化器只跑一次）——线程池永久终止，于是
             * 每一次安装都在这里抛 `RejectedExecutionException`，日志只有一行
             * `mods: install dropped (...)`，页面上**没有下载、没有进度条、没有任何提示**。
             *
             * 现在先自愈一次再重试；仍失败才当作真的在退出，并且**让用户看见**（report 走 log
             * 通道 + 进度条发 done 收尾），绝不再静默。 */
            log("mods: ${action} rejected by a stopped worker; re-creating it once")
            modActions = newModActions()
            try {
                dispatchModAction(action, actionId, line)
                return
            } catch (again: Throwable) {
                log("mods: ${action} still rejected after re-creating the worker (${again::class.java.name}); plugin is stopping")
                // 收尾那一拍也发给两个窗口：进度条在市场窗口上，只发播放页等于永远不停。
                val failedModId = Json.stringField(line, "modId")
                for (target in arrayOf(bridge, marketBridge)) {
                    runCatching { target.sendModProgress(actionId, failedModId, "done", 0L, 0L) }
                }
                return
            }
        } catch (t: Throwable) {
            log("mods: ${action} dropped (${t::class.java.name}: ${t.message})")
        }
    }

    /** One `modActions.execute`, factored out so the retry path cannot drift from the first attempt. */
    private fun dispatchModAction(action: String, actionId: String?, line: String) {
        modActions.execute { executeModAction(action, actionId, line) }
    }

    /** One action, already on the worker thread. Catches everything: this thread has no supervisor. */
    private fun executeModAction(action: String, actionId: String?, line: String) {
        val modId = Json.stringField(line, "modId")
        val label = "mods: action=$action" + (modId?.let { " mod=$it" } ?: "") +
            (actionId?.let { " id=$it" } ?: "")
        try {
            when (action) {
                "install" -> reportInstall(line, label, actionId, modId)
                "uninstall" -> reportUnit(label, modStore.uninstall(requireModId(modId)))
                "setEnabled" -> {
                    val enabled = Json.boolField(line, "enabled")
                    if (enabled == null) {
                        report(label, "error", "缺少 enabled 布尔字段，已忽略")
                    } else {
                        reportUnit("$label enabled=$enabled", modStore.setEnabled(requireModId(modId), enabled))
                    }
                }
                "openFolder" -> reportOpenFolder(label, modId)
                // Anything else is refused rather than guessed at: a future action reaching an older
                // plugin must fail loudly enough to appear in the log, not silently do nothing.
                else -> report(label, "warn", "未知 action，已丢弃（本版只支持 install/uninstall/setEnabled/openFolder）")
            }
        } catch (t: Throwable) {
            report(label, "error", "动作失败：${t::class.java.name}: ${t.message}")
        }
        // Whatever happened, the list is re-pushed: it is the only thing the page acts on, and a
        // failed uninstall must not leave the row looking uninstalled.
        runCatching { pushMods("after $action") }
            .onFailure { log("mods: post-action push failed: ${it::class.java.name}: ${it.message}") }
    }

    private fun requireModId(modId: String?): String =
        modId?.takeIf { it.isNotBlank() } ?: throw IllegalArgumentException("缺少 modId")

    /**
     * `install`: validate the address, download to a temp file **outside the mod directory**, verify
     * the digest and unpack — in that order, and each step refuses before touching `mods/`.
     *
     * The URL check is not politeness: the page supplies it, the page renders third-party mod code,
     * and an unchecked `URL.openStream()` is a request-forgery primitive
     * ([FoliaModDownloads.isAllowedUrl]). The digest is required for the same reason a package manager
     * requires one: the market publishes `download.sha256`, so a missing one means we cannot tell
     * whether we got the file the catalog described.
     */
    private fun reportInstall(line: String, label: String, actionId: String?, modId: String?) {
        val download = Json.rawField(line, "download")
        // Two shapes are accepted because the host forwards what the page sent, and the page's own
        // vocabulary is the nested `download` object (PLAN §2.3). The flat spelling is what a
        // hand-written line looks like; both resolve to the same three fields.
        val url = download?.let { Json.stringField(it, "url") } ?: Json.stringField(line, "downloadUrl")
        val sha = download?.let { Json.stringField(it, "sha256") } ?: Json.stringField(line, "sha256")
        val name = download?.let { Json.stringField(it, "fileName") } ?: Json.stringField(line, "fileName")
        if (url.isNullOrBlank()) {
            report(label, "error", "缺少 download.url，已忽略")
            return
        }
        if (!FoliaModDownloads.isAllowedUrl(url)) {
            report(
                label, "warn",
                "下载地址不是 https://${FoliaModDownloads.ALLOWED_HOSTS.joinToString(",")} 下的地址，已拒绝：$url"
            )
            return
        }
        if (sha.isNullOrBlank()) {
            // The market lists `download.sha256` for every entry; without it we would install bytes
            // we cannot attribute. Refused, not "installed anyway".
            report(label, "error", "catalog 条目缺少 sha256，无法校验，已拒绝安装" + (name?.let { "（$it）" } ?: ""))
            return
        }
        report(label, "info", "开始下载 " + (name ?: url))
        // issue #23（第二轮）：进度是**用户正在看的状态**，不是日志。用一个节流器把 5 Hz 上限与
        // 「百分比没变就不发」两件事收在一处（这条通道满了会丢最旧的 state 时钟）。
        val progress = newProgressThrottle(actionId, modId)
        val downloaded = FoliaModDownloads.fetch(
            url,
            log = ::log,
            onProgress = { received, total -> progress.emit("download", received, total) },
        ).getOrElse { failure ->
            progress.emit("done", 0L, 0L)
            report(label, "error", "下载失败：${failure.message}")
            return
        }
        try {
            val installed = modStore.install(
                downloaded,
                sha,
                onProgress = { phase, done, total -> progress.emit(phase, done, total) },
            ).getOrElse { failure ->
                progress.emit("done", 0L, 0L)
                report(label, "error", "安装失败：${failure.message}")
                return
            }
            progress.emit("done", 1L, 1L)
            report(
                label, if (installed.error == null) "info" else "warn",
                "已安装 ${installed.name} ${installed.version}" +
                    (installed.error?.let { "（注意：$it）" } ?: ""),
            )
        } finally {
            // The archive is a download artefact, not a mod: it must never accumulate next to mods
            // (and install() already deletes it on a digest mismatch).
            runCatching { downloaded.delete() }
        }
    }

    /**
     * issue #23（第二轮）：把「一次安装」的进度节流成最多 5 Hz、且只在百分比真的变了时发。
     *
     * 节流规则本身住在 [ModProgressThrottle]（独立类 + 假时钟可测）；这里只负责**出口**。
     *
     * v0.5.3：推给**两个**窗口，不只是播放页。用户是从**市场小窗**点「安装」的
     * （`onOpenModMarket` 现在开的是独立进程），进度条长在那个窗口的卡片上。只发 `bridge`
     * （播放页）时，市场窗口一条都收不到 —— 症状正是「点了下载，没有进度条」（下载其实成功了，
     * 只是没有任何反馈）。两个桥各自独立，没在跑的那个 `sendLine` 直接返回，所以这里不需要判断
     * 窗口是否开着。
     */
    private fun newProgressThrottle(actionId: String?, modId: String?): ModProgressThrottle =
        ModProgressThrottle(actionId, modId) { phase, done, total ->
            for (target in arrayOf(bridge, marketBridge)) {
                runCatching { target.sendModProgress(actionId, modId, phase, done, total) }
                    .onFailure { log("mods: progress line failed: ${it::class.java.name}: ${it.message}") }
            }
        }

    private fun reportUnit(label: String, result: Result<Unit>) {
        result.fold(
            onSuccess = { report(label, "info", "已完成") },
            onFailure = { report(label, "error", "失败：${it.message}") },
        )
    }

    /**
     * Opens the mod folder so a user can drop a zip/dir in by hand (issue #23's other install path).
     *
     * With a `modId` the mod's own directory is **selected** inside `mods/`, which is what a user who
     * just clicked "open folder" on a row expects to see; without one, the `mods/` directory itself.
     *
     * `explorer.exe` and the path are **two argv entries**, never one string: `ProcessBuilder` quotes
     * an argument only when it contains a space and wraps the whole thing, which turns a joined
     * `"/select,<path>"` into a single unrecognised argument and lands in Documents instead. See
     * [FoliaDiagnostics.logFolderCommand], which pins the same shape for the log folder.
     */
    private fun reportOpenFolder(label: String, modId: String?) {
        val dir = modStore.root
        if (!dir.isDirectory && !dir.mkdirs()) {
            report(label, "warn", "模组目录不存在且无法创建：${dir.absolutePath}")
            return
        }
        val target = modId?.takeIf { MOD_ID_PATTERN.matches(it) }?.let { File(dir, it) }?.takeIf { it.isDirectory }
        val command = if (target != null) {
            listOf("explorer.exe", "/select,", target.absolutePath)
        } else {
            listOf("explorer.exe", dir.absolutePath)
        }
        val ok = runCatching {
            ProcessBuilder(command).start()
            true
        }.getOrElse { failure ->
            log("mods: open folder failed: ${failure::class.java.name}: ${failure.message}")
            false
        }
        val landing = target ?: dir
        report(label, if (ok) "info" else "warn", "打开模组目录 ${landing.absolutePath} ok=$ok")
    }

    /**
     * Reports one action outcome to the host's log channel (`{"t":"log","level":…,"msg":…}`).
     *
     * Deliberately the existing channel: the host already mirrors `log` lines into its own log file
     * and, when verbose, into the page console. A dedicated reply message would need a new branch at
     * both ends plus a correlation id, for information the user reads exactly once — and
     * `docs/lessons.md` §3 says not to open a second transport for one feature.
     */
    private fun report(label: String, level: String, message: String) {
        log("$label -> $message")
        runCatching {
            bridge.sendLog(level, "$label -> $message")
        }.onFailure { log("mods: log line failed: ${it::class.java.name}: ${it.message}") }
    }

    /**
     * The manual-import flow: show a file chooser, then install whatever the user picked.
     *
     * **Must be called on the Swing EDT** ([FoliaPlugin.Companion.onImportModZip] does that); the
     * unpack half leaves the EDT on [modActions]. See that callback's KDoc for why the two halves run
     * on different threads.
     *
     * The chooser is built here rather than shared with [FoliaDiagnostics]'s log-folder helper: that
     * one only ever opens a directory (`Desktop.open`), while this one needs an `AcceptAllFileFilter`
     * narrowed to `.zip` plus an `OverwriteWarn`-free read path. Reusing it would mean threading a
     * mode flag through a class that has nothing to do with mods.
     *
     * Three outcomes, three different behaviours, and keeping them apart is the whole point:
     *  - **cancel / dialog failure** → `null` from the chooser, or an already-cancelled
     *    [FoliaModStore.importableArchive] → return silently. No toast, no log line the user can see:
     *    changing one's mind must never look like a failure.
     *  - **a picked file that is not a zip** → the extension filter is advisory (typed names bypass it),
     *    so say so instead of handing a `.rar` to the unzipper and reporting whatever it says.
     *  - **a real archive** → `install(archive, null)` on the worker, then re-scan/publish through the
     *    existing [pushMods] path, which also re-pushes the settings tree so an open market panel
     *    refreshes its 「已安装」 section without a restart.
     *
     * The result is reported twice on purpose: a `toast` for the user who just clicked, and a `report`
     * log line for the offline investigation (`docs/lessons.md` §1.6 — evidence over recollection).
     * The toast is only attempted when a plugin instance exists, which is guaranteed here by the
     * caller.
     */
    private fun pickAndImportModArchive() {
        val chosen = runCatching {
            val chooser = JFileChooser()
            chooser.dialogTitle = "选择要导入的模组包（.zip）"
            chooser.fileSelectionMode = JFileChooser.FILES_ONLY
            chooser.isMultiSelectionEnabled = false
            chooser.isAcceptAllFileFilterUsed = true
            // The filter narrows what is listed; it does NOT constrain a typed name (see the KDoc).
            chooser.fileFilter = FileNameExtensionFilter("模组包 (*.zip)", "zip")
            if (chooser.showOpenDialog(null) != JFileChooser.APPROVE_OPTION) null else chooser.selectedFile
        }.getOrElse { failure ->
            log("mods: import chooser failed: ${failure::class.java.name}: ${failure.message}")
            return
        }
        if (chosen == null) {
            log("mods: import cancelled by the user (nothing imported)")
            return
        }
        val archive = FoliaModStore.importableArchive(chosen)
        if (archive == null) {
            report("mods: import", "warn", "只能导入 .zip 模组包（选中的是 ${chosen.name}）")
            toast("只能导入 .zip 模组包：${chosen.name}", WorkshopApi.Ui.ToastType.Warning)
            return
        }
        val name = archive.name
        log("mods: import $name (${archive.length()} bytes) from ${archive.parentFile?.absolutePath}")
        try {
            modActions.execute { importArchive(archive, name) }
        } catch (t: Throwable) {
            // RejectedExecutionException after shutdown: the plugin is going away.
            log("mods: import dropped (${t::class.java.name})")
        }
    }

    /** One manual import, already on [modActions]. Catches everything: this thread has no supervisor. */
    private fun importArchive(archive: File, name: String) {
        val label = "mods: import $name"
        try {
            val installed = modStore.install(archive, null).getOrElse { failure ->
                report(label, "error", "导入失败：${failure.message}")
                toast("模组导入失败：${failure.message}", WorkshopApi.Ui.ToastType.Error)
                return
            }
            val warning = installed.error
            report(
                label, if (warning == null) "info" else "warn",
                "已导入 ${installed.name} ${installed.version}" + (warning?.let { "（注意：$it）" } ?: ""),
            )
            toast(
                if (warning == null) {
                    "已导入 ${installed.name} ${installed.version}"
                } else {
                    "已导入 ${installed.name} ${installed.version}（注意：$warning）"
                },
                if (warning == null) WorkshopApi.Ui.ToastType.Success else WorkshopApi.Ui.ToastType.Warning,
            )
        } catch (t: Throwable) {
            report(label, "error", "导入失败：${t::class.java.name}: ${t.message}")
            toast("模组导入失败：${t.message}", WorkshopApi.Ui.ToastType.Error)
        } finally {
            // Whatever happened, re-scan and publish: the market page's 已安装 section and the lyric
            // shelf both read the pushed list, and a failed import must not leave them stale.
            runCatching { pushMods("after manual import") }
                .onFailure { log("mods: post-import push failed: ${it::class.java.name}: ${it.message}") }
        }
    }


    /**
     * issue #23: injects the installed-mod list as a root-level `mods` member.
     *
     * Same rule as `systemFonts`: derived data, owned by the plugin (it is the only writer of the mod
     * directory), read by the settings island, and removed again by [stripInjectedMembers] before the
     * page's echo is persisted — otherwise the settings file would hold a stale copy of a fact the
     * disk already owns, with the page as a second writer (`docs/lessons.md` §3.1).
     *
     * The JSON is produced by [FoliaModStore.toJson] (one line, every string escaped) and cached in
     * [modsJson], so the five call sites that publish the tree all carry the same list without each
     * of them scanning the disk. A scan failure yields `[]` rather than leaving the previous list in
     * place: an empty list is the honest answer when the directory cannot be read.
     */
    private fun withMods(tree: String): String =
        FoliaModStore.withModsMember(tree, modsJson)

    /** Last serialised mod list; replaced by [refreshMods] (and by nothing else). */
    @Volatile
    private var modsJson: String = "[]"

    /**
     * v0.4.0: registers the two player-page transparency shortcuts.
     *
     * Both actions toggle flags in the persisted settings tree and, while a window is running, hand
     * the tree to the host; the host applies the layered-window colour key and re-posts the tree to
     * the page. The page's settings store owns the style-compatibility guard, so a style that cannot
     * render transparency (e.g. `monet`) refuses the request and re-emits the corrected tree — the
     * plugin then warns instead of leaving a shortcut that silently does nothing.
     *
     * Defaults are Ctrl+Alt+G / Ctrl+Alt+Shift+G: the host owns its own global transparency hotkeys
     * Ctrl+Alt+B → Ctrl+Alt+Y → P → Shift+B (see `docs/live-transparency.md`) and Ctrl+Alt+T is
     * already taken by another program on the reference machine, so neither may be reused here.
     */
    private fun registerTransparencyShortcuts() {
        val granted = runCatching {
            WorkshopApi.manager.isPermissionGranted(PluginPermission.KEY_BINDINGS)
        }.getOrDefault(false)
        if (!granted) {
            log("KEY_BINDINGS not granted; transparency shortcuts not registered")
            return
        }
        transparentShortcut = registerTransparencyShortcut(
            actionId = TRANSPARENT_ACTION_ID,
            title = "播放页透明背景：开 / 关",
            defaultLabel = "Ctrl+Alt+G",
            defaultShortcut = ActionShortcut(KeyEvent.VK_G, ActionShortcut.CONTROL or ActionShortcut.ALT),
            withPassthrough = false
        )
        transparentPassthroughShortcut = registerTransparencyShortcut(
            actionId = TRANSPARENT_PASSTHROUGH_ACTION_ID,
            title = "播放页透明背景 + 鼠标穿透：开 / 关",
            defaultLabel = "Ctrl+Alt+Shift+G",
            defaultShortcut = ActionShortcut(KeyEvent.VK_G, ActionShortcut.CONTROL or ActionShortcut.ALT or ActionShortcut.SHIFT),
            withPassthrough = true
        )
    }

    private fun registerTransparencyShortcut(
        actionId: String,
        title: String,
        defaultLabel: String,
        defaultShortcut: ActionShortcut,
        withPassthrough: Boolean
    ): AutoCloseable? = runCatching {
        WorkshopApi.manager.keyBindingManager.register(
            actionId = actionId,
            title = title,
            defaultShortcut = defaultShortcut,
            hasGlobal = true,
            handler = Runnable { toggleTransparency(withPassthrough) }
        )
    }.onSuccess {
        log("shortcut registered action=$actionId default=$defaultLabel global=configurable")
    }.onFailure {
        log("shortcut registration failed action=$actionId: ${it::class.java.name}: ${it.message}")
    }.getOrNull()

    /**
     * One shortcut press: compute the next flags, persist them, and push them to a running window.
     *
     * Persisting first means the choice survives a restart even when no window is open; pushing only
     * happens when the bridge is running, because the host only applies `settings` lines it receives
     * while the helper process lives (the tree is replayed on the next open anyway).
     */
    private fun toggleTransparency(withPassthrough: Boolean) {
        try {
            val current = FoliaTransparency.read(settingsTree)
            val next = if (withPassthrough) {
                FoliaTransparency.nextTransparentAndPassthrough(current)
            } else {
                FoliaTransparency.nextTransparentOnly(current)
            }
            val updated = FoliaTransparency.apply(settingsTree, current, next)
            settingsTree = updated
            settingsStore.persist(updated)
            val running = bridge.isRunning()
            if (running) {
                bridge.sendSettings(withInjectedMembers(updated))
                // Watch for the page's style-compatibility correction (see FoliaTransparency docs).
                expectedTransparency = Triple(next.transparent, next.passthrough, System.currentTimeMillis())
            }
            log("shortcut transparency: ${if (running) "applied" else "persisted"} ${FoliaTransparency.describe(next)}")
            if (!running) {
                toast(
                    "播放页透明背景：${if (next.transparent) "开" else "关"}" +
                        (if (next.passthrough) " + 鼠标穿透" else "") + "（下次打开歌词窗口生效）",
                    WorkshopApi.Ui.ToastType.Success
                )
            }
        } catch (t: Throwable) {
            log("shortcut transparency failed: ${t::class.java.name}: ${t.message}")
        }
    }

    /**
     * The page applies incoming settings through its own store, which refuses the colour-key mode for
     * styles that cannot render transparency. When it refuses it re-emits the corrected tree; compare
     * that echo with what the shortcut asked for and warn instead of leaving the user with a shortcut
     * that appears to do nothing. Echoes outside the window are unrelated setting changes.
     */
    private fun checkTransparencyExpectation(cleanTree: String) {
        val expected = expectedTransparency ?: return
        val withinWindow = System.currentTimeMillis() - expected.third <= TRANSPARENCY_ECHO_WINDOW_MS
        expectedTransparency = null
        if (!withinWindow) return
        val actual = FoliaTransparency.read(cleanTree)
        if (actual.transparent == expected.first && actual.passthrough == expected.second) return
        log(
            "shortcut transparency refused by page style: wanted=${expected.first}/${expected.second} " +
                "actual=${FoliaTransparency.describe(actual)}"
        )
        toast("当前歌词样式不支持播放页透明背景", WorkshopApi.Ui.ToastType.Warning)
    }

    /** One action for the shortcut and the tray entry: open when no session is running, otherwise close. */
    private fun toggleFoliaWindow() {
        try {
            if (bridge.isRunning()) {
                log("toggle: closing Folia window")
                bridge.stop()
            } else {
                log("toggle: opening Folia window")
                openFolia()
            }
        } catch (t: Throwable) {
            log("toggle failed: ${t::class.java.name}: ${t.message}")
        }
    }

    // -------------------------------------------------------------- window ----

    /**
     * Opens the real Folia window (native WebView2 helper) and streams playback into it.
     * Falls back to the Swing placeholder only when the helper cannot be located/spawned.
     */
    private fun openFolia() {
        bridge.settingsTree = withInjectedMembers(settingsTree)
        val started = try {
            bridge.open()
        } catch (t: Throwable) {
            log("bridge open failed: ${t::class.java.name}: ${t.message}")
            false
        }
        if (started) {
            log("Folia window requested (helper pid=${bridge.pidOrNull()})")
        } else {
            log("helper unavailable, opening Swing fallback window")
            openSwingFallbackWindow()
        }
    }

    /**
     * issue #23（第二轮）：开（或唤起）只有市场的小窗口。
     *
     * 与 [openFolia] 的差别是刻意的，不只是「少开一个全屏窗」：
     *
     *  - **没有 Swing 回退**。播放页回退成一块黑底占位是「比什么都没有强」，而一个装着空 JFrame 的
     *    「模组市场」是骗人的：用户会以为市场加载失败。打不开就只记日志。
     *  - **幂等**。进程还活着就把请求交给它（宿主自己把窗口提到前面）；再 spawn 一个会得到两个市场窗。
     *  - **先塞设置树再 open**。宿主在 `navDone` 时会 `SendSettingsToPage`，而市场面板第一帧就要读
     *    已装清单；晚一步的推送会让「已安装」先闪一个空列表。
     */
    private fun openMarketWindow() {
        marketBridge.settingsTree = withInjectedMembers(settingsTree)
        if (marketBridge.isRunning()) {
            log("mod market: window already open (pid=${marketBridge.pidOrNull()}), asking the host to re-deliver")
            // 已开着的窗口不重新 spawn：直接重推清单 + 设置树，页面那边的面板自己会跟上。
            runCatching { marketBridge.sendMods(modsJson) }
                .onFailure { log("mod market: mods re-push failed: ${it::class.java.name}: ${it.message}") }
            runCatching { marketBridge.sendSettings(withInjectedMembers(settingsTree)) }
                .onFailure { log("mod market: settings re-push failed: ${it::class.java.name}: ${it.message}") }
            return
        }
        val started = try {
            marketBridge.open()
        } catch (t: Throwable) {
            log("mod market: bridge open failed: ${t::class.java.name}: ${t.message}")
            false
        }
        if (started) {
            log("mod market: window requested (helper pid=${marketBridge.pidOrNull()})")
        } else {
            log("mod market: helper unavailable; the market window cannot open")
        }
    }

    private fun openSwingFallbackWindow() {
        SwingUtilities.invokeLater {
            try {
                swingFallbackWindow?.let { existing ->
                    if (existing.isDisplayable) {
                        existing.toFront()
                        existing.requestFocus()
                        return@invokeLater
                    }
                }
                val frame = JFrame("Folia")
                frame.isUndecorated = true
                frame.background = Color.BLACK
                frame.contentPane.background = Color.BLACK
                frame.addWindowListener(object : WindowAdapter() {
                    override fun windowClosed(e: WindowEvent) {
                        swingFallbackWindow = null
                        log("fallback window closed")
                    }
                })
                val label = JLabel("Folia (fallback)", SwingConstants.CENTER)
                label.foreground = Color(0x33, 0xDD, 0x77)
                label.font = label.font.deriveFont(48f)
                frame.contentPane.add(label)
                frame.rootPane.registerKeyboardAction(
                    { frame.dispose() },
                    KeyStroke.getKeyStroke(KeyEvent.VK_ESCAPE, 0),
                    JComponent.WHEN_IN_FOCUSED_WINDOW
                )
                val screen = Toolkit.getDefaultToolkit().screenSize
                frame.setSize(screen)
                frame.setLocation(0, 0)
                frame.isAlwaysOnTop = true
                frame.isVisible = true
                frame.requestFocus()
                swingFallbackWindow = frame
                log("fallback fullscreen window opened ($screen)")
            } catch (t: Throwable) {
                log("openSwingFallbackWindow error: ${t::class.java.name}: ${t.message}")
            }
        }
    }

    // --------------------------------------------------------------- misc ----

    /**
     * Settings trees travel to the page with a top-level `"systemFonts":[<installed families>]` member
     * so Folia's font picker can list what this machine actually has.
     *
     * The merge is deliberately dumb and cheap (see [FoliaSystemFonts.mergeSystemFontsJson]): a
     * non-object tree is returned unchanged, an existing member is overwritten in place, and a tree
     * that already carries the exact payload comes back as the same instance. It never throws, so it
     * is safe to call on every hand-off to the helper.
     */
    private fun withSystemFonts(tree: String): String = FoliaSystemFonts.mergeSystemFontsJson(tree)

    private fun toast(text: String, type: WorkshopApi.Ui.ToastType) {
        runCatching { WorkshopApi.ui.toast(text, type) }.onFailure { log("toast failed: $it") }
    }

    fun log(message: String) {
        runCatching {
            val file = File(pluginContext.pluginPath, "spw-folia.log")
            file.parentFile?.mkdirs()
            file.appendText("[${LocalDateTime.now()}] $message\n")
        }
    }

    companion object {
        /** Shown in the helper handshake until [start] forwards the real host version. */
        const val SPW_VERSION = "1.19.0"
        const val PLUGIN_VERSION = "1.0.0"

        /** How long the start-up watcher waits for PF4J to instantiate the playback extension. */
        private const val EXTENSION_WATCH_MS = 20_000L

        /**
         * v0.5.0: how long the one-shot update notice waits for SPW's first window to appear.
         *
         * Measured on this machine (1.19.3, cold start): the plugin's `start()` runs ~0.7 s BEFORE the
         * host logs `App start`, and a toast issued in that window is silently dropped — not queued,
         * not thrown. 10 s covers a cold start with a busy disk by a wide margin, and if it is ever
         * not enough the notice is simply not shown and the marker stays unwritten (retried next
         * start) instead of being burnt.
         */
        private const val NOTICE_UI_WAIT_MS = 10_000L

        /** Poll interval for [awaitUiThenShowNotice]; 50 ms is free and keeps the notice prompt. */
        private const val NOTICE_UI_POLL_MS = 50L

        /** Hook registration retries while the plugin's "started" transition settles. */
        private const val HOOK_RETRY_COUNT = 20
        private const val HOOK_RETRY_DELAY_MS = 500L

        /** v0.3.2: key-binding action id shown in SPW's shortcut settings. */
        private const val TOGGLE_ACTION_ID = "toggle-folia-visualizer"

        /**
         * issue #23 配置页入口: the host `command` that opens the mod market panel.
         *
         * Cross-language contract, and the third name in one chain (`preference_config.json`'s
         * `on_click` → this constant → `HostForm.HandleCommand` → the `ui` action the page applies).
         * A typo anywhere in it degrades to "the button does nothing", with no error on either side.
         */
        internal const val OPEN_MOD_MARKET_COMMAND = "open-mod-market"

        /** v0.4.0: player-page transparency shortcuts (see [FoliaTransparency]). */
        private const val TRANSPARENT_ACTION_ID = "toggle-transparent-player-background"
        private const val TRANSPARENT_PASSTHROUGH_ACTION_ID =
            "toggle-transparent-player-background-mouse-passthrough"

        /** How long a shortcut waits for the page's style-compatibility echo before giving up. */
        private const val TRANSPARENCY_ECHO_WINDOW_MS = 2_500L

        /** v0.4.0: 配置 page switch declared in `preference_config.json` (config.json). */
        private const val TRANSITION_ANIMATION_KEY = "transitionAnimation"

        /** issue #12: 配置 page switch that turns on the host's `--verbose-log` diagnostic stream. */
        private const val VERBOSE_LOG_KEY = "verboseLog"

        /**
         * v0.4.17 (issue #18 item 2): the root-level settings-tree member that seeds the page's own
         * 「显示播放条」 switch from the OLD `config.json` value.
         *
         * The switch itself moved to the player page's menu, and the page persists it in the settings
         * tree, so `showPlaybackBar` is no longer ours: it is stripped from nothing, injected by
         * nobody, and only ever echoed back to us for storage.
         *
         * This `…Legacy` spelling is separate because the two roles must stay distinguishable: the
         * page seeds its store from this ONCE (only while its tree has no `showPlaybackBar`), and we
         * strip it on the way back. Reusing one name would let a stale config.json value masquerade
         * as the page's live value and overwrite the user's choice on the next push.
         *
         * Kept in step with `FoliaConfigSync.SHOW_PLAYBACK_BAR_LEGACY_KEY`, which produces it.
         */
        private const val SHOW_PLAYBACK_BAR_LEGACY_KEY = "showPlaybackBarLegacy"

        /**
         * v0.4.11: 配置 page switch that shows the 救生圈 diagnostics button on the player page.
         * Default **off**; also the root-level settings-tree member the page reads.
         */
        private const val SHOW_PROBLEM_BUTTON_KEY = "showProblemButton"

        /**
         * v0.4.15: 配置 page switch that lets the 歌词样式 shelf draw live animated thumbnails.
         * Default **on**; also the root-level settings-tree member the page reads.
         *
         * Off is the cheap path: the page draws a plain glyph per style instead of importing the
         * renderer chunks, so opening 设置 costs no WebGL contexts and no memory for pictures.
         */
        private const val PREVIEW_ANIMATION_KEY = "previewAnimation"

        /**
         * issue #22 item 3: 配置 page switch 「保持屏幕唤醒」, owned by the plugin (`config.json`) and
         * injected as a root-level settings-tree member the C# host reads directly.
         *
         * Declared here as well as in `FoliaConfigSync` on purpose: that one is a `private companion`
         * constant, and the two classes only need to agree on the SPELLING, which the JVM test
         * `FoliaConfigSyncTest` pins. Widening the sync's constant to `internal` just to share a
         * string would couple two independent owners of the same literal.
         *
         * Stripped from the page's echo (see [stripInjectedMembers]): the page does not own it, so a
         * persisted copy would be a second writer for one fact.
         */
        private const val KEEP_SCREEN_AWAKE_KEY = "keepScreenAwake"

        /** Dev checkout root, used only as a fallback while assets are not packaged next to the plugin. */
        private const val DEV_ROOT = "D:/输出目录/dsh2"

        /** issue #23: the upstream `manifest.cjs` id rule, used to refuse a `modId` we cannot address. */
        private val MOD_ID_PATTERN = FoliaModStore.MOD_ID_PATTERN

        @Volatile
        private var instance: FoliaPlugin? = null

        fun devRoot(): File = File(DEV_ROOT)

        /**
         * Removes the injected members from a tree the page echoed back, before it is persisted.
         *
         * Three are stripped, and they are stripped for two different reasons:
         *  - `systemFonts` is DERIVED data (recomputed on every start); persisting it would add
         *    ~10-20 KB of names that go stale as soon as a font is installed;
         *  - `showProblemButton` / `previewAnimation` / `keepScreenAwake` are owned by the 配置 page
         *    (config.json), so keeping a copy in the settings file would give one fact two writers
         *    and let the page's echo win;
         *  - `showPlaybackBarLegacy` is a one-time MIGRATION HINT, not a setting: its value is
         *    whatever the old config.json still holds. Persisting it would freeze a stale copy into
         *    the tree and make it look like the page's own value.
         *
         * ## `mods` (issue #23) — the `systemFonts` case exactly
         *
         * The installed-mod list is owned by the plugin's mod directory and re-scanned on every start
         * and after every install/uninstall; the page only reads it to render the market page and the
         * shelf. Persisting the echo would freeze yesterday's list into the settings file and let it
         * beat the disk on the next start — the same "one fact, two writers" failure, with the extra
         * twist that the stale copy names mods that are no longer there.
         *
         * ## `keepScreenAwake` (issue #22 item 3) — same rule as `previewAnimation`
         *
         * It is a 配置 page switch, so the plugin is its only writer; the page merely receives it and
         * the C# host consumes it (`JsonUtil.ExtractRawValue(settingsRaw, "keepScreenAwake")`). If the
         * echo were persisted, the settings file would hold a value that goes stale the moment the
         * user toggles the switch — and the next start would push the stale one back.
         *
         * ## `showPlaybackBar` is deliberately NOT in that list (v0.4.17, issue #18 item 2)
         *
         * The 「显示播放条」 switch moved from the 配置 page to a menu on the player page itself.
         * That makes the PAGE the owner and this settings file its persistence, so stripping the
         * member here would silently discard every change the user makes in the new menu: the switch
         * would look live and forget itself on the next restart. This is the exact inverse of the
         * pre-v0.4.17 rule — the two must not be "harmonised" back together, which is why it is
         * spelled out.
         *
         * `internal` (not private) so a JVM test can pin both halves of that rule: the legacy hint
         * and the config-page switches are removed, the page-owned one survives. Losing either half
         * is invisible in the UI and would only show up as "my setting does not stick" from a user.
         */
        internal fun stripInjectedMembers(tree: String): String = Json.withoutMember(
            Json.withoutMember(
                Json.withoutMember(
                    Json.withoutMember(
                        Json.withoutMember(
                            FoliaSystemFonts.withoutSystemFontsJson(tree),
                            SHOW_PROBLEM_BUTTON_KEY,
                        ),
                        PREVIEW_ANIMATION_KEY,
                    ),
                    KEEP_SCREEN_AWAKE_KEY,
                ),
                SHOW_PLAYBACK_BAR_LEGACY_KEY,
            ),
            // issue #23: the mod list is DISK state owned by the plugin (the mod directory is the
            // fact). Keeping the page's echo would freeze a copy that goes stale on the next
            // install/uninstall and let the page win the next start — the exact double-writer shape
            // this function exists to prevent.
            FoliaModStore.MODS_MEMBER,
        )

        fun logStatic(message: String) {
            instance?.log(message)
        }

        /**
         * The running host's SPW version, for code that only has static access (issue #16).
         *
         * `FoliaPlaybackExtension.init {}` runs when PF4J instantiates the extension, which can be
         * before or after [start] has captured the version into a field — so this reads the live
         * `pluginContext` rather than a copy. Returns null when there is no instance yet, which
         * [FoliaPlaybackExtension] treats as 「don't touch the API」 (see its version gate).
         */
        fun spwVersionForDiagnostics(): String? =
            runCatching { instance?.pluginContext?.spwVersion }.getOrNull()

        /** issue #12: lets [FoliaDiagnostics] toast from the 配置 page button (no plugin instance needed). */
        fun toastStatic(text: String, type: WorkshopApi.Ui.ToastType) {
            val target = instance
            if (target != null) target.toast(text, type)
            else runCatching { WorkshopApi.ui.toast(text, type) }
        }

        /**
         * issue #12 增加日志功能: `preference_config.json` 「出现问题」button target.
         *
         * SPW resolves `on_click` as `<class>.<method>` and calls it with no arguments, so this has to
         * live in the companion object as a static method (see the workshop API example's
         * `MainPlugin.onExampleButtonClick`). Everything it needs comes from the running instance;
         * with no instance (button pressed while the plugin is stopped) it degrades to a toast.
         *
         * v0.4.7: the running helper's pid is forwarded so the report can tell "the window is
         * closed" (advisory) from "the window died" (worth saying). The self-check itself never
         * throws — see [FoliaDiagnostics.onReportProblem].
         */
        @JvmStatic
        @JvmName("onReportProblem")
        fun onReportProblem() {
            val target = instance
            if (target == null) {
                runCatching {
                    WorkshopApi.ui.toast(
                        "spw-folia 插件未启动，无法检查环境；请在 SPW 插件管理里启用后重启",
                        WorkshopApi.Ui.ToastType.Warning,
                    )
                }
                return
            }
            val pluginPath = File(target.pluginContext.pluginPath)
            val hostPid = runCatching { target.bridge.pidOrNull() }.getOrDefault(-1L)
            FoliaDiagnostics.onReportProblem(
                pluginPath = pluginPath,
                spwVersion = target.pluginContext.spwVersion,
                pluginVersion = target.pluginContext.pluginVersion,
                hostPid = hostPid,
            )
        }

        /**
         * issue #23 配置页入口: `preference_config.json` 「模组 → 模组市场」button target.
         *
         * ## v0.5.3（第二轮）：不再借用播放页，直接开一个只有市场的小窗口
         *
         * 用户的原话是「商店不再依赖 folia 的主界面，从配置中进入商店只弹出商店的小窗口」。旧实现
         * 是「没窗口就先 `openFolia()` 开全屏播放页，再让宿主把市场面板盖上去」—— 那正是用户不想要
         * 的：为了看一眼市场要先起一个全屏播放器，市场还只是它上面的一层遮罩。
         *
         * 现在走 [marketBridge]：第二个宿主进程，`--url` 指向 `mod-market.html?market=1`，小窗、
         * 不置顶、不透明、无开屏动画、独立 WebView2 profile。播放页是否存在完全不影响它，两者可以
         * 同时开着（各自的 `modAction` 都落到同一个串行 worker）。
         *
         * 三个细节：
         *  - **幂等**：窗口已经开着就只是把它叫到前面（宿主进程还在 = 用户还没关它）。再 spawn 一个
         *    会得到两个市场窗，而用户点的是同一个按钮。
         *  - **不弹 toast**：`WorkshopApi.ui.toast` 从配置页回调里发出时，SPW 自己的 UI 还在启动，
         *    会被静默丢掉（`docs/lessons.md` §4.2）；窗口本身出现就是反馈。
         *  - **绝不抛**：调用方是 SPW 的配置 UI 线程，`on_click` 的解析没有 try/catch。
         */
        @JvmStatic
        @JvmName("onOpenModMarket")
        fun onOpenModMarket() {
            val target = instance
            if (target == null) {
                runCatching {
                    WorkshopApi.ui.toast(
                        "spw-folia 插件未启动，无法打开模组市场；请在 SPW 插件管理里启用后重启",
                        WorkshopApi.Ui.ToastType.Warning,
                    )
                }
                return
            }
            try {
                target.openMarketWindow()
            } catch (t: Throwable) {
                target.log("mod market: open failed: ${t::class.java.name}: ${t.message}")
            }
        }

        /**
         * issue #23 配置页入口（v0.5.2 起为「模组」分区的第一项）: `preference_config.json`
         * 「模组 → 导入模组…」button target.
         *
         * The user's own words shaped the ordering of that group: 「模组市场在配置中的主要功能是能手动
         * 导入模组」 —— 手动导入是这个分区的主要入口，市场是第三个（市场页里也能装，但那是「浏览」，
         * 不是「我已经有一个 zip 了」）。So this method is the plugin's **only** archive-import path that
         * does not go through the market, and it must survive being the first thing a user tries.
         *
         * ## Threading (two different threads, and getting this backwards is invisible in tests)
         *
         *  - `JFileChooser.showOpenDialog` **must** run on the Swing EDT: it is a modal dialog that
         *    pumps its own event loop, and constructing/opening it off-EDT is the classic
         *    "dialog that never paints / frames that freeze" bug. Everything in the lambda below up to
         *    the archive decision runs on the EDT.
         *  - The unpack itself must **not**: [FoliaModStore.install] walks a zip and writes up to
         *    `MAX_TOTAL_BYTES`, and blocking the EDT for that long freezes SPW's whole settings window
         *    (the button that was just clicked included). It goes on [modActions], the same serialised
         *    worker the market's install action uses, so a manual import and a market install can never
         *    unpack into `mods/` at the same time.
         *
         * ## Cancel is not an error
         *
         * `showOpenDialog` returns `CANCEL_OPTION` when the user presses 取消/Esc/关闭, and `null` when
         * the dialog itself failed. Both mean "nothing was asked for": no toast, no log line above
         * debug level, no state change. A user who changes their mind must not be told something went
         * wrong.
         *
         * ## No digest on this path, on purpose
         *
         * `install(archive, expectedSha256 = null)`: a hand-imported zip has no published digest to
         * compare against, so the digest step is skipped — everything else inside `install` (traversal
         * canonicalisation, entry/total-size caps, manifest validation, atomic replace) still runs and
         * is now the *only* guard on these bytes. That is the agreed trade (the alternative, refusing
         * every manual import, would defeat the point of the feature).
         *
         * Never throws: SPW resolves `on_click` without a try/catch.
         */
        @JvmStatic
        @JvmName("onImportModZip")
        fun onImportModZip() {
            val target = instance
            if (target == null) {
                runCatching {
                    WorkshopApi.ui.toast(
                        "spw-folia 插件未启动，无法导入模组；请在 SPW 插件管理里启用后重启",
                        WorkshopApi.Ui.ToastType.Warning,
                    )
                }
                return
            }
            runCatching {
                SwingUtilities.invokeLater { target.pickAndImportModArchive() }
            }.onFailure { failure ->
                target.log("mods: import chooser failed: ${failure::class.java.name}: ${failure.message}")
            }
        }

        /**
         * issue #23 配置页入口: `preference_config.json` 「模组 → 打开模组文件夹」button target.
         *
         * Sibling of the market page's own 「打开模组文件夹」 button, for the case where the window
         * cannot be opened at all: the mods directory is a plain folder, so a user can drop a mod in
         * by hand without ever starting WebView2. It is also the place to look when the new first item
         * (导入模组…) refuses an archive and the user wants to see what is actually installed.
         *
         * Same two-argv rule as [FoliaDiagnostics.logFolderCommand]: `explorer.exe` and the path are
         * **separate** ProcessBuilder arguments. Joining them (or passing `"/select,<path>"`) makes
         * ProcessBuilder quote the whole thing into one unrecognised argument and Explorer lands in
         * Documents instead (`docs/lessons.md` §6).
         */
        @JvmStatic
        @JvmName("onOpenModsFolder")
        fun onOpenModsFolder() {
            val target = instance
            if (target == null) {
                runCatching {
                    WorkshopApi.ui.toast(
                        "spw-folia 插件未启动，无法定位模组文件夹；请在 SPW 插件管理里启用后重启",
                        WorkshopApi.Ui.ToastType.Warning,
                    )
                }
                return
            }
            try {
                val dir = FoliaModStore.modsRoot(File(target.pluginContext.pluginPath))
                val ok = runCatching {
                    // Two argv entries, never one joined string — see the KDoc above.
                    ProcessBuilder(listOf("explorer.exe", dir.absolutePath)).start()
                    true
                }.getOrElse { failure ->
                    target.log("mods: open folder failed: ${failure::class.java.name}: ${failure.message}")
                    false
                }
                target.log("mods: open folder ${dir.absolutePath} ok=$ok")
            } catch (t: Throwable) {
                target.log("mods: open folder failed: ${t::class.java.name}: ${t.message}")
            }
        }
    }
}
