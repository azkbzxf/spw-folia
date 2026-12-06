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

    /**
     * 队列模式枚举必须解析成**枚举类**，而不是「随便哪个无参枚举 getter 的返回类型」。
     *
     * 审计 M1 的回归：旧实现用 `declaredMethods.firstOrNull { it.returnType.isEnum }` —— 方法表
     * 是被打乱的，宿主一旦给状态类再加一个枚举型属性（「音质档位」之类），选哪个就由打乱后的
     * 顺序决定。1.20.0 上它恰好只有一个 enum getter，所以「现在不错」是侥幸，不是结构保证。
     *
     * 现在的实现走 `HostMemberResolver.matchByType`（字段顺序优先）并要求**唯一命中**，不唯一
     * 就返回 null 交给固定名兜底。这条断言钉两件事：
     *  - 真实宿主上仍然能解析出枚举（不能因为加了「唯一」就变成永远 null）；
     *  - 解析出来的**是枚举**，不是 `List` / `int` 之类被误认的返回类型。
     */
    @Test
    fun `the queue mode enum is resolved uniquely and really is an enum`() {
        val jar = hostJar()
        assumeTrue("no SPW host jar on this machine (set SPW_HOST_JAR)", jar != null)
        val loader = loaderFor(requireNotNull(jar))
        val roles = FoliaPlaybackControls.probeRoles(loader)
        assertTrue("probe should not fail outright: $roles", !roles.containsKey("error"))
        val modeName = roles["queueMode"]
        assertTrue(
            "the queue mode must resolve on the real host (got $modeName); if this is 'missing', the " +
                "uniqueness rule or the field-order walk regressed",
            modeName != null && modeName != "missing",
        )
        val modeClass = Class.forName(requireNotNull(modeName), false, loader)
        assertTrue("$modeName must be an enum, got ${modeClass.superclass}", modeClass.isEnum)
    }
}
