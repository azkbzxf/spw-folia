@file:OptIn(androidx.compose.runtime.InternalComposeApi::class, com.xuncorp.spw.workshop.api.UnstableSpwWorkshopApi::class)

package dev.spw.folia

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.currentComposer
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.moriafly.salt.ui.SaltTheme
import com.xuncorp.spw.workshop.api.WorkshopApi
import java.lang.reflect.Method

/** 顶栏按钮的提示文案 / 无障碍名称。 */
internal const val FOLIA_TOP_BAR_LABEL = "Folia 模式"

/**
 * SPW 主窗口顶栏的「Folia 模式」入口（由 [FoliaPlugin.installTopBarHook] 通过
 * `afterComposable` 挂到宿主顶栏调用点上）。
 *
 * 为什么反射调用宿主的 `captionControl` 而不是自己画一颗按钮
 * ------------------------------------------------------------
 * 宿主顶栏的每一个按钮都走同一个 `BasicIconCaptionButton`（`HostTopBarDiscovery` 里的
 * `captionControl`）：它统一了尺寸（40dp 命中区）、hover / 点击动效、无障碍语义、Tooltip 和深浅主题
 * 配色。SPW-Lyrics 的顶栏入口也是把「点击回调 + 文案 + 图标 lambda」传给同一个宿主组件（见其
 * `HostUiBridge.Entry()`），所以这里照做：宿主换主题或调按钮尺寸时，我们的入口自动跟随。
 *
 * 入口是否显示由配置页开关 `showTopBarEntry` 控制（[visible]）。hook 本身始终注册，开关只驱动这里
 * 读取的 Compose state：关闭时本函数直接返回、不发射任何节点也不解析 `captionControl`；重新打开时
 * 同一次已注册的 hook 会随 state 变化重组并把按钮带回来，不需要动态卸载 / 重装 hook，也不用重启 SPW。
 *
 * 图标复用 Folia 图标（图 3）的**块状 F 大意**，而不是整个应用图标：不带圆角黑底/彩色外框，只用
 * 当前主题的前景色与线框图标相近的笔画粗细画四个小圆角块（左竖 + 右上横 + 中横 + 左下角块），
 * 在 20dp 下与 SPW-Lyrics 的 20dp 线形图标并排时视觉重量一致。
 */
@Composable
internal fun FoliaTopBarEntry(
    target: HostTopBarDiscovery.TopBarTarget,
    visible: State<Boolean>,
    onError: (String) -> Unit,
    onClick: () -> Unit,
) {
    if (!visible.value) return
    val control = remember(target) { resolveCaptionControl(target) }
    val errorLogged = remember(target) { booleanArrayOf(false) }
    if (control == null) {
        if (!errorLogged[0]) {
            errorLogged[0] = true
            onError("captionControl 不可用: ${target.captionControlClass}.${target.captionControlMethod}")
        }
        return
    }
    val icon: @Composable BoxScope.() -> Unit = {
        FoliaGlyph(
            color = SaltTheme.colors.text,
            modifier = Modifier.align(Alignment.Center).size(20.dp),
        )
    }
    Box {
        // 与 SPW-Lyrics 的调用形式完全一致：默认参数桥 (onClick, title, modifier, animated, hint,
        // float 占位, icon, composer, changed, defaultsMask=32)。返回 Void，第一参是 null（静态）。
        // Compose 编译器禁止把 composable 调用包进 try/catch（ILLEGAL_TRY_CATCH_AROUND_COMPOSABLE），
        // 所以这里与 SPW-Lyrics 一样直接调用；解析失败已在上面提前返回。
        control.invoke(
            null,
            onClick,
            FOLIA_TOP_BAR_LABEL,
            Modifier,
            true,
            null,
            0f,
            icon,
            currentComposer,
            0,
            32,
        )
    }
}

/** 反射拿到宿主的 `captionControl` 默认参数桥；解析失败时入口不渲染（只记一次日志）。 */
private fun resolveCaptionControl(target: HostTopBarDiscovery.TopBarTarget): Method? = runCatching {
    val loader = WorkshopApi.instance.javaClass.classLoader
    val owner = Class.forName(target.captionControlClass, false, loader)
    owner.getDeclaredMethod(
        target.captionControlMethod,
        *HostTopBarDiscovery.controlParameterTypes,
    ).apply { isAccessible = true }
}.getOrNull()

/**
 * Folia 的块状 F（图 3 的大致形状，24×24 viewBox）。
 *
 * 原图标是一个 50px 黑色圆角方块 + 白色四块 F。顶栏里的其它按钮是 20dp 单色线形图标且没有底板，
 * 所以这里只保留「左边一列 + 右上短横 + 中间长横 + 左下小块」的块状排布，用统一的主题前景色与
 * 小圆角处理，不画外框。
 */
@Composable
private fun FoliaGlyph(color: Color, modifier: Modifier = Modifier) {
    Canvas(modifier) {
        val unit = size.minDimension / 24f
        fun block(x: Float, y: Float, width: Float, height: Float) {
            drawRoundRect(
                color = color,
                topLeft = Offset(x * unit, y * unit),
                size = Size(width * unit, height * unit),
                cornerRadius = CornerRadius(0.75f * unit, 0.75f * unit),
            )
        }
        // 比例取自图 3：左列宽 W≈4.8 单位、间隙≈1；左竖高≈1.7W、右上横≈1.7W×0.9W、
        // 中横≈2.3W×0.85W、左下块≈W×0.9W。整体在 24×24 里占 14×18.6（20dp 下约 15.5dp 高），
        // 与旁边 SPW-Lyrics 的 20dp 线框图标视觉大小相当，不再显得偏小。
        // 左竖（上半段，略长）：x 5.02..9.82, y 2.72..10.88
        block(5.02f, 2.72f, 4.8f, 8.16f)
        // 右上横：x 10.82..18.98, y 2.72..7.04
        block(10.82f, 2.72f, 8.16f, 4.32f)
        // 中横（最长）：x 5.02..16.06, y 11.88..15.96
        block(5.02f, 11.88f, 11.04f, 4.08f)
        // 左下块：x 5.02..9.82, y 16.96..21.28
        block(5.02f, 16.96f, 4.8f, 4.32f)
    }
}
