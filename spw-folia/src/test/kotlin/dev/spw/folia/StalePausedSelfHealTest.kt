package dev.spw.folia

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * issue #16 第二轮：**陈旧的「没在播」回调**不能被当成用户暂停。
 *
 * ## 为什么 v0.6.0 的修复不够
 *
 * `InitialPlayingHandoffTest` 钉住的是「查到在播之后怎么接管时间线」。但真机时序是：
 *
 * ```
 * 启用 → isPlaying() = true → pendingInitialPlaying = true
 *      → 约 3 s 后宿主补发陈旧的 onIsPlayingChanged(false)   ← 日志里的 `callback playing first: false`
 *      → pending 被清掉，playing 保持 false
 *      → 页面映射成 PAUSED，只跟 1 Hz 位置回调 → 阶梯跳动
 * ```
 *
 * 也就是说：**任何「回调优先于查询」的仲裁都会输给这条陈旧回调**，因为两条通道之间没有顺序
 * 保证。修复因此不再仲裁谁更新，而是改用与顺序无关的观测事实 —— 位置在不在涨。
 *
 * ## 这里钉的四件事
 *
 *  1. 陈旧 false 之后，连续前进的位置包能把时间线自愈成 playing（这就是 issue 的场景）；
 *  2. 用户真暂停（位置不动）时，**过了暂停窗口也不会**被自愈翻成 playing；
 *  3. 位置跳变（拖进度条/切歌）不构成「在播」证据；
 *  4. 从来没有收到过任何回调时（老宿主没有 `isPlaying()`），前进的位置同样能自愈。
 *
 * 用假时钟：断言的是「某一时刻读到的位置」，真实时间会让它变成 flaky。
 */
class StalePausedSelfHealTest {

    private var now = 1_000_000_000L
    private fun clock(): Long = now
    private fun advanceMs(ms: Long) { now += ms * 1_000_000L }

    private fun timeline() = PlaybackTimeline(clockNanos = ::clock)

    /**
     * issue #16 的主场景：启用时宿主说在播，几秒后补发**陈旧**的 paused，然后位置继续涨。
     *
     * 断言分三段，缺一段都测不出真问题：
     *  - 陈旧回调之后必须先是 `playing = false`（否则测的不是这条路径）；
     *  - 位置继续前进若干包之后必须自愈（这是用户感知到的「不再阶梯」）；
     *  - 自愈之后时钟必须真的**外推**（`playing = true` 但不外推等于没修）。
     */
    @Test
    fun `a stale paused callback is overruled by advancing positions`() {
        val timeline = timeline()

        timeline.onInitialPlaying(true)
        timeline.onPositionUpdated(30_000)
        assertTrue("the handoff must have taken effect", timeline.snapshot().playing)

        // 宿主约 3 s 后补发那条陈旧的「没在播」—— issue #16 日志里的 `callback playing first: false`。
        advanceMs(3_000)
        timeline.onIsPlayingChanged(false)
        assertFalse(
            "this is the bug's entry point: the stale callback must really stop the clock first",
            timeline.snapshot().playing,
        )

        // 用户没有暂停，歌曲在继续：位置每秒涨 1000 ms。先越过暂停窗口，让这条用例只测自愈本身
        // （窗口另有专门的用例），不依赖 3000 ms 这个具体取值。
        advanceMs(4_000)
        var position = 37_000L
        repeat(3) {
            advanceMs(1_000)
            position += 1_000
            timeline.onPositionUpdated(position)
        }

        assertTrue(
            "consecutive plausible advances must heal the timeline; without this the lyric clock " +
                "stays on the 1 Hz staircase until the user pauses and resumes",
            timeline.snapshot().playing,
        )
        assertEquals("exactly one heal, not one per packet", 1L, timeline.stats().selfHeals)

        advanceMs(1_000)
        assertEquals(
            "after healing the clock must interpolate again, which is what removes the staircase",
            (position + 1_000).toDouble(), timeline.currentTimeMs(), 1.0,
        )
    }

    /**
     * 暂停语义：真实暂停后位置**不再前进**，即使过了暂停窗口也绝不能自愈。
     *
     * 这条是 [InitialPlayingHandoffTest] 里 `a real callback cancels a pending handoff` 的等价保护：
     * 那条钉「陈旧回调当场不被 pending 复活」，这条钉「之后也不会被自愈复活」。两条一起，才能
     * 说「用户主动暂停」这件事没有被新逻辑削弱。
     */
    @Test
    fun `a real pause is never healed back while the position stands still`() {
        val timeline = timeline()

        timeline.onPositionUpdated(30_000)
        timeline.onInitialPlaying(true)
        assertTrue(timeline.snapshot().playing)

        // 用户真的按了暂停。
        advanceMs(1_000)
        timeline.onIsPlayingChanged(false)
        assertFalse(timeline.snapshot().playing)

        // 位置停在原地：暂停窗口内两包 + 窗口外两包，全都不该被当成「在播」。
        repeat(2) {
            advanceMs(1_000)
            timeline.onPositionUpdated(30_000)
        }
        advanceMs(5_000)
        repeat(2) {
            advanceMs(1_000)
            timeline.onPositionUpdated(30_000)
        }

        assertFalse(
            "a frozen position is the definition of paused; healing here would make a paused song " +
                "scroll its lyrics",
            timeline.snapshot().playing,
        )
        assertEquals("no heal may ever be recorded for a paused track", 0L, timeline.stats().selfHeals)
        assertEquals("a paused clock stays at the anchor", 30_000.0, timeline.currentTimeMs(), 1.0)
    }

    /**
     * 暂停窗口存在的理由：真实暂停之后，宿主可能还有一两包**暂停前排队的**位置数据在路上。
     *
     * 回调与位置是两条独立通道，宿主调用 `onIsPlayingChanged(false)` 时，前一秒采到的位置可能
     * 还没送到插件。这些包的位置确实在涨（它们来自暂停前），与真实播放无法区分 —— 只有「刚收到
     * 暂停回调」这个时间信息能挡住它们。没有这个窗口，用户在暂停后 2 秒内会看到歌词自己再动一下
     * （然后又冻住），正是「暂停后动效自己抖一下」这类新 bug。
     *
     * 这条与 `a real pause is never healed back while the position stands still` 分工不同：那条测
     * 「位置不动」，这条测「位置还在动但是旧包」。
     */
    @Test
    fun `positions queued before a real pause cannot heal the timeline`() {
        val timeline = timeline()

        timeline.onPositionUpdated(30_000)
        timeline.onInitialPlaying(true)
        advanceMs(1_000)

        // 用户按下暂停。此刻宿主队列里还有三包暂停前采到的位置（1 Hz，三包足够攒出 streak = 2）。
        timeline.onIsPlayingChanged(false)
        advanceMs(1_000)
        timeline.onPositionUpdated(31_000) // 暂停前的旧包
        advanceMs(1_000)
        timeline.onPositionUpdated(32_000) // 暂停前的旧包
        advanceMs(1_000)
        timeline.onPositionUpdated(33_000) // 暂停前的旧包：没有窗口的话这里就自愈了

        assertFalse(
            "the grace window must swallow these in-flight packets: their deltas look exactly like " +
                "playback, and honouring them would make a paused track scroll one more line",
            timeline.snapshot().playing,
        )
        assertEquals(0L, timeline.stats().selfHeals)
    }

    /**
     * 宿主**反复重播**同一条陈旧 `false` 时，自愈不能被它无限期压住。
     *
     * 这是 issue #16 最容易修错的一处：如果「任何 false 回调都清证据 / 都开暂停窗口」，那么一条
     * 每秒重播一次的旧状态就能让证据链永远攒不够 —— 自愈永远等不到机会，issue 原样复发。所以
     * 「状态本来就是 false 时又来一条 false」必须**零影响**（零信息声明）。
     *
     * 这里只测「没在播期间」的重播：自愈之后再来的 false 是一次真实的 true→false 跳变，会被
     * 当作暂停（见 `a paused callback after a heal is still honoured`），那种情况两者无法区分。
     */
    @Test
    fun `repeated stale paused callbacks cannot block the heal`() {
        val timeline = timeline()

        // 从未收到 true：初始就是「没在播」，宿主每秒重播一次它的缓存状态。
        // 三包位置（第一包当基线，后两包各给一次增量）足够触发自愈；中间的 false 重播必须是空操作。
        var position = 30_000L
        repeat(3) {
            advanceMs(1_000)
            position += 1_000
            timeline.onIsPlayingChanged(false) // 零信息重播：状态本来就是 false
            timeline.onPositionUpdated(position)
        }

        assertTrue(
            "a host that keeps re-announcing its cached paused state must not disable the heal; " +
                "the position is the fact and it keeps advancing",
            timeline.snapshot().playing,
        )
        assertEquals(1L, timeline.stats().selfHeals)
    }

    /**
     * 自愈**之后**再来一条 `false`，必须被当成真实暂停 —— 这是自愈的边界，也是它的安全阀。
     *
     * 自愈与「用户暂停」在观测上无法区分（都是「之前说没播」），区别只在位置：自愈由位置前进
     * 触发，而这条回调明确否定了播放。如果这里也忽略回调，用户暂停就永远按不下去了 —— 那是比
     * 阶梯跳动严重得多的 bug。所以每次自愈都只是一次「纠正」，不是「以后都听我的」。
     */
    @Test
    fun `a paused callback after a heal is still honoured`() {
        val timeline = timeline()

        timeline.onPositionUpdated(30_000)
        advanceMs(1_000)
        timeline.onPositionUpdated(31_000)
        advanceMs(1_000)
        timeline.onPositionUpdated(32_000)
        assertTrue("precondition: the position healed the timeline", timeline.snapshot().playing)

        // 用户真的按了暂停。
        advanceMs(1_000)
        timeline.onIsPlayingChanged(false)
        assertFalse(
            "the heal must not make the timeline deaf to real pauses — that would be worse than " +
                "the staircase",
            timeline.snapshot().playing,
        )

        // 位置不动，确认不会被再次自愈复活。
        advanceMs(4_000)
        timeline.onPositionUpdated(32_000)
        advanceMs(1_000)
        timeline.onPositionUpdated(32_000)
        assertFalse(timeline.snapshot().playing)
    }

    /**
     * 跳变不是播放证据：拖动进度条/切歌会让位置一次涨几十秒，那种增量与 1 Hz 播放完全不同。
     *
     * 如果这条失守，用户拖完进度条后插件会自行「起播」—— 而他其实是暂停着在找位置。
     */
    @Test
    fun `a position jump is not accepted as playback evidence`() {
        val timeline = timeline()

        timeline.onPositionUpdated(30_000)
        timeline.onInitialPlaying(true)
        advanceMs(1_000)
        timeline.onIsPlayingChanged(false)
        advanceMs(4_000) // 越过暂停窗口，确保不是因为窗口才没自愈

        advanceMs(1_000)
        timeline.onPositionUpdated(31_000) // 一包正常前进：streak = 1
        advanceMs(1_000)
        timeline.onPositionUpdated(120_000) // 拖到 2:00：delta 89 s，远超上界

        assertFalse(
            "a seek-sized jump must reset the evidence instead of counting as playback",
            timeline.snapshot().playing,
        )
        assertEquals(0L, timeline.stats().selfHeals)
    }

    /**
     * 没有任何回调的宿主（`isPlaying()` 之前的老版本 / 查询失败）：位置前进是唯一可用信号。
     *
     * 这条保证自愈不依赖「先收到过一条 true 或 false 回调」，否则 issue #16 在 1.19.x 上仍然无解。
     */
    @Test
    fun `advancing positions heal a timeline that never received any callback`() {
        val timeline = timeline()

        timeline.onPositionUpdated(30_000)
        assertFalse(timeline.snapshot().playing)

        advanceMs(1_000)
        timeline.onPositionUpdated(31_000)
        assertFalse("one packet alone is not enough — a single stale packet must not start the clock", timeline.snapshot().playing)

        advanceMs(1_000)
        timeline.onPositionUpdated(32_000)
        assertTrue(
            "two consecutive advances are the proof that the host is playing, with or without callbacks",
            timeline.snapshot().playing,
        )
        assertEquals(1L, timeline.stats().selfHeals)
    }
}
