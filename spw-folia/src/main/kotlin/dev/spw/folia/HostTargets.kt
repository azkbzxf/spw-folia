package dev.spw.folia

import java.io.File
import java.lang.reflect.Method
import java.util.zip.ZipFile

/**
 * Host-version tolerant resolution of the two SPW internals this plugin has to reach:
 *
 *  1. the "更多" flyout's item-append helper (so a `Folia` entry can be injected), and
 *  2. the theme palette that supplies the flyout's content colour.
 *
 * Why this file exists
 * --------------------
 * SPW ships as an R8-obfuscated build, so every host release renames the classes/methods we touch.
 * Up to v0.3.0 the plugin hardcoded the SPW **1.19.0** names (`ē` / `ন` / `Ⴈ`) and refused to run
 * unless `spwVersion == "1.19.0"`, so 1.19.1/1.19.2 looked "unsupported" even though the host
 * structure is identical.
 *
 * Resolution is layered, cheapest first, and every layer is *validated by reflection* before use,
 * so a stale name can never be trusted blindly:
 *
 *  1. `host-targets.json` cache (keyed by host version) written after the last successful resolve;
 *  2. built-in profiles for known host builds ([PROFILES]) — now a *fallback / regression baseline*
 *     and the zero-cost fast path on builds we already pinned by hand;
 *  3. **structural discovery** ([HostMenuDiscovery] over [HostBytecodeIndex]) — the primary path for
 *     any build the profiles do not cover. It indexes the host's own bytecode once and identifies
 *     every role by shape (call graph + parameter lists + the self-typed Kotlin default-argument
 *     bridge), never by an obfuscated name, so an R8 rename alone no longer needs a new profile.
 *     The index costs ~1.4 s on 1.19.3 (42k classes / ~27k method bodies), so it only ever runs on
 *     the background worker thread, never inside `start()`;
 *  4. the legacy classpath [scan] (pure reflection over `java.class.path`, independent of the JDK
 *     class-file API) as a second opinion when structural discovery fails.
 *
 * The result is cached next to the plugin, so the slow path runs at most once per host build.
 */
internal object HostTargets {

    /** `1.19.2`, `1.20.0-beta1` → (1,20,0). Trailing junk is ignored; null = unparsable. */
    data class Version(val major: Int, val minor: Int, val patch: Int) : Comparable<Version> {
        override fun compareTo(other: Version): Int {
            if (major != other.major) return major - other.major
            if (minor != other.minor) return minor - other.minor
            return patch - other.patch
        }

        override fun toString(): String = "$major.$minor.$patch"

        companion object {
            /** Lowest host release whose flyout/layout this plugin targets. */
            val MIN_SUPPORTED = Version(1, 19, 0)

            /**
             * First host release that has `WorkshopApi.Playback.isPlaying()` (API `0.1.0-dev24`).
             *
             * It matters that this is a **version gate and not a `runCatching` alone**: the method was
             * added as `public abstract boolean isPlaying()` with no default body (verified with
             * `javap -p` on the published jars — dev23 has no such method, dev24 declares it abstract).
             * The API is `compileOnly`, so on an older host the interface simply does not have it and a
             * direct call raises `AbstractMethodError`, which would escape `FoliaPlaybackExtension`'s
             * `init {}` and can take the whole PF4J extension down with it.
             */
            val INITIAL_PLAYING_QUERY = Version(1, 20, 0)

            private val PATTERN = Regex("""^\s*(\d+)\.(\d+)(?:\.(\d+))?""")

            fun parse(text: String?): Version? {
                if (text.isNullOrBlank()) return null
                val m = PATTERN.find(text) ?: return null
                val (a, b, c) = m.destructured
                return Version(a.toInt(), b.toInt(), c.toIntOrNull() ?: 0)
            }
        }
    }

    /**
     * Everything needed to append an item to the flyout on one host build.
     *
     * `addItemsParams` is the exact JVM parameter list `hookMethod` matches on; `scopeClass` /
     * `scopeBridge` locate the Kotlin default-argument bridge `MenuFlyoutScope.item(onClick,
     * content)`; `popupDismiss` (optional) closes the flyout after a click.
     */
    data class MenuTarget(
        val menuClass: String,
        val addItemsMethod: String,
        val addItemsParams: List<String>,
        val scopeClass: String,
        val scopeBridge: String,
        val popupStateClass: String?,
        val popupDismiss: String?,
        /**
         * Index of the `MenuFlyoutScope` argument inside [addItemsParams]. The hook callback reads
         * its receiver from here instead of hardcoding `args[5]`; structural discovery fills it in,
         * and the 1.19.x profiles all use the default (5).
         */
        val scopeParameter: Int = 5,
        /** Index of the popup-state argument inside [addItemsParams] (1.19.x: 2). */
        val popupParameter: Int = 2,
        /**
         * Optional host-native label renderer discovered structurally. Informational only: it names
         * a `BlurPopupMenu` call site, not a method on [menuClass], so it must never be reflected
         * upon as a facade method.
         */
        val labelMethod: String? = null,
        val origin: String,
    ) {
        /** `Track`, `PiscesMediaItem`, … in parameter order, for the log. */
        val shortSignature: String
            get() = addItemsParams.joinToString(", ") { it.substringAfterLast('.') }
    }

    /** `PaletteAccessor(Composer)` → palette object → `colorMethod(): Color(long)`. */
    data class PaletteTarget(
        val accessorClass: String,
        val accessorMethod: String,
        val paletteClass: String,
        val colorMethod: String,
        val origin: String,
    )

    // ------------------------------------------------------------------ profiles ----

    private const val TRACK = "com.xuncorp.voxzen.data.entity.Track"
    private const val MEDIA_ITEM = "com.xuncorp.pisces.PiscesMediaItem"
    private const val NAVIGATOR = "com.xuncorp.voxzen.ui.navigation.Navigator"
    private const val STATE = "androidx.compose.runtime.State"
    private const val COMPOSER = "androidx.compose.runtime.Composer"
    /* FUNCTION0 / FUNCTION2 曾经只被 [resolveParts] 那条写错的 bridge 形状用到（`size == 3` +
     * 第 1/2 参为 Function0/Function2）。判据改成「首参自指 + 尾部 (int, Object)」之后它们没有
     * 消费方了，所以一并删掉 —— 留着会让人以为 bridge 的形状仍然由这两个类型决定。 */
    private const val OBJECT = "java.lang.Object"
    private const val MUTABLE_STATE = "Landroidx/compose/runtime/MutableState;"

    /**
     * Known host builds, newest first. The first profile whose classes and method signatures
     * validate wins; a profile is never applied on faith.
     *
     *  - `1.19.3` (Steam, 2026-10-30): verified from `app/ffmpeg-x64.dll` — the whole file facade
     *    was renamed again (`घ`/`ะ`/`Ը` → `ɦ`/`ל`/`त`), which is why the flyout item vanished for
     *    users on that build. Signatures and the palette are unchanged.
     *  - `1.19.2` (Steam, 2026-10): verified by extracting `ffmpeg-x64.dll` and scanning classes.
     *  - `1.19.0` (Store / dev23 pairing): the original v0.1–v0.3 target.
     */
    private val PROFILES: List<MenuTarget> = listOf(
        MenuTarget(
            menuClass = "androidx.compose.ui.\u0266",              // ɦ — PlayerMoreMenuFlyoutKt
            addItemsMethod = "\u037F",                              // Ϳ
            addItemsParams = listOf(
                TRACK, MEDIA_ITEM,
                "androidx.compose.ui.\u05DC",                       // ל — PopupState
                NAVIGATOR, STATE,
                "androidx.compose.ui.\u0924",                       // त — MenuFlyoutScope
            ),
            scopeClass = "androidx.compose.ui.\u0924",
            scopeBridge = "\u037F",
            popupStateClass = "androidx.compose.ui.\u05DC",
            popupDismiss = "\u0529",
            origin = "profile:1.19.3",
        ),
        MenuTarget(
            menuClass = "androidx.compose.ui.\u0918",              // घ — PlayerMoreMenuFlyoutKt
            addItemsMethod = "\u037F",                              // Ϳ
            addItemsParams = listOf(
                TRACK, MEDIA_ITEM,
                "androidx.compose.ui.\u0E30",                       // ะ — PopupState
                NAVIGATOR, STATE,
                "androidx.compose.ui.\u0538",                       // Ը — MenuFlyoutScope
            ),
            scopeClass = "androidx.compose.ui.\u0538",
            scopeBridge = "\u037F",
            popupStateClass = "androidx.compose.ui.\u0E30",
            popupDismiss = "\u0529",
            origin = "profile:1.19.2",
        ),
        MenuTarget(
            menuClass = "androidx.compose.ui.\u0113",               // ē (U+0113)
            addItemsMethod = "\u037F",
            addItemsParams = listOf(
                TRACK, MEDIA_ITEM,
                "androidx.compose.ui.\u10A8",                       // Ⴈ
                NAVIGATOR, STATE,
                "androidx.compose.ui.\u09A8",                       // ন
            ),
            scopeClass = "androidx.compose.ui.\u09A8",
            scopeBridge = "\u037F",
            popupStateClass = "androidx.compose.ui.\u10A8",
            popupDismiss = "\u0529",
            origin = "profile:1.19.0",
        ),
    )

    /**
     * Theme palette profile. Unchanged between 1.19.0 and 1.19.2 — the More-menu builder reads
     * `ʰ.Ԩ(composer).Ԩ()` for its item content colour in both builds.
     */
    private val PALETTE_PROFILES: List<PaletteTarget> = listOf(
        PaletteTarget(
            accessorClass = "androidx.compose.ui.\u02B0",           // ʰ
            accessorMethod = "\u0528",                              // Ԩ
            paletteClass = "androidx.compose.ui.\u0374",            // ʹ
            colorMethod = "\u0528",                                 // Ԩ
            origin = "profile:1.19.x",
        ),
    )

    // -------------------------------------------------------------------- state ----

    @Volatile
    var menu: MenuTarget? = null
        private set

    @Volatile
    var palette: PaletteTarget? = null
        private set

    @Volatile
    private var loadedFor: String? = null

    /**
     * SPW 主窗口顶栏的「Folia 模式」插入点（[HostTopBarDiscovery] 的结果）。
     *
     * 与 [menu] 分开保存：顶栏入口是独立能力，定位失败只让它缺席，绝不影响「更多」菜单 / 托盘 /
     * 快捷键。与菜单共享同一次 [HostBytecodeIndex] 索引（一次启动只解析一遍宿主字节码）。
     */
    @Volatile
    var topBar: HostTopBarDiscovery.TopBarTarget? = null
        private set

    /**
     * 本宿主版本是否**已经尝试过**顶栏入口的结构发现。
     *
     * 旧宿主（结构不匹配）上 discover 会失败并永久返回 null；如果没有这个标记，quickLoad
     * 每次都因为 topBar 为空而返回 false，deepResolve 就会在每次启动重复索引 110 MB 宿主字节码。
     * 写缓存时该标记总被写为 true，旧版本缓存（没有这个字段）读出来是 false，因此升级后只会补扫一次。
     */
    @Volatile
    private var topBarChecked: Boolean = false

    private val lock = Any()

    /** Scan diagnostics, appended to the plugin log when resolution fails. */
    @Volatile
    var lastDiagnostics: String = ""
        private set

    // -------------------------------------------------------------------- entry ----

    /**
     * Fast path: cache file, then built-in profiles — no bytecode index and no classpath scan, so it
     * is cheap enough to run inside `start()`.
     *
     * The cache is always re-validated by reflection, so a stale file can never inject a wrong
     * target. Returns false when neither layer validates: the caller then resolves on a background
     * thread via [deepResolve], which is where structural discovery lives.
     */
    fun quickLoad(pluginDir: File?, spwVersion: String, log: (String) -> Unit): Boolean {
        synchronized(lock) {
            if (loadedFor == spwVersion && menu != null && (topBar != null || topBarChecked)) return true
            if (loadedFor != spwVersion) {
                loadedFor = spwVersion
                menu = null
                topBar = null
                topBarChecked = false
            }

            // The palette is independent of the menu target: a known 1.19.x palette profile stays
            // valid even when no menu profile matches, and without it the item merely falls back to
            // a constant colour. Resolve it first, then let a cache hit override it.
            if (palette == null) {
                palette = PALETTE_PROFILES.firstOrNull { validatePalette(it) }
            }

            val cached = readCache(pluginDir, spwVersion)
            if (cached != null && validateMenu(cached.menu)) {
                menu = cached.menu
                cached.palette?.takeIf { validatePalette(it) }?.let { palette = it }
                val cachedTopBarRaw = cached.topBar
                val cachedTopBar = cachedTopBarRaw?.takeIf { validateTopBar(it) }
                topBar = cachedTopBar
                // A cached target that no longer passes reflection validation must trigger a rescan
                // (topBarChecked=false); only "checked and found nothing" stays checked.
                topBarChecked = cachedTopBar != null ||
                    (cached.topBarChecked && cachedTopBarRaw == null)
                log("host menu ${cached.menu.origin}: ${cached.menu.menuClass}.${cached.menu.addItemsMethod}(${cached.menu.shortSignature})")
                palette?.let { log("host palette ${it.origin}: ${it.paletteClass}.${it.colorMethod}()") }
                cachedTopBar?.let { log("host top bar ${it.origin}: ${it.summary}") }
                // 菜单已经可用；旧缓存没有检查过顶栏时返回 false，让后台 worker 用同一次索引补扫
                // 顶栏并把结果写回缓存（菜单 hook 由 worker 安装，仅首次升级多等一次索引）。
                return cachedTopBar != null || topBarChecked
            }
            if (cached != null) {
                log("cached host menu target for $spwVersion no longer validates; re-resolving")
                topBar = null
                topBarChecked = false
            }

            val profile = PROFILES.firstOrNull { validateMenu(it) }
            if (profile != null) {
                menu = profile
                log("host menu ${profile.origin}: ${profile.menuClass}.${profile.addItemsMethod}(${profile.shortSignature})")
                palette?.let { log("host palette ${it.origin}: ${it.paletteClass}.${it.colorMethod}()") }
                // 内置 profile 只覆盖菜单/调色板；顶栏入口只能靠结构发现。返回 false 让后台 worker
                // 补跑一次 deepResolve（里面会复用同一个索引尝试顶栏），结果写入缓存。
                return false
            }
            return false
        }
    }

    /**
     * Slow path: resolve an unknown host build on a background thread.
     *
     * Structural discovery ([HostMenuDiscovery] over [HostBytecodeIndex]) runs first — it identifies
     * every role by call-graph shape, so an R8 rename alone no longer needs a new profile. The legacy
     * reflection-only [scan] stays as a second opinion (it does not depend on the JDK class-file API,
     * so it still works if the index cannot parse some host build).
     *
     * Both results pass the same [validateMenu] reflection gate, and a structural result is also
     * compared with any built-in profile that still validates: the profiles are the regression
     * baseline, so a disagreement means one of the two paths is wrong and must be logged.
     *
     * @param hostClass `WorkshopApi.instance.javaClass` — the host's own class, used to locate its
     *   code source. `null` falls back to `java.class.path` (tests, unusual launches).
     */
    fun deepResolve(
        pluginDir: File?,
        spwVersion: String,
        hostClass: Class<*>?,
        log: (String) -> Unit,
    ): MenuTarget? {
        synchronized(lock) {
            if (menu != null && (topBar != null || topBarChecked)) return menu
            val existingMenu = menu

            structuralResolve(hostClass, log)?.let { resolved ->
                menu = resolved.menu
                resolved.palette?.let { palette = it }
                topBar = resolved.topBar?.takeIf { validateTopBar(it) }
                topBarChecked = true
                lastDiagnostics = resolved.diagnostics
                writeCache(pluginDir, spwVersion, resolved.menu, palette, resolved.report, resolved.topBar)
                return resolved.menu
            }
            if (existingMenu != null) {
                // 菜单来自缓存/内置 profile 且已通过反射校验；这次只是为顶栏补扫，结构发现失败
                // 不推翻已经可用的菜单。
                topBarChecked = true
                writeCache(pluginDir, spwVersion, existingMenu, palette, null, null)
                return existingMenu
            }

            val started = System.currentTimeMillis()
            val scanned = runCatching { scan(log) }.getOrElse { failure ->
                log("host scan failed: ${failure::class.java.name}: ${failure.message}")
                null
            }
            val took = System.currentTimeMillis() - started
            if (scanned == null) {
                log("host scan found no flyout helper (${took}ms) $lastDiagnostics")
                return null
            }
            if (!validateMenu(scanned)) {
                log("host scan candidate failed validation: ${scanned.menuClass}.${scanned.addItemsMethod} " +
                    "(${scanned.shortSignature}) (${took}ms)")
                return null
            }
            menu = scanned
            topBar = null
            topBarChecked = true
            if (scanned.popupDismiss == null) {
                log("host scan: flyout dismiss unresolved; the popup may stay open behind the Folia window")
            }
            log("host menu scan: ${scanned.menuClass}.${scanned.addItemsMethod}(${scanned.shortSignature}) " +
                "scope=${scanned.scopeClass}.${scanned.scopeBridge} (${took}ms)")
            writeCache(pluginDir, spwVersion, scanned, palette, null, null)
            return scanned
        }
    }

    /** Backwards-compatible overload: no host class, structural discovery falls back to the classpath. */
    fun deepResolve(pluginDir: File?, spwVersion: String, log: (String) -> Unit): MenuTarget? =
        deepResolve(pluginDir, spwVersion, null, log)

    // ------------------------------------------------------- structural discovery ----

    /** A structural result plus the numbers worth persisting in `host-targets.json`. */
    private class Structural(
        val menu: MenuTarget,
        val palette: PaletteTarget?,
        val report: StructuralReport,
        val diagnostics: String,
        val topBar: HostTopBarDiscovery.TopBarTarget?,
    )

    private class StructuralReport(
        val indexMs: Long,
        val bodies: Int,
        val candidateCounts: Map<String, Int>,
        val diagnostics: List<String>,
    )

    /**
     * Index the host's bytecode and discover the flyout targets structurally.
     *
     * Returns null (never throws) when the index or the discovery fails; the caller falls back to
     * [scan]. Every failure is logged with the per-role candidate census from the discovery
     * exception, because that is the only useful information a user report can carry.
     */
    private fun structuralResolve(hostClass: Class<*>?, log: (String) -> Unit): Structural? {
        // The host class is authoritative: [HostBytecodeIndex.read] resolves its code source (or the
        // class resource) itself, which is what works on shipped builds where the only classpath
        // entry is a single polyglot `ffmpeg-x64.dll`.
        if (hostClass != null) {
            structuralResolveFrom(hostClass.name, { HostBytecodeIndex.read(hostClass) }, log)?.let { return it }
            // Still try the classpath: an unreadable code source is not a reason to give up on a
            // build the reflection-only scan might still resolve.
            log("host structural index from ${hostClass.name} failed; falling back to java.class.path")
        }
        return structuralResolveClasspath(log)
    }

    /** Classpath fallback: try each `java.class.path` entry as a host image, archives first. */
    private fun structuralResolveClasspath(log: (String) -> Unit): Structural? {
        val roots = System.getProperty("java.class.path").orEmpty()
            .split(File.pathSeparatorChar)
            .filter { it.isNotBlank() }
            .map(::File)
            .filter { it.exists() }
            // The shipped host is one zip-in-a-`.dll` (~110 MB) and it is the only huge entry on the
            // classpath, so size ordering skips the plugin's own classes and the stdlib jar without
            // paying for a pointless index attempt on each of them.
            .sortedWith(compareByDescending<File> { it.isFile }.thenByDescending { it.length() })
        log("host structural index: no usable host class, probing ${roots.size} classpath entr(y/ies)")
        for (root in roots) {
            structuralResolveFrom(root.name, { HostBytecodeIndex.read(root) }, log)?.let { return it }
        }
        if (roots.isEmpty()) {
            lastDiagnostics = "structural: 无法定位宿主代码来源（classpath 无可用条目）"
            log("host structural discovery failed: ${lastDiagnostics}")
        }
        return null
    }

    private inline fun structuralResolveFrom(
        label: String,
        read: () -> HostBytecodeIndex.Index,
        log: (String) -> Unit,
    ): Structural? {
        val started = System.currentTimeMillis()
        val index = runCatching { read() }.getOrElse { failure ->
            log("host structural index failed for $label: ${failure::class.java.name}: ${failure.message}")
            lastDiagnostics = "structural index failed ($label): ${failure.message}"
            return null
        }
        val indexMs = System.currentTimeMillis() - started
        val bodies = index.bodies.size
        log("host structural index: $label: $bodies method bodies (${indexMs}ms)")

        val discovery = runCatching { HostMenuDiscovery.discover(index) }.getOrElse { failure ->
            val message = failure.message ?: failure::class.java.name
            log("host structural discovery failed for $label: $message")
            lastDiagnostics = "structural ($label): $message"
            return null
        }

        val menu = adaptMenu(discovery.menu)
        if (!validateMenu(menu)) {
            log("host structural candidate failed validation: ${menu.menuClass}.${menu.addItemsMethod} " +
                "(${menu.shortSignature}) scope=${menu.scopeClass}.${menu.scopeBridge}")
            lastDiagnostics = "structural candidate failed validation: ${menu.menuClass}.${menu.addItemsMethod}"
            return null
        }
        val paletteTarget = discovery.palette?.let(::adaptPalette)?.takeIf { validatePalette(it) }
        if (paletteTarget == null) {
            log("host structural palette unresolved; the Folia item falls back to its constant colour")
        }

        // 顶栏「Folia 模式」入口：与菜单共享这一次索引。结构不匹配（旧宿主 / 宿主改版）只让
        // 该入口缺席并记一行日志，绝不连累已经定位成功的菜单。
        val topBarTarget = runCatching { HostTopBarDiscovery.discover(index) }.getOrElse { failure ->
            log("host top bar discovery unresolved for $label: ${failure.message ?: failure::class.java.name}")
            null
        }?.takeIf { validateTopBar(it) }
        topBarTarget?.let {
            log(
                "host top bar structural: ${it.captionClass}.${it.captionMethod}() @ ${it.captionCaller} " +
                    "control=${it.captionControlClass}.${it.captionControlMethod}"
            )
        }

        // Cross-check against the built-in profile: on a known build both paths must agree exactly,
        // and on a new build the profile simply no longer validates (so there is nothing to compare).
        val baseline = PROFILES.firstOrNull { validateMenu(it) }
        if (baseline != null) {
            val sameNames = baseline.menuClass == menu.menuClass &&
                baseline.addItemsMethod == menu.addItemsMethod &&
                baseline.scopeClass == menu.scopeClass &&
                baseline.scopeBridge == menu.scopeBridge &&
                baseline.popupStateClass == menu.popupStateClass &&
                baseline.popupDismiss == menu.popupDismiss
            val sameIndices = baseline.scopeParameter == menu.scopeParameter &&
                baseline.popupParameter == menu.popupParameter
            if (sameNames && sameIndices) {
                log("host structural matches regression baseline ${baseline.origin}")
            } else {
                log(
                    "WARNING: structural discovery disagrees with ${baseline.origin}: " +
                        "structural=${menu.menuClass}.${menu.addItemsMethod} " +
                        "scope=${menu.scopeClass}.${menu.scopeBridge} popup=${menu.popupStateClass}/${menu.popupDismiss} " +
                        "indices=${menu.scopeParameter}/${menu.popupParameter} vs " +
                        "baseline=${baseline.menuClass}.${baseline.addItemsMethod} " +
                        "scope=${baseline.scopeClass}.${baseline.scopeBridge} popup=${baseline.popupStateClass}/${baseline.popupDismiss} " +
                        "indices=${baseline.scopeParameter}/${baseline.popupParameter}; trusting structural"
                )
            }
        }

        log(
            "host menu structural: ${menu.menuClass}.${menu.addItemsMethod}(${menu.shortSignature}) " +
                "scope=${menu.scopeClass}.${menu.scopeBridge} (${indexMs}ms, $bodies bodies)"
        )
        paletteTarget?.let {
            log("host palette structural: ${it.paletteClass}.${it.colorMethod}() via ${it.accessorClass}.${it.accessorMethod}")
        }

        val counts = discovery.candidateCounts.entries.joinToString(",") { "${it.key}=${it.value}" }
        val report = StructuralReport(indexMs, bodies, discovery.candidateCounts, discovery.diagnostics)
        val diagnostics = "structural(indexMs=$indexMs bodies=$bodies candidates=[$counts]) " +
            discovery.diagnostics.joinToString("; ")
        return Structural(menu, paletteTarget, report, diagnostics, topBarTarget)
    }

    /** `HostMenuDiscovery.MenuTarget` → this file's target, tagging the origin and indices. */
    private fun adaptMenu(target: HostMenuDiscovery.MenuTarget): MenuTarget = MenuTarget(
        menuClass = target.menuClass,
        addItemsMethod = target.addItemsMethod,
        addItemsParams = target.addItemsParams,
        scopeClass = target.scopeClass,
        scopeBridge = target.scopeBridge,
        popupStateClass = target.popupStateClass,
        popupDismiss = target.popupDismiss,
        scopeParameter = target.scopeParameter,
        popupParameter = target.popupParameter,
        labelMethod = target.labelMethod,
        origin = "structural",
    )

    private fun adaptPalette(target: HostMenuDiscovery.PaletteTarget): PaletteTarget = PaletteTarget(
        accessorClass = target.accessorClass,
        accessorMethod = target.accessorMethod,
        paletteClass = target.paletteClass,
        colorMethod = target.colorMethod,
        origin = "structural",
    )

    // -------------------------------------------------------------- validation ----

    private fun validateMenu(target: MenuTarget): Boolean = runCatching {
        // The hook indexes the callback arguments with these, so an out-of-range index is just as
        // unusable as a wrong class name — reject it before anything is registered.
        if (target.scopeParameter !in target.addItemsParams.indices) return false
        /* `popupParameter` 从 SPW 1.20 起是可选的（-1）：那个版本的 builder 不再接收 popup state，
         * 见 `HostMenuDiscovery` 第 6–7 步。这里不能要求它一定在范围内 —— 那会把 1.20 上唯一正确
         * 的候选判成失败（实测日志：`candidate failed validation: androidx.compose.ui.ཌྷ.Ϳ ...`，
         * 参数表与服务全对，只因 popup 缺席）。
         *
         * 纪律不变：**要么 -1，要么必须落在范围内**。其它值（越界但不是 -1）仍然是坏数据。 */
        if (target.popupParameter != -1 && target.popupParameter !in target.addItemsParams.indices) return false
        if (target.addItemsParams[target.scopeParameter] != target.scopeClass) return false

        val menuClass = Class.forName(target.menuClass)
        menuClass.declaredMethods.firstOrNull { m ->
            m.name == target.addItemsMethod &&
                m.parameterTypes.map { it.name } == target.addItemsParams
        } ?: return false

        val scopeClass = Class.forName(target.scopeClass)
        if (!scopeClass.isInterface) return false
        /* bridge 的形状：静态、第一参数是 scope 自己、**最后两个是 `(int, Object)`**（Kotlin 默认参数
         * 尾部）、返回 void。
         *
         * 以前这里写「恰好 3 个参数（scope, Function0, Function2）」—— 那是**接口方法**的形状，不是
         * `item$default` 的。1.19 上 `item$default` 就已经是 5 个参数，1.20 变成 10 个
         * `(scope, Function2, Function0, Modifier, Function2, Function2, Z, Z, int, Object)`。
         * 写死 3 会让每个版本的验证都失败，而失败的后果是**正确的候选被丢掉**。 */
        val bridge = scopeClass.declaredMethods.firstOrNull { m ->
            val params = m.parameterTypes
            m.name == target.scopeBridge &&
                java.lang.reflect.Modifier.isStatic(m.modifiers) &&
                params.size >= 4 &&
                params[0] == scopeClass &&
                params[params.size - 1].name == OBJECT &&
                params[params.size - 2] == Integer.TYPE
        } ?: return false
        bridge.returnType == Void.TYPE
    }.getOrDefault(false)

    private fun validatePalette(target: PaletteTarget): Boolean = runCatching {
        val accessor = Class.forName(target.accessorClass)
        val method: Method = accessor.declaredMethods.firstOrNull { m ->
            m.name == target.accessorMethod &&
                java.lang.reflect.Modifier.isStatic(m.modifiers) &&
                m.parameterTypes.size == 1 &&
                m.parameterTypes[0].name == COMPOSER
        } ?: return false
        method.returnType.name == target.paletteClass &&
            method.returnType.declaredMethods.any {
                it.name == target.colorMethod && it.parameterCount == 0 &&
                    it.returnType == Long::class.javaPrimitiveType
            }
    }.getOrDefault(false)

    /** 顶栏入口缓存/发现结果的反射护栏；失败只意味着「不注册这个入口」。 */
    private fun validateTopBar(target: HostTopBarDiscovery.TopBarTarget): Boolean =
        HostTopBarDiscovery.validate(target)

    // ---------------------------------------------------------------- the scan ----

    /**
     * Walks `java.class.path` looking for the flyout helper.
     *
     * The zip **entry names of the SPW jar cannot be trusted** (several entries are aliased under a
     * name that differs from the class they contain), so every candidate is identified by the
     * value parsed out of the class file itself, never by its path.
     */
    private fun scan(log: (String) -> Unit): MenuTarget? {
        val classPath = System.getProperty("java.class.path").orEmpty()
        val roots = classPath.split(File.pathSeparatorChar).filter { it.isNotBlank() }
        log("host scan: ${roots.size} classpath entr(y/ies) [${roots.joinToString()}], matching by shape")

        val menuHits = ArrayList<MenuTarget>()
        val paletteHits = ArrayList<PaletteTarget>()
        var scanned = 0
        var parsed = 0

        fun consider(bytes: ByteArray) {
            scanned++
            val text = String(bytes, Charsets.ISO_8859_1)
            val maybeMenu = text.contains("com/xuncorp/voxzen/data/entity/Track")
            val maybePalette = text.contains(MUTABLE_STATE)
            val maybeAccessor = text.contains("(L$COMPOSER;)Landroidx/compose/ui/")
            if (!maybeMenu && !maybePalette && !maybeAccessor) return
            val cls = runCatching { parseClass(bytes) }.getOrNull() ?: return
            parsed++
            if (maybeMenu) menuHits += menuCandidates(cls)
            if (maybePalette) paletteColour(cls)?.let { paletteHits += it }
            if (maybeAccessor) paletteAccessor(cls)?.let { paletteHits += it }
        }

        for (root in roots) {
            val file = File(root)
            when {
                file.isDirectory -> file.walkTopDown()
                    .filter { it.isFile && it.name.endsWith(".class") }
                    .forEach { entry -> runCatching { consider(entry.readBytes()) } }

                file.isFile -> runCatching {
                    ZipFile(file).use { zip ->
                        for (entry in zip.entries()) {
                            val name = entry.name
                            if (!name.endsWith(".class")) continue
                            if (name.startsWith("META-INF/versions/")) continue
                            if (name == "module-info.class") continue
                            val bytes = zip.getInputStream(entry).use { it.readBytes() }
                            runCatching { consider(bytes) }
                        }
                    }
                }
            }
        }

        if (palette == null) {
            palette = pickPalette(paletteHits)?.takeIf { validatePalette(it) }
            palette?.let { log("host palette scan: ${it.paletteClass}.${it.colorMethod}() via ${it.accessorClass}") }
        }

        lastDiagnostics = "(classes=$scanned parsed=$parsed menuHits=${menuHits.size} paletteHits=${paletteHits.size})"

        for (candidate in menuHits) {
            val resolved = resolveParts(candidate) ?: continue
            if (validateMenu(resolved)) return resolved
        }
        return null
    }

    /** Every 6-argument method that looks like the flyout's "add the four items" helper. */
    private fun menuCandidates(cls: ParsedClass): List<MenuTarget> {
        val out = ArrayList<MenuTarget>(1)
        for (method in cls.methods) {
            val params = parameterTypes(method.desc) ?: continue
            if (params.size != 6) continue
            if (params[0] != TRACK || params[1] != MEDIA_ITEM) continue
            if (params[3] != NAVIGATOR || params[4] != STATE) continue
            if (!params[2].startsWith("androidx.compose.ui.")) continue
            if (!params[5].startsWith("androidx.compose.ui.")) continue
            out += MenuTarget(
                // `ParsedClass.name` is the raw `this_class` value, i.e. the JVM *internal* form
                // with '/' separators (`androidx/compose/ui/ɦ`). Every consumer of `menuClass`
                // (validateMenu's Class.forName, the hook registrar, the cache file) expects the
                // binary dotted form, so convert here — before v0.4.4 this was passed through raw,
                // which made validateMenu throw ClassNotFoundException and the whole scan report
                // "found no flyout helper" on every unknown host build.
                menuClass = cls.name.replace('/', '.'),
                addItemsMethod = method.name,
                addItemsParams = params,
                scopeClass = "",
                scopeBridge = "",
                popupStateClass = null,
                popupDismiss = null,
                origin = "scan",
            )
        }
        return out
    }

    /**
     * Splits the two `androidx.compose.ui.*` parameters into (MenuFlyoutScope, PopupState) by
     * looking for the interface that carries the Kotlin default-argument item bridge.
     */
    private fun resolveParts(candidate: MenuTarget): MenuTarget? {
        val uiParams = listOf(candidate.addItemsParams[2], candidate.addItemsParams[5])
        for (name in uiParams) {
            val scopeClass = runCatching { Class.forName(name) }.getOrNull() ?: continue
            if (!scopeClass.isInterface) continue
            val bridge = scopeClass.declaredMethods.firstOrNull { m ->
                java.lang.reflect.Modifier.isStatic(m.modifiers) &&
                    m.returnType == Void.TYPE &&
                    /* 与 [validateMenu] 的判据**必须逐字一致**。
                     *
                     * 这里曾经写 `parameterTypes.size == 3` + 第 1/2 参为 `(Function0, Function2)`，
                     * 那是**接口方法** `item(onClick, content)` 的形状，不是 `item$default` 的：
                     * `item$default` 是「全部参数 + 尾部 `(int, Object)`」的静态 bridge，1.19 上已是
                     * 5 参、1.20 变成 10 参 `(scope, Function2, Function0, Modifier, Function2,
                     * Function2, Z, Z, int, Object)`。
                     *
                     * 后果不是抛错，而是这条 `scan()` 兜底层**恒不命中** —— `deepResolve` 把它当
                     * 「结构发现的第二意见」，它却永远给不出第二意见，而失败日志只写「could not
                     * locate the 更多 flyout」，看不出「scan 是因为形状写错才没命中」。这正是
                     * 反混淆建议要避免的那种「看起来有兜底、其实是死的」。（审计 M4） */
                    m.parameterTypes.size >= 4 &&
                    m.parameterTypes[0] == scopeClass &&
                    m.parameterTypes[m.parameterTypes.size - 2] == Integer.TYPE &&
                    m.parameterTypes[m.parameterTypes.size - 1].name == OBJECT
            } ?: continue
            val other = uiParams.first { it != name }
            return candidate.copy(
                scopeClass = name,
                scopeBridge = bridge.name,
                popupStateClass = other,
                popupDismiss = resolveDismiss(other),
            )
        }
        return null
    }

    /**
     * `PopupState.dismiss()` — a no-arg void method. 1.19.x exposes two (`show`/`dismiss`), so the
     * known obfuscated name is preferred; when a build renames both we leave it unresolved rather
     * than invoke the wrong one (a flyout left open behind the fullscreen Folia window is cosmetic).
     */
    private fun resolveDismiss(popupClass: String): String? {
        val cls = runCatching { Class.forName(popupClass) }.getOrNull() ?: return null
        val candidates = cls.methods.filter {
            it.parameterCount == 0 && it.returnType == Void.TYPE &&
                !java.lang.reflect.Modifier.isStatic(it.modifiers)
        }
        if (candidates.isEmpty()) return null
        candidates.firstOrNull { it.name == "\u0529" }?.let { return it.name }
        return if (candidates.size == 1) candidates[0].name else null
    }

    // --------------------------------------------------------------- palette ----

    private fun paletteColour(cls: ParsedClass): PaletteTarget? {
        if (cls.mutableStateFields < 5) return null
        val getters = cls.methods.filter { it.desc == "()J" && !it.isStatic }
        if (getters.size < 5) return null
        // Content colour: the known 1.19.x accessor when present, else the second colour getter —
        // the palette's constructor order (background first, content second) has not changed
        // between 1.19.0 and 1.19.2, and this is only a fallback for unknown future builds.
        val content = getters.firstOrNull { it.name == "\u0528" } ?: getters.getOrNull(1) ?: return null
        return PaletteTarget(
            accessorClass = "",
            accessorMethod = "",
            paletteClass = cls.name,
            colorMethod = content.name,
            origin = "scan",
        )
    }

    private fun paletteAccessor(cls: ParsedClass): PaletteTarget? {
        val accessor = cls.methods.firstOrNull {
            it.isStatic && it.desc.startsWith("(L$COMPOSER;)Landroidx/compose/ui/") && it.desc.endsWith(";")
        } ?: return null
        val paletteClass = returnType(accessor.desc) ?: return null
        return PaletteTarget(
            accessorClass = cls.name,
            accessorMethod = accessor.name,
            paletteClass = paletteClass,
            colorMethod = "",
            origin = "scan",
        )
    }

    /** Pairs a scanned accessor with a scanned palette (they live in separate classes). */
    private fun pickPalette(hits: List<PaletteTarget>): PaletteTarget? {
        val cores = hits.filter { it.accessorClass.isEmpty() && it.colorMethod.isNotEmpty() }
        val accessors = hits.filter { it.accessorClass.isNotEmpty() }
        for (accessor in accessors) {
            val core = cores.firstOrNull { it.paletteClass == accessor.paletteClass } ?: continue
            return core.copy(
                accessorClass = accessor.accessorClass,
                accessorMethod = accessor.accessorMethod,
            )
        }
        return null
    }

    // ------------------------------------------------------------ class files ----

    private class ParsedMethod(val name: String, val desc: String, val isStatic: Boolean)

    private class ParsedClass(
        val name: String,
        val methods: List<ParsedMethod>,
        val mutableStateFields: Int,
    )

    /**
     * Minimal class-file reader: constant pool, this_class, fields (MutableState count) and
     * methods. Returns null for anything it does not fully understand — never throws.
     */
    private fun parseClass(bytes: ByteArray): ParsedClass? {
        if (bytes.size < 16 || u4(bytes, 0) != 0xCAFEBABE.toInt()) return null
        var i = 8
        val cpCount = u2(bytes, i)
        i += 2
        val utf = HashMap<Int, String>()
        val classRef = HashMap<Int, Int>()
        var index = 1
        while (index < cpCount) {
            when (val tag = bytes[i].toInt() and 0xFF) {
                1 -> {
                    val len = u2(bytes, i + 1)
                    utf[index] = String(bytes, i + 3, len, Charsets.UTF_8)
                    i += 3 + len
                }

                7 -> {
                    classRef[index] = u2(bytes, i + 1)
                    i += 3
                }

                8, 16, 19, 20 -> i += 3
                15 -> i += 4
                3, 4, 9, 10, 11, 12, 17, 18 -> i += 5
                5, 6 -> {
                    i += 9
                    index++
                }

                else -> return null
            }
            index++
        }

        val thisIndex = u2(bytes, i + 2)
        val nameIndex = classRef[thisIndex] ?: return null
        val className = utf[nameIndex] ?: return null
        i += 6
        val interfaces = u2(bytes, i)
        i += 2 + 2 * interfaces

        var mutableStates = 0
        val fieldCount = u2(bytes, i)
        i += 2
        repeat(fieldCount) {
            val descIndex = u2(bytes, i + 4)
            if (utf[descIndex] == MUTABLE_STATE) mutableStates++
            i += 6
            val attrs = u2(bytes, i)
            i += 2
            repeat(attrs) {
                val len = u4(bytes, i + 2)
                i += 6 + len
            }
        }

        val methods = ArrayList<ParsedMethod>(16)
        val methodCount = u2(bytes, i)
        i += 2
        repeat(methodCount) {
            val access = u2(bytes, i)
            val mName = utf[u2(bytes, i + 2)] ?: return null
            val mDesc = utf[u2(bytes, i + 4)] ?: return null
            val isStatic = access and 0x0008 != 0
            i += 6
            val attrs = u2(bytes, i)
            i += 2
            repeat(attrs) {
                val len = u4(bytes, i + 2)
                i += 6 + len
            }
            methods += ParsedMethod(mName, mDesc, isStatic)
        }
        return ParsedClass(className, methods, mutableStates)
    }

    private fun u2(b: ByteArray, at: Int): Int =
        ((b[at].toInt() and 0xFF) shl 8) or (b[at + 1].toInt() and 0xFF)

    private fun u4(b: ByteArray, at: Int): Int =
        ((b[at].toInt() and 0xFF) shl 24) or
            ((b[at + 1].toInt() and 0xFF) shl 16) or
            ((b[at + 2].toInt() and 0xFF) shl 8) or
            (b[at + 3].toInt() and 0xFF)

    private fun returnType(desc: String): String? {
        val close = desc.indexOf(')')
        if (close < 0 || close + 1 >= desc.length) return null
        val ret = desc.substring(close + 1)
        if (!ret.startsWith("L") || !ret.endsWith(";")) return null
        return ret.substring(1, ret.length - 1).replace('/', '.')
    }

    private fun parameterTypes(desc: String): List<String>? {
        if (!desc.startsWith("(")) return null
        val out = ArrayList<String>(8)
        var i = 1
        while (i < desc.length && desc[i] != ')') {
            when (desc[i]) {
                'L' -> {
                    val end = desc.indexOf(';', i)
                    if (end < 0) return null
                    out += desc.substring(i + 1, end).replace('/', '.')
                    i = end + 1
                }

                '[' -> {
                    val start = i
                    while (i < desc.length && desc[i] == '[') i++
                    if (i < desc.length && desc[i] == 'L') {
                        val end = desc.indexOf(';', i)
                        if (end < 0) return null
                        out += desc.substring(start, end + 1).replace('/', '.')
                        i = end + 1
                    } else if (i < desc.length) {
                        out += desc.substring(start, i + 1)
                        i++
                    } else {
                        return null
                    }
                }

                'Z', 'B', 'C', 'S', 'I', 'J', 'F', 'D' -> {
                    out += when (desc[i]) {
                        'Z' -> "boolean"
                        'B' -> "byte"
                        'C' -> "char"
                        'S' -> "short"
                        'I' -> "int"
                        'J' -> "long"
                        'F' -> "float"
                        else -> "double"
                    }
                    i++
                }

                else -> return null
            }
        }
        return if (i < desc.length) out else null
    }

    // ------------------------------------------------------------------ cache ----

    private const val CACHE_FILE = "host-targets.json"

    /**
     * Unique cache key for the resolved palette.
     *
     * Deliberately *not* `palette`: the structural diagnostics block also contains a `"palette"`
     * candidate count, and `Json.rawField` matches the first occurrence in the text, so the two
     * would collide when the diagnostic block is written before the palette.
     */
    private const val PALETTE_KEY = "paletteTarget"

    /**
     * A cache hit: the menu target, the palette the resolving layer paired with it, and the top-bar
     * entry. [topBarChecked] records that a build which already ran the top-bar discovery wrote
     * this file — its absence in an older cache is what triggers the one-off backfill scan.
     */
    private class Cached(
        val menu: MenuTarget,
        val palette: PaletteTarget?,
        val topBar: HostTopBarDiscovery.TopBarTarget?,
        val topBarChecked: Boolean,
    )

    /**
     * Reads `host-targets.json`. Both halves are returned as-is: the caller validates them by
     * reflection before use (a cache written by another host build or by a buggy release must never
     * be trusted on its own).
     */
    private fun readCache(pluginDir: File?, spwVersion: String): Cached? {
        val file = pluginDir?.let { File(it, CACHE_FILE) } ?: return null
        if (!file.isFile) return null
        return runCatching {
            val text = file.readText(Charsets.UTF_8)
            if (Json.stringField(text, "spwVersion") != spwVersion) return null
            val menuJson = Json.rawField(text, "menu") ?: return null
            val menuClass = Json.stringField(menuJson, "class") ?: return null
            val method = Json.stringField(menuJson, "method") ?: return null
            val paramsRaw = Json.rawField(menuJson, "params") ?: return null
            val scope = Json.stringField(menuJson, "scope") ?: return null
            val bridge = Json.stringField(menuJson, "bridge") ?: return null
            val params = paramsRaw.trim().removePrefix("[").removeSuffix("]")
                .split(""",""")
                .map { it.trim().trim('"') }
                .filter { it.isNotEmpty() }
            if (params.isEmpty()) return null
            val menuTarget = MenuTarget(
                menuClass = menuClass,
                addItemsMethod = method,
                addItemsParams = params,
                scopeClass = scope,
                scopeBridge = bridge,
                popupStateClass = Json.stringField(menuJson, "popup"),
                popupDismiss = Json.stringField(menuJson, "dismiss"),
                scopeParameter = Json.rawField(menuJson, "scopeParameter")?.trim()?.toIntOrNull() ?: 5,
                popupParameter = Json.rawField(menuJson, "popupParameter")?.trim()?.toIntOrNull() ?: 2,
                labelMethod = Json.stringField(menuJson, "label"),
                // The cache remembers *where* the target came from (`profile:1.19.3` / `structural`)
                // so the log still tells which layer produced it; the layer that reads it is "cache".
                origin = Json.stringField(menuJson, "origin") ?: "cache",
            )
            val paletteTarget = paletteField(text)?.let { paletteJson ->
                val accessor = Json.stringField(paletteJson, "accessor") ?: return@let null
                val accessorMethod = Json.stringField(paletteJson, "accessorMethod") ?: return@let null
                val paletteClass = Json.stringField(paletteJson, "palette") ?: return@let null
                val color = Json.stringField(paletteJson, "color") ?: return@let null
                PaletteTarget(
                    accessorClass = accessor,
                    accessorMethod = accessorMethod,
                    paletteClass = paletteClass,
                    colorMethod = color,
                    origin = Json.stringField(paletteJson, "origin") ?: "cache",
                )
            }
            val topBarTarget = topBarField(text)?.let { barJson ->
                val captionClass = Json.stringField(barJson, "captionClass") ?: return@let null
                val captionMethod = Json.stringField(barJson, "captionMethod") ?: return@let null
                val captionCaller = Json.stringField(barJson, "captionCaller") ?: return@let null
                val controlClass = Json.stringField(barJson, "controlClass") ?: return@let null
                val controlMethod = Json.stringField(barJson, "controlMethod") ?: return@let null
                HostTopBarDiscovery.TopBarTarget(
                    captionClass = captionClass,
                    captionMethod = captionMethod,
                    captionCaller = captionCaller,
                    captionControlClass = controlClass,
                    captionControlMethod = controlMethod,
                    origin = Json.stringField(barJson, "origin") ?: "cache",
                )
            }
            val topBarChecked = Json.rawField(text, "topBarChecked")?.trim() == "true"
            Cached(menuTarget, paletteTarget, topBarTarget, topBarChecked)
        }.getOrNull()
    }

    /**
     * Locates the top-bar object in the cache text. Missing / null / non-object values all mean
     * "not cached" (older cache files, or a build where the structural discovery found no entry).
     */
    private fun topBarField(text: String): String? {
        val raw = Json.rawField(text, "topBarTarget") ?: return null
        return raw.takeIf { it.trimStart().startsWith("{") }
    }

    /**
     * Locates the palette object in the cache text.
     *
     * `Json.rawField` returns the first textual match, which is not root-aware, and the structural
     * diagnostics block contains its own `"palette"` key (a candidate count inside
     * `candidateCounts`). The palette is therefore written under a unique key [PALETTE_KEY]; the
     * plain `"palette"` name is still read for cache files written by older releases, but only when
     * its value is actually an object (a bare number there is the candidate count, not the target).
     */
    private fun paletteField(text: String): String? {
        Json.rawField(text, PALETTE_KEY)?.let { return it }
        val legacy = Json.rawField(text, "palette") ?: return null
        return legacy.takeIf { it.trimStart().startsWith("{") }
    }

    /**
     * Writes `host-targets.json` for [spwVersion].
     *
     * [report] is only non-null for a structural result and adds the diagnostic numbers
     * (`indexMs`, `bodies`, `candidateCounts`, per-role `diagnostics`), so a support log or a later
     * cache hit can explain how the target was found without re-indexing the host.
     */
    private fun writeCache(
        pluginDir: File?,
        spwVersion: String,
        menu: MenuTarget,
        palette: PaletteTarget?,
        report: StructuralReport?,
        topBar: HostTopBarDiscovery.TopBarTarget?,
    ) {
        val dir = pluginDir ?: return
        runCatching {
            dir.mkdirs()
            val params = menu.addItemsParams.joinToString(",") { Json.str(it) }
            val paletteJson = palette?.let {
                "{\"accessor\":${Json.str(it.accessorClass)}," +
                    "\"accessorMethod\":${Json.str(it.accessorMethod)}," +
                    "\"palette\":${Json.str(it.paletteClass)},\"color\":${Json.str(it.colorMethod)}," +
                    "\"origin\":${Json.str(it.origin)}}"
            } ?: "null"
            val reportJson = report?.let { numbers ->
                val counts = numbers.candidateCounts.entries
                    .joinToString(",") { "\"${it.key}\":${it.value}" }
                val lines = numbers.diagnostics.joinToString(",") { Json.str(it) }
                "\"structural\":{\"indexMs\":${numbers.indexMs},\"bodies\":${numbers.bodies}," +
                    "\"candidateCounts\":{$counts},\"diagnostics\":[$lines]},"
            } ?: ""
            val topBarJson = topBar?.let {
                "{\"captionClass\":${Json.str(it.captionClass)}," +
                    "\"captionMethod\":${Json.str(it.captionMethod)}," +
                    "\"captionCaller\":${Json.str(it.captionCaller)}," +
                    "\"controlClass\":${Json.str(it.captionControlClass)}," +
                    "\"controlMethod\":${Json.str(it.captionControlMethod)}," +
                    "\"origin\":${Json.str(it.origin)}}"
            } ?: "null"
            val text = "{\"spwVersion\":${Json.str(spwVersion)}," +
                "\"menu\":{\"class\":${Json.str(menu.menuClass)}," +
                "\"method\":${Json.str(menu.addItemsMethod)},\"params\":[$params]," +
                "\"scope\":${Json.str(menu.scopeClass)},\"bridge\":${Json.str(menu.scopeBridge)}," +
                "\"popup\":${Json.str(menu.popupStateClass)},\"dismiss\":${Json.str(menu.popupDismiss)}," +
                "\"scopeParameter\":${menu.scopeParameter},\"popupParameter\":${menu.popupParameter}," +
                "\"label\":${Json.str(menu.labelMethod)},\"origin\":${Json.str(menu.origin)}}," +
                "$reportJson\"$PALETTE_KEY\":$paletteJson," +
                "\"topBarChecked\":true,\"topBarTarget\":$topBarJson}"
            File(dir, CACHE_FILE).writeText(text, Charsets.UTF_8)
        }
    }

    /** Drops in-memory state (used when the host version changes at runtime / by tests). */
    fun reset() {
        synchronized(lock) {
            menu = null
            palette = null
            topBar = null
            topBarChecked = false
            loadedFor = null
            lastDiagnostics = ""
        }
    }
}
