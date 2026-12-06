@file:OptIn(com.moriafly.salt.ui.UnstableSaltUiApi::class)

package dev.spw.folia

import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import com.moriafly.salt.ui.SaltTheme
import com.moriafly.salt.ui.Text as SaltText
import com.moriafly.salt.ui.popup.PopupMenuScope

/**
 * The "Folia" item inside SPW's mini-player 更多 flyout.
 *
 * ## 为什么是「交给 Salt UI 排版」而不是自己画一行
 *
 * 之前这里是手画的 `Row` + `Spacer(9.5.dp)` + `size(19.dp)` + `Spacer(10.5.dp)` + `BasicText`。
 * 那些数字是照 1.19 抄的，1.20 已经不这么排版 —— 用户看到的「图标与文字不对齐、字体不一」
 * 就是这么来的。SaltUI 是开源的，直接读它的源码就能看到真实布局
 * （`ui2/src/commonMain/kotlin/com/moriafly/salt/ui/popup/MenuRow.kt`）：
 *
 * ```
 * MenuRow:            heightIn(min = 32.dp), padding(horizontal = 6.dp, vertical = 4.dp)
 * MenuItemContent:    Box(size(18.dp)) 固定图标槽 + Spacer(8.dp) + Box(weight(1f)){ text() }
 * 文字:               Salt UI 的 Text（字体族/字号/行高来自 SaltTheme）
 * ```
 *
 * 手抄这些数字永远会差几个像素，而且宿主换版就又对不上。**正确做法是根本不排版**：
 * `PopupMenuScope.item` 自带 `leadingIcon` 槽，把图标与文字交给它，间距与基线由 Salt UI
 * 自己决定 —— 它正是宿主画那四项用的同一套代码。
 *
 * 源码依据：`PopupMenuScope.item(text, onClick, modifier, leadingIcon, trailingContent,
 * enabled, closeOnClick)`。
 */
internal fun appendFoliaMenuItem(scope: PopupMenuScope, label: String, onClick: () -> Unit) {
    scope.item(
        text = { SaltText(label) },
        onClick = onClick,
        leadingIcon = { FoliaSparkle() },
    )
}

/**
 * Folia's two-sparkle mark, drawn monochrome so it matches SPW's line icons.
 *
 * **不传颜色**：`Color.Unspecified` 会被 Salt UI 的 `Icon` 解析成 `SaltTheme.colors.text`，
 * 于是亮色/暗色主题下自动跟着变。这替掉了以前那段「反射读宿主调色板类」的代码
 * （`hostFlyoutContentColor` / `HostTargets.palette`）—— 那本来就是在猜宿主内部长什么样。
 */
@Composable
private fun FoliaSparkle() {
    val tint = SaltTheme.colors.text
    Canvas(Modifier) {
        val s = size.minDimension

        // Four-point sparkle: alternating outer/inner vertices.
        fun sparkle(centerX: Float, centerY: Float, radius: Float) {
            val path = Path()
            val innerRatio = 0.24f
            repeat(8) { index ->
                val r = if (index % 2 == 0) radius else radius * innerRatio
                val angle = -Math.PI / 2.0 + index * Math.PI / 4.0
                val x = centerX + (r * Math.cos(angle)).toFloat()
                val y = centerY + (r * Math.sin(angle)).toFloat()
                if (index == 0) path.moveTo(x, y) else path.lineTo(x, y)
            }
            path.close()
            drawPath(path, tint)
        }

        sparkle(centerX = s * 0.40f, centerY = s * 0.40f, radius = s * 0.40f)
        sparkle(centerX = s * 0.80f, centerY = s * 0.82f, radius = s * 0.15f)
    }
}
