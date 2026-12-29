package dev.spw.folia

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.lang.reflect.Modifier

/**
 * 顶栏「Folia 模式」入口的结构发现回归。
 *
 * 与 [HostMenuDiscoveryTest] 同一条纪律：必须用**真实宿主字节码**跑一遍，不能只靠合成夹具。
 * 跳过（机器上没有 SPW）不计入通过。断言的是语义角色而不是混淆后的类名：
 *  - caption entry 是 `(Composer;I)V` 的 no-arg Composable，且与 caller 不是同一个类；
 *  - caption control 是一个 **static** 方法，descriptor 正好是宿主顶栏按钮的默认参数桥；
 *  - caller 里对 entry 的调用点唯一（afterComposable 依赖「目标 × 调用方」唯一）。
 */
class HostTopBarDiscoveryTest {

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
    fun `the top bar caption entry and its control are located by structure`() {
        val jar = hostJar()
        assumeTrue("no SPW host jar on this machine (set SPW_HOST_JAR)", jar != null)
        requireNotNull(jar)

        val index = HostBytecodeIndex.read(jar)
        val target = HostTopBarDiscovery.discover(index)

        assertTrue("caption class must be a binary dotted name: ${target.captionClass}", '.' in target.captionClass)
        assertFalse("caption method name must not be blank", target.captionMethod.isBlank())
        assertTrue("caption caller must be a binary dotted name: ${target.captionCaller}", '.' in target.captionCaller)
        assertFalse(
            "afterComposable caller must differ from the caption entry owner",
            target.captionClass == target.captionCaller,
        )
        assertTrue(
            "caption control class must be a binary dotted name: ${target.captionControlClass}",
            '.' in target.captionControlClass,
        )
        assertTrue(
            "caption control class should come from the app's UI component package: ${target.captionControlClass}",
            target.captionControlClass.startsWith("com.xuncorp.") || target.captionControlClass.startsWith("androidx."),
        )

        // 角色必须指向真实索引到的 body：control 是 static 的默认参数桥，entry 调用了它，caller 调用了 entry。
        val controlBody = index.body(
            HostBytecodeIndex.MethodRef(
                target.captionControlClass.replace('.', '/'),
                target.captionControlMethod,
                HostTopBarDiscovery.CAPTION_BRIDGE_DESCRIPTOR,
            )
        )
        val entryBody = index.body(
            HostBytecodeIndex.MethodRef(
                target.captionClass.replace('.', '/'),
                target.captionMethod,
                HostTopBarDiscovery.COMPOSE_NO_ARGS_DESCRIPTOR,
            )
        )
        val control = requireNotNull(controlBody) { "caption control must be an indexed method body" }
        val entry = requireNotNull(entryBody) { "caption entry must be an indexed method body" }
        assertTrue(
            "caption control must be static",
            Modifier.isStatic(control.flags),
        )
        assertTrue(
            "caption entry must call the located caption control",
            entry.calls.any { it == control.method },
        )
        val callSites = index.bodies
            .filter { it.method.owner == target.captionCaller.replace('.', '/') }
            .flatMap { it.calls }
            .count { it == entry.method }
        assertEquals("caption entry call site in the caller must be unique", 1, callSites)
    }

    @Test
    fun `an index with no caption entry is rejected instead of guessing`() {
        val empty = HostBytecodeIndex.Index(emptyList(), emptyList())
        val error = assertThrows(IllegalStateException::class.java) {
            HostTopBarDiscovery.discover(empty)
        }
        assertTrue(
            "failure message should name the missing role and candidate count: ${error.message}",
            error.message!!.contains("caption control") && error.message!!.contains("0"),
        )
    }

    @Test
    fun `ambiguous caption entry candidates are rejected`() {
        val control = HostBytecodeIndex.MethodRef(
            "com/xuncorp/voxzen/ui/component/TestCaption", "control", HostTopBarDiscovery.CAPTION_BRIDGE_DESCRIPTOR,
        )
        val realCall = HostBytecodeIndex.MethodRef(
            "com/xuncorp/voxzen/ui/component/TestCaption", "real",
            "(Lkotlin/jvm/functions/Function0;Ljava/lang/String;Landroidx/compose/ui/Modifier;ZLjava/lang/String;Lkotlin/jvm/functions/Function3;Landroidx/compose/runtime/Composer;II)V",
        )
        val controlBody = HostBytecodeIndex.Body(
            method = control,
            flags = Modifier.STATIC or Modifier.PUBLIC,
            calls = listOf(realCall),
            fields = emptyList(),
        )
        val entry = HostBytecodeIndex.MethodRef("com/xuncorp/voxzen/ui/TestCaptionEntry", "entry", HostTopBarDiscovery.COMPOSE_NO_ARGS_DESCRIPTOR)
        val entryBody = HostBytecodeIndex.Body(entry, Modifier.STATIC or Modifier.PUBLIC, listOf(control), emptyList())
        val caller = HostBytecodeIndex.MethodRef("com/xuncorp/voxzen/ui/TestCaller", "call", "(Landroidx/compose/runtime/Composer;I)V")
        val firstCaller = HostBytecodeIndex.Body(caller, Modifier.STATIC or Modifier.PUBLIC, listOf(entry), emptyList())
        val secondCaller = HostBytecodeIndex.Body(
            HostBytecodeIndex.MethodRef("com/xuncorp/voxzen/ui/TestCaller2", "call", "(Landroidx/compose/runtime/Composer;I)V"),
            Modifier.STATIC or Modifier.PUBLIC,
            listOf(entry),
            emptyList(),
        )
        val index = HostBytecodeIndex.Index(
            listOf(controlBody, entryBody, firstCaller, secondCaller),
            emptyList(),
        )
        val error = assertThrows(IllegalStateException::class.java) {
            HostTopBarDiscovery.discover(index)
        }
        assertTrue(
            "failure message should name the ambiguous caller role: ${error.message}",
            error.message!!.contains("caller") && error.message!!.contains("2"),
        )
    }
}
