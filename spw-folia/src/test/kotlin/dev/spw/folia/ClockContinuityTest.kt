package dev.spw.folia

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 「改变播放状态时整个歌词画面来回抽搐」的时钟回归测试。
 *
 * 页面把 clock.playerState == PLAYING 当作「可以按 playbackRate 自行外推」的许可，在两次 250 ms
 * 时钟刷新之间用 `currentTime + elapsed * rate` 逐帧前进。插件若在外推实际已经停住时仍把
 * playing 报成 true（缓冲、seek 等待确认时被钉在目标、外推封顶、曲尾夹紧），页面就会每 250 ms
 * 「前进一段 → 被权威位置拉回」，在相邻两帧之间反复横跳。这里钉住时间线对这些时刻的
 * `source` 语义：只有真的在推进时才是 INTERPOLATED。
 */
class ClockContinuityTest {

    private var now = 1_000_000_000L
    private fun clock(): Long = now
    private fun advanceMs(ms: Long) { now += ms * 1_000_000L }

    /** 一首正在播的歌：已知时长、从 10 s 处开始、播放速率 1.0。 */
    private fun playingTimeline(durationMs: Long = 180_000): PlaybackTimeline {
        val timeline = PlaybackTimeline(
            clockNanos = ::clock,
            config = PlaybackTimeline.Config(rateLearning = false),
        )
        timeline.onStateChanged(PlaybackState.READY)
        timeline.onIsPlayingChanged(true)
        timeline.onTrackChanged(durationMs, 10_000)
        return timeline
    }

    @Test
    fun `a pending seek keeps interpolating from its optimistic target`() {
        val timeline = playingTimeline()
        timeline.onSeekTo(60_000)

        assertEquals(60_000.0, timeline.currentTimeMs(), 0.001)
        assertTrue("seek 等待确认时仍应标为可外推", timeline.snapshot().source == TimeSource.INTERPOLATED)

        // 旧实现把位置钉在 60 000 直到确认；页面于是每 250 ms 前进 250 ms 又被拉回，
        // 来回播放相邻两帧。修复后必须跟着时间前进。
        advanceMs(400)
        assertEquals(60_400.0, timeline.currentTimeMs(), 1.0)
        assertEquals(TimeSource.INTERPOLATED, timeline.snapshot().source)

        // 权威位置到达（在容差内）→ 确认 seek 并重锚。
        timeline.onPositionUpdated(60_600)
        assertFalse(timeline.snapshot().seekPending)
        assertEquals(60_600.0, timeline.currentTimeMs(), 1.0)
        assertEquals(TimeSource.INTERPOLATED, timeline.snapshot().source)
    }

    @Test
    fun `a seek still pending when paused stays anchored at the target`() {
        val timeline = playingTimeline()
        timeline.onIsPlayingChanged(false)
        advanceMs(500)
        timeline.onSeekTo(60_000)

        assertEquals(60_000.0, timeline.currentTimeMs(), 0.001)
        assertEquals(TimeSource.ANCHORED, timeline.snapshot().source)
        advanceMs(400)
        assertEquals("暂停中的 seek 不能自行外推", 60_000.0, timeline.currentTimeMs(), 0.001)
    }

    @Test
    fun `buffering is anchored even while the host still says playing`() {
        val timeline = playingTimeline()
        advanceMs(100)
        timeline.onStateChanged(PlaybackState.BUFFERING)

        val frozen = timeline.snapshot()
        assertEquals(10_100.0, frozen.positionMs, 1.0)
        assertTrue("playing 仍表达宿主的播放态", frozen.playing)
        assertEquals("缓冲时位置不动，不能告诉页面可以外推", TimeSource.ANCHORED, frozen.source)

        advanceMs(1_000)
        assertEquals(10_100.0, timeline.currentTimeMs(), 0.001)
        assertEquals(TimeSource.ANCHORED, timeline.snapshot().source)

        timeline.onStateChanged(PlaybackState.READY)
        assertEquals(TimeSource.INTERPOLATED, timeline.snapshot().source)
        advanceMs(500)
        assertEquals(10_600.0, timeline.currentTimeMs(), 1.0)
    }

    @Test
    fun `hitting the extrapolation cap stops advertising interpolation`() {
        val timeline = playingTimeline()
        advanceMs(2_400)
        assertEquals(TimeSource.INTERPOLATED, timeline.snapshot().source)

        advanceMs(200) // 2.6 s without a position update > 2.5 s cap
        val capped = timeline.snapshot()
        assertEquals(12_500.0, capped.positionMs, 0.001)
        assertEquals(TimeSource.ANCHORED, capped.source)

        advanceMs(1_000)
        assertEquals("封顶后不得继续假装在推进", 12_500.0, timeline.currentTimeMs(), 0.001)
        assertEquals(TimeSource.ANCHORED, timeline.snapshot().source)
    }

    @Test
    fun `clamped track end stops advertising interpolation`() {
        // 时长 12 s、从 10 s 起播：离曲尾不到外推上限 2.5 s，避免先撞上封顶。
        val timeline = playingTimeline(durationMs = 12_000)
        advanceMs(1_900)
        assertEquals(11_900.0, timeline.currentTimeMs(), 1.0)
        assertEquals(TimeSource.INTERPOLATED, timeline.snapshot().source)

        advanceMs(200) // 10 000 + 2 100 = 12 100 → clamp to duration 12 000
        val end = timeline.snapshot()
        assertEquals(12_000.0, end.positionMs, 0.001)
        assertEquals("夹在曲尾时位置不再前进", TimeSource.ANCHORED, end.source)

        advanceMs(500)
        assertEquals(12_000.0, timeline.currentTimeMs(), 0.001)
        assertEquals(TimeSource.ANCHORED, timeline.snapshot().source)
    }

    @Test
    fun `ordinary pause freezes the clock and is anchored`() {
        val timeline = playingTimeline()
        advanceMs(1_000)
        timeline.onIsPlayingChanged(false)
        val pausedAt = timeline.currentTimeMs()
        assertEquals(11_000.0, pausedAt, 1.0)
        assertEquals(TimeSource.ANCHORED, timeline.snapshot().source)

        advanceMs(2_000)
        assertEquals(pausedAt, timeline.currentTimeMs(), 0.001)
        assertEquals(TimeSource.ANCHORED, timeline.snapshot().source)
    }
}
