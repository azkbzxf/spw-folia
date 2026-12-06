package dev.spw.folia

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * issue #16: 「播放中重新启用插件后歌词动效阶梯跳动，暂停再播放恢复」.
 *
 * 根因是插件被重新启用时**从不主动问宿主在不在播**：时间线默认 `playing = false`，页面把这个
 * 状态映射成 `PAUSED`，于是不做平滑外推，只能跟 1 Hz 的位置回调走 —— 主观观感就是每秒跳一两帧。
 * 上游 API `0.1.0-dev24` 新增了 `WorkshopApi.Playback.isPlaying()` 专门补这个缺口。
 *
 * 这里钉的是**拿到「在播」之后怎么接管时间线**，因为最直觉的实现是错的：直接 `playing = true`
 * 会从 `anchorPosMs = 0` 起外推，等第一包位置数据到了再硬跳回去 —— 把「阶梯」换成「一次可见的
 * 回跳」。所以 `onInitialPlaying(true)` 在没有位置锚点时只记一个待定标记，等位置数据一起锚定。
 *
 * 用假时钟：断言的是「某一时刻读到的位置」，真实时间会让它变成 flaky。
 */
class InitialPlayingHandoffTest {

    private var now = 1_000_000_000L
    private fun clock(): Long = now
    private fun advanceMs(ms: Long) { now += ms * 1_000_000L }

    private fun timeline() = PlaybackTimeline(clockNanos = ::clock)

    /**
     * The whole point of the fix: after the query says "playing" and the first position packet
     * arrives, the clock must **interpolate** rather than stay frozen.
     *
     * A regression that keeps `playing = false` still passes a naive "position == 30_000" check at
     * the packet instant (a frozen clock reports the anchor). The interpolation assertion below is
     * what actually distinguishes the two.
     */
    @Test
    fun `an initial playing handoff starts the clock interpolating`() {
        val timeline = timeline()

        timeline.onInitialPlaying(true)
        // Nothing is known yet: the clock must stay put instead of guessing.
        assertEquals(0.0, timeline.currentTimeMs(), 0.001)

        timeline.onPositionUpdated(30_000)
        assertEquals("the first packet after the handoff anchors the clock", 30_000.0, timeline.currentTimeMs(), 1.0)
        assertTrue("the timeline must now report playing", timeline.snapshot().playing)

        advanceMs(1_000)
        assertEquals(
            "the clock must advance on its own now (this is what removes the staircase)",
            31_000.0, timeline.currentTimeMs(), 1.0,
        )
    }

    /** The bug this guards: flipping `playing` before any position is known would run from 0:00. */
    @Test
    fun `the handoff does not extrapolate from zero before a position is known`() {
        val timeline = timeline()

        timeline.onInitialPlaying(true)
        advanceMs(2_000)
        assertEquals(
            "with no position packet yet the clock must remain at 0, not run to 2 s",
            0.0, timeline.currentTimeMs(), 0.001,
        )
    }

    /**
     * A real `onIsPlayingChanged` supersedes the one-shot query.
     *
     * Upstream's KDoc is explicit that the query and the callback are not atomic and that the plugin
     * must reconcile them. If the host pushes `false` (the user paused) while a pending handoff is
     * armed, honouring the pending mark afterwards would resurrect a paused track as playing.
     */
    @Test
    fun `a real callback cancels a pending handoff`() {
        val timeline = timeline()

        timeline.onInitialPlaying(true)
        timeline.onIsPlayingChanged(false)
        timeline.onPositionUpdated(30_000)

        assertFalse("the pending handoff must not override the host's later 'paused'", timeline.snapshot().playing)
        advanceMs(1_000)
        assertEquals("a paused clock does not advance", 30_000.0, timeline.currentTimeMs(), 1.0)
    }

    /** 「not playing」 from the query must change nothing: `false` cannot mean "the user paused". */
    @Test
    fun `an initial paused answer leaves the timeline untouched`() {
        val timeline = timeline()

        timeline.onInitialPlaying(false)
        timeline.onPositionUpdated(30_000)
        assertFalse(timeline.snapshot().playing)

        advanceMs(1_000)
        assertEquals("still frozen", 30_000.0, timeline.currentTimeMs(), 1.0)
    }

    /**
     * When a position is already known (packets arrived before the extension was created), the
     * handoff can take effect immediately — waiting for a packet that may never come would leave the
     * staircase in place for as long as the song continues.
     */
    @Test
    fun `a handoff with a known position takes effect immediately`() {
        val timeline = timeline()

        timeline.onPositionUpdated(30_000)
        timeline.onInitialPlaying(true)

        assertTrue(timeline.snapshot().playing)
        advanceMs(1_000)
        assertEquals(31_000.0, timeline.currentTimeMs(), 1.0)
    }

    /** `reset()` (plugin restart / host reconnect) must drop the pending mark, not carry it over. */
    @Test
    fun `reset clears a pending handoff`() {
        val timeline = timeline()

        timeline.onInitialPlaying(true)
        timeline.reset()
        timeline.onPositionUpdated(30_000)

        assertFalse("a reset timeline must not resume playing on its own", timeline.snapshot().playing)
    }
}
