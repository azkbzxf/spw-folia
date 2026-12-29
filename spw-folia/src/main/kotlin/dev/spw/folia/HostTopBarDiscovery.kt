package dev.spw.folia

import java.lang.reflect.Modifier
import kotlin.jvm.functions.Function0
import kotlin.jvm.functions.Function3

/**
 * 结构发现：SPW 主窗口顶栏上「最后一个 caption 按钮」的插入点。
 *
 * 为什么走结构发现而不是写死类名
 * ------------------------------
 * SPW 是 R8 混淆构建，顶栏所在的 Compose 文件类与方法每次发版都会换名字（1.21.0 上是
 * `androidx/compose/ui.ഭ.Ϳ` / `ǹ`，下一次就会变）。真正不变的是**形状**：
 *
 *  1. `captionControl`（宿主自己的 `BasicIconCaptionButton`）：一个 **static** 的 Kotlin 默认参数桥，
 *     descriptor 恰为 [CAPTION_BRIDGE_DESCRIPTOR]（onClick / 文案 / Modifier / 是否动画 / 提示 /
 *     一个浮点 / `@Composable BoxScope.() -> Unit` 图标 / Composer / int / int），方法体调用的是去掉
 *     浮点参数的真正按钮实现。
 *  2. `captionEntry`：一个无业务参数的 `@Composable ()V`（descriptor 为 `(Composer;I)V`），方法体里
 *     调用了 1 里的 captionControl。它只渲染一个顶栏按钮（当前版本是主题星标）。
 *  3. `caller`：宿主里唯一一个「方法体包含 Composer 参数、且调用了 captionEntry」的**另一个类**。
 *     Workshop 的 `afterComposable` 要挂在「目标方法 × 调用方类」这个调用点上，所以三者都要。
 *
 * 这套规则与 SPW-Lyrics 的 `HostUiDiscovery`（SPW Hook Helper 0.1.5）一致：
 * `captionEntry` / `captionControl` 两个角色在真实 1.21.0 宿主字节码上唯一命中；任何一步不唯一
 * 就抛错（调用方捕获后只让顶栏入口缺席，绝不影响原有「更多」菜单 / 托盘 / 快捷键）。
 */
internal object HostTopBarDiscovery {

    /** 无业务参数的 Composable（只有 Compose 编译器追加的 Composer + changed Int）。 */
    const val COMPOSE_NO_ARGS_DESCRIPTOR = "(Landroidx/compose/runtime/Composer;I)V"

    /** 宿主 `BasicIconCaptionButton` 的 Kotlin 默认参数桥（多出的 float 是默认值占位）。 */
    const val CAPTION_BRIDGE_DESCRIPTOR =
        "(Lkotlin/jvm/functions/Function0;Ljava/lang/String;Landroidx/compose/ui/Modifier;ZLjava/lang/String;FLkotlin/jvm/functions/Function3;Landroidx/compose/runtime/Composer;II)V"

    /**
     * `captionControl` 的桥方法体里会调用的真正实现（没有 float 参数）。它用来把「碰巧有同样
     * descriptor 的其它默认参数桥」挡在外面。
     */
    private const val CAPTION_REAL_CALL_FRAGMENT =
        "(Lkotlin/jvm/functions/Function0;Ljava/lang/String;Landroidx/compose/ui/Modifier;ZLjava/lang/String;Lkotlin/jvm/functions/Function3;Landroidx/compose/runtime/Composer;II)V"

    /**
     * `captionControl` 的参数表（反射校验与调用共用）。调用方用
     * `HostTopBarDiscovery.controlParameterTypes` 精确匹配，不能只按名字找。
     */
    val controlParameterTypes: Array<Class<*>> = arrayOf(
        Function0::class.java,
        String::class.java,
        androidx.compose.ui.Modifier::class.java,
        Boolean::class.javaPrimitiveType!!,
        String::class.java,
        Float::class.javaPrimitiveType!!,
        Function3::class.java,
        androidx.compose.runtime.Composer::class.java,
        Int::class.javaPrimitiveType!!,
        Int::class.javaPrimitiveType!!,
    )

    val controlParameterNames: List<String> = controlParameterTypes.map { it.name }

    /** 目标：`afterComposable(captionClass.captionMethod @ captionCaller)` + 反射调用控制按钮。 */
    data class TopBarTarget(
        val captionClass: String,
        val captionMethod: String,
        val captionCaller: String,
        val captionControlClass: String,
        val captionControlMethod: String,
        val origin: String = "structural",
    ) {
        val summary: String
            get() = "$captionClass.$captionMethod() @ $captionCaller; control=$captionControlClass.$captionControlMethod"
    }

    /**
     * 在已经建好的 [HostBytecodeIndex.Index] 上定位顶栏入口。
     *
     * 每一步都要求**唯一**命中；不唯一或零命中都抛 [IllegalStateException]，消息里带角色与候选数，
     * 不做 best-effort 猜测（在宿主 Compose 树上挂错调用点的代价远大于「入口不出现」）。
     */
    fun discover(index: HostBytecodeIndex.Index): TopBarTarget {
        val bodies = index.bodies

        val controls = bodies.filter { body ->
            (body.flags and Modifier.STATIC) != 0 &&
                body.method.descriptor == CAPTION_BRIDGE_DESCRIPTOR &&
                body.calls.any { it.descriptor.contains(CAPTION_REAL_CALL_FRAGMENT) }
        }
        val control = unique(controls, "caption control")

        val entries = bodies.filter { body ->
            body.method.descriptor == COMPOSE_NO_ARGS_DESCRIPTOR && body.calls.contains(control.method)
        }
        val entry = unique(entries, "caption entry")

        val callers = bodies.filter { body ->
            body.method.owner != entry.method.owner &&
                body.method.descriptor.contains("Landroidx/compose/runtime/Composer;") &&
                body.calls.contains(entry.method)
        }.map { it.method.owner }.distinct()
        val caller = unique(callers, "caption entry caller")

        val callSites = bodies.filter { it.method.owner == caller }
            .flatMap { it.calls }
            .count { it == entry.method }
        check(callSites == 1) {
            "顶栏入口结构发现失败：caption entry 调用点应唯一，实际 $callSites 个"
        }

        return TopBarTarget(
            captionClass = dotted(entry.method.owner),
            captionMethod = entry.method.name,
            captionCaller = dotted(caller),
            captionControlClass = dotted(control.method.owner),
            captionControlMethod = control.method.name,
        )
    }

    /**
     * 缓存/发现结果使用前的反射护栏：两类目标必须真实存在，descriptor 对应的参数表与修饰符必须
     * 完全匹配。缓存可能来自另一个宿主版本或旧文件，不校验就可能把错误名字交给 hook 引擎。
     */
    fun validate(target: TopBarTarget, loader: ClassLoader? = null): Boolean = runCatching {
        val controlClass = loadClass(target.captionControlClass, loader)
        val control = controlClass.declaredMethods.firstOrNull { method ->
            method.name == target.captionControlMethod &&
                Modifier.isStatic(method.modifiers) &&
                method.returnType == Void.TYPE &&
                method.parameterTypes.size == controlParameterTypes.size &&
                method.parameterTypes.map { it.name } == controlParameterNames
        } ?: return false
        control.isAccessible = true

        val captionClass = loadClass(target.captionClass, loader)
        captionClass.declaredMethods.any { method ->
            method.name == target.captionMethod &&
                Modifier.isStatic(method.modifiers) &&
                method.parameterTypes.size == 2 &&
                method.parameterTypes[0].name == "androidx.compose.runtime.Composer" &&
                method.parameterTypes[1] == Int::class.javaPrimitiveType
        } && runCatching { loadClass(target.captionCaller, loader) }.isSuccess
    }.getOrDefault(false)

    private fun loadClass(name: String, loader: ClassLoader?): Class<*> =
        if (loader != null) Class.forName(name, false, loader) else Class.forName(name)

    private fun <T> unique(candidates: List<T>, role: String): T {
        check(candidates.size == 1) {
            "顶栏入口结构发现失败：$role 期望唯一命中，实际 ${candidates.size} 个候选"
        }
        return candidates[0]
    }

    private fun dotted(internalName: String): String = internalName.replace('/', '.')
}
