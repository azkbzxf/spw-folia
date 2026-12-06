package dev.spw.folia

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * 对**真实宿主 jar** 断言播放控制与队列的解析结果（issue：「folia 模式里无法控制任何播放状态」
 * 与「播放列表没有获取到」）。
 *
 * ## 为什么必须跑真实字节码
 *
 * SPW 1.20 把队列状态从 `com.xuncorp.spc.core.queue.PlaybackQueueState` 搬进了混淆名空间，
 * 旧代码把那次 `Class.forName` 当硬前置，一抛就把 `playOrPause` 一起带走 —— 用户看到的是
 * 「所有播放控制都点不动」。这条测试把两个层次分别钉住：
 *
 *  - **控制**（`playOrPause` / `previous` / `next` / `seekTo`）在任何受支持的宿主上都必须可用；
 *  - **队列**在 1.20 上必须能**按泛型返回类型**解析出来（不是靠固定类名）。
 *
 * 宿主 jar 的定位方式与 `HostMenuDiscoveryTest` 相同：`SPW_HOST_JAR` 或本机 Steam 路径；
 * 都没有就 skip（skip 不算通过）。
 */
class FoliaPlaybackControlsTest {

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

    private fun loaderFor(jar: File): ClassLoader =
        java.net.URLClassLoader(arrayOf(jar.toURI().toURL()), FoliaPlaybackControlsTest::class.java.classLoader)

    /**
     * 控制方法必须全部可用 —— 这是「播放控制完全失效」那条的回归。
     *
     * 断言的是**角色**（playOrPause / previous / next / seekTo），不是混淆名：名字随版本变，
     * 角色不变。`PlaybackController` 的这些方法是宿主自己的公开 API，1.19 → 1.20 实测未变。
     */
    @Test
    fun `every playback control resolves on the real host`() {
        val jar = hostJar()
        assumeTrue("no SPW host jar on this machine (set SPW_HOST_JAR)", jar != null)
        val roles = FoliaPlaybackControls.probeRoles(loaderFor(requireNotNull(jar)))
        assertTrue("probe should not fail outright: $roles", !roles.containsKey("error"))

        /* **不断言 `controller`**：那是宿主 `PlaybackController` 的**单例实例**
         * （`INSTANCE` / 伴生对象），只有在宿主真正初始化之后才存在。单元测试只加载了 class、
         * 没有跑宿主的启动流程，所以拿不到实例是**正常**的，与控制可用性无关。
         *
         * 真正要钉的是「四个控制方法的**声明**在不在」—— 那才是「点不动」的根因面。 */
        for (role in listOf("playOrPause", "previous", "next", "seekTo")) {
            assertEquals("$role must resolve: $roles", "ok", roles[role])
        }
    }

    /**
     * 队列状态必须能从 `getPlaybackQueueState()` 的**泛型返回类型**解析出来。
     *
     * 1.20 里那个类型叫 `androidx.compose.ui.<单字符>`（混淆），固定名 `PlaybackQueueState` 已经
     * 不存在。这条断言把「按形状解析」这件事钉住：如果哪天有人改回 `Class.forName(固定名)`，
     * 这里会红，而不是等用户发现播放列表是空的。
     */
    @Test
    fun `the queue state is resolved from the controller's generic return type`() {
        val jar = hostJar()
        assumeTrue("no SPW host jar on this machine (set SPW_HOST_JAR)", jar != null)
        val roles = FoliaPlaybackControls.probeRoles(loaderFor(requireNotNull(jar)))
        assertTrue("probe should not fail outright: $roles", !roles.containsKey("error"))
        assertEquals("state flow must resolve: $roles", "ok", roles["stateFlow"])
        val queueState = roles["queueState"]
        assertTrue(
            "the queue state must be found (got $queueState); it is located from the generic return " +
                "type of PlaybackController.getPlaybackQueueState(), not from a fixed class name",
            queueState != null && queueState != "missing",
        )
        // 1.19 上它是固定的业务名；1.20 上是混淆名。两种都合法，只要求**不是** missing。
    }
}
