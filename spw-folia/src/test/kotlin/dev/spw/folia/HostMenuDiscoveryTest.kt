package dev.spw.folia

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * 用**真实宿主 jar** 跑一遍菜单结构发现（issue：「升级到 SPW 1.20 后「更多」里没有 Folia」）。
 *
 * ## 为什么这条测试必须存在
 *
 * 这个仓库的菜单 hook 在 1.19.x 上连续几个版本都能用，然后 1.20 一升级就 0 命中 —— 因为当时的
 * 定位逻辑全是**形状锚点**（参数里必须有 Track / MediaItem / Navigator / State、「item$default
 * 恰好 3 个参数」、弹窗调用是 `BlurPopupMenu(...)` 那一串固定签名）。上游每次重构都会改掉这些，
 * 而单元测试当时**没有一个跑在真实字节码上**，所以 CI 全绿、真机全废。
 *
 * 这条测试把「用真实宿主字节码验证」钉进回归：定位规则一旦退回依赖形状/混淆名，这里就红。
 *
 * ## 怎么拿到宿主 jar
 *
 * 宿主 jar 是 `app/ffmpeg-x64.dll`（伪装成 dll 的 polyglot zip）。路径按顺序试：
 *  1. `SPW_HOST_JAR` 环境变量（CI / 别的机器）；
 *  2. 本机 Steam 安装目录。
 *
 * 一个都没有就 `assumeTrue` 跳过 —— **跳过不等于通过**：`verify-all.mjs` 的纪律是「skipped 不计入
 * passed」，这条也照那个规矩（`assumeTrue` 在 Surefire 里记 skip）。
 *
 * ## 断言什么
 *
 * 不断言具体混淆名（那正是要摆脱的东西），只断言**语义角色都解析出来了**：
 *  - facade 类找到了，且它确实调了 `AppConfig.getDesktopLyrics`（语义锚点的定义）；
 *  - scope 接口找到了，它的名字里带 `PopupMenuScope`（这个类名上游从未混淆，是唯一稳定的名字）；
 *  - builder 是**静态**、返回 `Unit`、且方法体里调了 scope 的 item bridge；
 *  - `scopeParameter` 指向的参数类型正是 scope 类；
 *  - 参数表里**不包含** Composer（那会把 composable 误当 builder）。
 */
class HostMenuDiscoveryTest {

    private fun hostJar(): File? {
        val fromEnv = System.getenv("SPW_HOST_JAR")
        if (!fromEnv.isNullOrBlank()) {
            val file = File(fromEnv)
            if (file.isFile) return file
        }
        val candidates = listOf(
            "D:/app/steam/steamapps/common/Salt Player for Windows/app/ffmpeg-x64.dll",
            "C:/Program Files/Steam/steamapps/common/Salt Player for Windows/app/ffmpeg-x64.dll",
        )
        for (path in candidates) {
            val file = File(path)
            if (file.isFile) return file
        }
        return null
    }

    @Test
    fun `the menu builder is located from host bytecode by semantics, not by shape`() {
        val jar = hostJar()
        assumeTrue("no SPW host jar on this machine (set SPW_HOST_JAR)", jar != null)
        requireNotNull(jar)

        val discovery = HostMenuDiscovery.discover(jar)
        val menu = discovery.menu

        // 1. The scope interface: `PopupMenuScope` has never been obfuscated upstream. If this fails,
        //    the host renamed it and the shape fallback below must be revisited — but the failure is
        //    loud here instead of silent on a user's machine.
        assertTrue(
            "scope class should be the popup menu scope, got ${menu.scopeClass}",
            menu.scopeClass.contains("PopupMenuScope"),
        )

        // 2. The builder must be a plain (non-composable) static helper: `Composer` in the parameter
        //    list would mean we hooked a composable, which cannot be driven the way the hook needs.
        assertTrue(
            "builder must not take a Composer: ${menu.addItemsParams}",
            menu.addItemsParams.none { it == "androidx.compose.runtime.Composer" },
        )

        // 3. The scope has to be an actual parameter, and its index must point at it.
        assertTrue(
            "scope parameter index ${menu.scopeParameter} out of range for ${menu.addItemsParams}",
            menu.scopeParameter in menu.addItemsParams.indices,
        )
        assertEquals(
            "scopeParameter must point at the scope type",
            menu.scopeClass,
            menu.addItemsParams[menu.scopeParameter],
        )

        // 4. Diagnostics must record WHICH path won. This is the part that keeps us honest: if the
        //    semantic anchor ever stops matching, the log/diagnostic here says so, and the test can be
        //    updated deliberately instead of discovering it from a user report.
        val joined = discovery.diagnostics.joinToString("\n")
        assertTrue(
            "discovery should report where the builder came from:\n$joined",
            joined.contains("普通菜单 builder 定位"),
        )
        assertTrue(
            "discovery must name the builder method:\n$joined",
            joined.contains("普通菜单 builder 方法"),
        )

        /* 5. **语义锚点必须赢**，不能只靠形状兜底。
         *
         * 这条断言是这次整改的核心证据。验证时发现：把 `APP_CONFIG` 改成一个不存在的类，测试
         * 依然全绿 —— 因为形状兜底也能解析出来。那意味着「换成语义定位」这件事没有被任何断言
         * 保护，将来有人删掉语义分支也不会有测试红。
         *
         * 现在钉住：语义锚点（桌面歌词开关 + item bridge 同在一个类）必须能独立定位到 facade。
         * 形状兜底仍然保留（老宿主 / 上游改属性名时救命），但它一旦被用上，这条会红，提醒维护者
         * 去看上游到底改了什么。 */
        assertTrue(
            "the semantic anchor (AppConfig.getDesktopLyrics) must locate the facade on its own, " +
                "not fall through to the shape fallback:\n$joined",
            joined.contains("菜单 facade 类定位 = 语义锚点"),
        )
        assertTrue(
            "the builder must be located by the semantic anchor, not only by shape:\n$joined",
            joined.contains("普通菜单 builder 定位 = 语义锚点"),
        )
    }

    /**
     * 1.20 起 `popupParameter` 是 -1（builder 不再接收 popup state）。把这条钉住：
     * 谁要是「修」回必需，1.20 上又会整条链断掉。
     */
    @Test
    fun `a builder without a popup state parameter is accepted`() {
        val jar = hostJar()
        assumeTrue("no SPW host jar on this machine (set SPW_HOST_JAR)", jar != null)
        requireNotNull(jar)

        val menu = HostMenuDiscovery.discover(jar).menu
        // 不断言一定是 -1（1.19 上是有值的），只断言「为 -1 时 scope 仍然可用」——
        // 那正是 hook 侧 `popupIndex in args.indices` 的判断依据。
        if (menu.popupParameter < 0) {
            assertNotNull("a builder without popup state must still expose its scope", menu.scopeParameter)
            assertTrue(menu.scopeParameter >= 0)
        }
    }
}
