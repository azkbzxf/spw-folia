package dev.spw.folia

import java.util.concurrent.atomic.AtomicReference

// -----------------------------------------------------------------------------
// spw-folia: smooth playback clock for the WebView lyric/visualizer page.
// Clean-room Kotlin/JVM (pure stdlib, no coroutines, no Android/Workshop API deps).
// Drop this single file into spw-folia/src/main/kotlin/dev/spw/folia/ and wire the
// Workshop PlaybackExtensionPoint callbacks through WorkshopPlaybackCallbacks.
// Integration + measured accuracy: docs/audio-timeline.md.
// -----------------------------------------------------------------------------


/**
 * Playback status as reported by the SPW Workshop API (`PlaybackExtensionPoint.onStateChanged`).
 */
enum class PlaybackState { IDLE, BUFFERING, READY, ENDED }

/** Where the value returned by [PlaybackTimeline.currentTimeMs] comes from. */
enum class TimeSource {
    /** Extrapolated from the last 1 Hz position update plus monotonic clock. */
    INTERPOLATED,
    /** Frozen at an anchor: paused, buffering, ended, or not playing yet. */
    ANCHORED,
}

data class TimelineSnapshot(
    val positionMs: Double,
    val durationMs: Long,
    val playing: Boolean,
    val buffering: Boolean,
    val ended: Boolean,
    val rate: Double,
    val seekPending: Boolean,
    val source: TimeSource,
)

/**
 * Turns the Workshop API's ~1 Hz `onPositionUpdated` callbacks into a smooth 30-60 Hz playback
 * clock using a monotonic clock (`System.nanoTime` by default).
 *
 * Why this is needed: the host service updates plugin extensions once per second
 * (`PlaybackService.updateProgress` loop: `updateProgress(0,0)` + `delay(1000)`), which is far too
 * coarse for lyrics scroll / visualizer synchronization. The alternative - reading the host's
 * player object directly at 30-60 Hz - is described in `docs/audio-timeline.md` (`HostPlaybackProbe`)
 * but depends on obfuscated internals; this class is the safe, API-only path.
 *
 * Behavior contract:
 *  - **Playing**: `position = anchor + (now - anchorTime) * rate`, capped at
 *    [Config.maxExtrapolationMs] past the last update so a stalled feed cannot run away.
 *  - **Paused / buffering / ended**: time freezes at the anchor, and [TimelineSnapshot.source]
 *    reports [TimeSource.ANCHORED]. It also reports ANCHORED whenever a playing clock has stopped
 *    advancing in practice (hit the extrapolation cap or the track end): consumers use `source` to
 *    decide whether they may extrapolate on their own, so "playing" must never mean "frozen at a
 *    position while the page keeps running forward from it".
 *  - **Seek**: [onSeekTo] anchors optimistically at the target and **keeps interpolating at the
 *    playback rate** until an acknowledgement arrives; it then accepts the first position update
 *    within [Config.seekToleranceMs] of the target (or after [Config.seekAckWindowMs]); stale
 *    updates from the pre-seek position are ignored instead of yanking the clock backwards.
 *    Holding the optimistic anchor still at the target while still advertising `INTERPOLATED` is
 *    not allowed: the page extrapolates from its clock between 250 ms refreshes, so a pinned
 *    position makes it advance and snap back over and over (the "twitching frames" report).
 *  - **Drift**: each 1 Hz update is compared with the extrapolated value. Small residual: snap to
 *    the truth. Medium residual (120..800 ms): apply a partial correction so the UI moves
 *    smoothly. Large residual (>800 ms): hard snap (external seek/rate change/track edit).
 *  - **Rate**: learned from consecutive updates (`Δposition / ΔwallTime`) with EMA smoothing;
 *    explicit [onPlaybackRateChanged] wins until the next learning cycle.
 *  - **Stale pause callback (issue #16)**: while `playing = false`, [Config.selfHealConfirmations]
 *    consecutive *plausible* position advances are treated as proof that the host is actually
 *    playing, and the clock re-anchors into the playing state. See [observeAdvanceLocked] — this is
 *    the only rule here that deliberately lets observation overrule a host callback.
 *  - All public methods are thread-safe and may be called from the Workshop callback thread while
 *    the render thread reads [currentTimeMs].
 *
 * The clock is injectable for deterministic tests.
 */
class PlaybackTimeline(
    private val clockNanos: () -> Long = { System.nanoTime() },
    private val config: Config = Config(),
    /**
     * Notification that [Config.selfHealConfirmations] advancing packets overruled a stale
     * 「not playing」 state (issue #16). The argument is the position just anchored.
     *
     * Kept as a plain `(Double) -> Unit` instead of a logger call on purpose: this file is the
     * clean-room, stdlib-only timeline that also compiles and unit-tests outside the plugin (see
     * `poc/audio`), so it must not grow a dependency on the plugin's logging or the Workshop API.
     * Invoked **outside** the lock, so a caller may write a file or log without stalling the pump.
     */
    private val onSelfHeal: ((positionMs: Double) -> Unit)? = null,
) {
    data class Config(
        /** Fallback playback rate before any learning/observation. */
        val defaultRate: Double = 1.0,
        /** How long a seek waits for an authoritative position update before trusting updates again. */
        val seekAckWindowMs: Long = 2500,
        /** A position update within this distance of the seek target acknowledges the seek. */
        val seekToleranceMs: Double = 1500.0,
        /** Extra time to run past the last position update while playing. */
        val maxExtrapolationMs: Double = 2500.0,
        /** Residual above which the clock snaps immediately instead of drifting smoothly. */
        val hardDriftMs: Double = 800.0,
        /** Residual below which the clock snaps immediately (normal extrapolation error). */
        val softDriftMs: Double = 120.0,
        /** Fraction of a medium residual corrected per update (0 = ignore, 1 = full snap). */
        val softCorrectionGain: Double = 0.25,
        /** Learn playback rate from observed position deltas. */
        val rateLearning: Boolean = true,
        val minRate: Double = 0.25,
        val maxRate: Double = 4.0,
        /** EMA weight of a new rate observation. */
        val rateSmoothing: Double = 0.3,
        /** Ignore observations over spans shorter/longer than these (pause/seek/noise guards). */
        val rateMinSpanMs: Long = 300,
        val rateMaxSpanMs: Long = 5000,
        /** Observed rate must be at least this far from 1.0 to be treated as a real rate change. */
        val rateNoOpBand: Double = 0.005,
        val residualHistory: Int = 128,

        /**
         * issue #16 自愈：需要连续多少**次增量**都「看起来在前进」，才允许把 `playing=false`
         * 纠正成在播。取 2 意味着需要三包位置数据（第一包只当基线，后两包各给出一次增量）。
         *
         * 为什么是 2：一包不足以定论（宿主偶尔会重发同一位置、seek 刚落地、回调有抖动），而
         * 1 Hz 下两包只多等约 2 秒 —— 用户能接受，且明显好过「永远停在阶梯」。取 1 会让一次
         * 单包抖动就误判起播；取 3 以上则要等 3 秒以上才恢复，体验上开始像「没修」。
         */
        val selfHealConfirmations: Int = 2,
        /**
         * 一包位置数据算「在前进」所需的**最小增量**（毫秒）。
         *
         * 位置回调是 1 Hz 的，所以正常播放的增量在 1000 ms 上下。这里用 200 ms 而不是 0：
         * 位置**保持不变**（暂停、缓冲、seek 后停在原地）时增量是 0，绝不能算作前进。
         */
        val advanceMinDeltaMs: Double = 200.0,
        /**
         * 一包位置数据算「在前进」允许的**最大增量**（毫秒）。
         *
         * 上界防的是「跳变被当成播放」：拖动进度条、切歌、宿主重发远处位置都会产生远超 1 Hz
         * 的增量。5000 ms 给 1 Hz 回调留出足够余量（宿主的更新循环偶尔会慢一拍），同时把
         * 「跳到 30 秒之后」这类真实跳变排除在自愈证据之外 —— 那种情况交给既有的漂移/seek 逻辑。
         */
        val advanceMaxDeltaMs: Double = 5000.0,
        /**
         * 用户主动暂停后，**忽略位置前进证据**的窗口（毫秒）。
         *
         * 这是「保留暂停语义」的核心：真实 `onIsPlayingChanged(false)` 之后，宿主可能还有一两包
         * 已经排队的旧位置数据（回调与位置是两条独立通道），它们的增量看起来完全像播放。在这个
         * 窗口内不采信前进证据，窗口外才允许自愈 —— 于是「用户真暂停、位置不动」永远不会被
         * 翻成在播，而「宿主谎报 paused、位置一直涨」在窗口结束后仍能自愈。
         *
         * 窗口只在**真正的 true→false 跳变**上开启（见 [onIsPlayingChanged]）：状态本来就是 false
         * 时的重复 false 是零信息声明，若也开窗口，一条宿主反复重播的旧状态就能无限期压住自愈。
         *
         * 3000 ms 对应 issue #16 日志里「启用约 3 s 后宿主补发陈旧 false 回调」的量级：窗口要
         * 短到用户手动暂停后再继续播放（那会带来真实的 true 回调，直接清掉窗口）不受影响，又要
         * 长到能盖住宿主那批迟到的位置包。
         */
        val pauseGraceMs: Long = 3000,
    )

    /** Cumulative diagnostics; useful for tests and for the plugin's debug panel. */
    data class Stats(
        val updates: Long,
        val seeks: Long,
        val seeksAcked: Long,
        val seeksTimedOut: Long,
        val hardSnaps: Long,
        val softCorrections: Long,
        val rateObservations: Long,
        val rateChanges: Long,
        val staleUpdatesIgnored: Long,
        /**
         * issue #16：有多少次「宿主说没播、但位置连续前进」被自愈纠正成在播。
         *
         * 这是验证修复是否真的生效的**唯一可观测判据**（真机日志里应看到该值从 0 变成 1，
         * 并伴随 `state -> helper: ... playing=true`，且**不需要**用户暂停再播放）。
         */
        val selfHeals: Long,
        val meanAbsResidualMs: Double,
        val p95AbsResidualMs: Double,
        val maxAbsResidualMs: Double,
        val lastResidualMs: Double,
        val rate: Double,
    )

    private val lock = Any()
    private var anchorPosMs = 0.0
    private var anchorNanos = clockNanos()
    private var playing = false
    private var buffering = false
    private var ended = false
    private var durationMs = 0L
    private var rate = config.defaultRate
    private var anchorRate = config.defaultRate

    private var lastUpdatePosMs = Double.NaN
    private var lastUpdateNanos = 0L
    private var lastUpdateWasPlaying = false

    private var pendingSeekTargetMs = Double.NaN
    private var pendingSeekOldPosMs = Double.NaN
    private var pendingSeekDeadlineNanos = 0L

    /**
     * 「宿主说在播，但我们还不知道播到哪」—— issue #16 的那一态。
     *
     * 插件被停用再启用时，SPW 不一定补发 `onIsPlayingChanged`（上游 0.1.0-dev24 才给
     * `WorkshopApi.Playback.isPlaying()`，并在 KDoc 里明确「不保证插件启用时收到初始状态」）。
     * 我们这里默认 [playing] = false，于是页面把状态映射成 `PAUSED`、停止时间外推，只能跟 1 Hz
     * 的位置回调走 —— 表现就是歌词每秒跳一两帧。
     *
     * **不能拿到 `true` 就立刻翻 [playing]**：此刻 `anchorPosMs` 还是 0（`currentTimeLocked` 在
     * `!playing` 时只返回锚点），直接翻会从 0:00 开始外推，直到下一个位置包（残差超阈值）硬跳回来。
     * 那是把「阶梯」换成了「一次可见的回跳」，同样难看。所以这里只记一个待定标记，等第一包位置
     * 数据到了再一起锚定 —— 最多多等一个位置回调周期（≤1 s，与现状相同，不引入回归）。
     */
    private var pendingInitialPlaying = false

    /**
     * issue #16 自愈的证据链：连续多少包位置数据「看起来在前进」，以及用于算增量的上一包。
     *
     * 与 [pendingInitialPlaying] 互补而不是重复：pending 是「宿主**主动说**在播」（查询答案），
     * 只在 `isPlaying()` 可用的宿主上存在；这条是「宿主**实际在动**」（观测事实），对宿主版本、
     * 回调顺序都不敏感 —— 正是 issue #16 里唯一可靠的信号。
     */
    private var advanceStreak = 0
    private var lastAdvancePosMs = Double.NaN
    private var lastAdvanceNanos = 0L

    /**
     * 最近一次**真实** `onIsPlayingChanged(false)` 的时刻（[NO_PAUSE_CALLBACK] = 还没收到过）。
     *
     * 暂停语义靠它守住：回调之后 [Config.pauseGraceMs] 内一律不采信「位置在前进」，因为宿主可能
     * 还有一两包在暂停前排队的旧位置数据，它们的增量与真实播放无法区分。窗口外仍允许自愈 ——
     * 见 [observeAdvanceLocked] 的 KDoc。
     */
    private var pauseCallbackNanos = NO_PAUSE_CALLBACK

    private val residuals = ArrayDeque<Double>()
    private var updates = 0L
    private var seeks = 0L
    private var seeksAcked = 0L
    private var seeksTimedOut = 0L
    private var hardSnaps = 0L
    private var softCorrections = 0L
    private var rateObservations = 0L
    private var rateChanges = 0L
    private var staleUpdatesIgnored = 0L
    private var selfHeals = 0L
    private var lastResidualMs = 0.0

    // ---------------------------------------------------------------- inputs

    /** Called from `PlaybackExtensionPoint.onPositionUpdated` (1 Hz, milliseconds). */
    fun onPositionUpdated(positionMs: Long) {
        val now = clockNanos()
        val pos = positionMs.toDouble()
        var selfHealedAt: Double? = null
        synchronized(lock) {
            updates++
            val target = pendingSeekTargetMs
            if (!target.isNaN()) {
                val acked = Math.abs(pos - target) <= config.seekToleranceMs
                val timedOut = now - pendingSeekDeadlineNanos >= 0
                when {
                    acked -> {
                        seeksAcked++
                        clearPendingSeek()
                        reanchor(pos, now)
                        rememberUpdate(pos, now)
                    }
                    timedOut -> {
                        seeksTimedOut++
                        clearPendingSeek()
                        reanchor(pos, now)
                        rememberUpdate(pos, now)
                    }
                    // Stale update from before the seek: keep the optimistic target anchor.
                    Math.abs(pos - pendingSeekOldPosMs) <= config.hardDriftMs -> {
                        staleUpdatesIgnored++
                        rememberUpdate(pos, now)
                    }
                    // Update is neither old nor target: the seek landed somewhere else; accept it.
                    else -> {
                        seeksTimedOut++
                        clearPendingSeek()
                        reanchor(pos, now)
                        rememberUpdate(pos, now)
                    }
                }
                return
            }

            if (playing && !buffering && !ended && !lastUpdatePosMs.isNaN()) {
                val predicted = extrapolate(now)
                val residual = pos - predicted
                lastResidualMs = residual
                recordResidual(residual)
                learnRate(pos, now)
                when {
                    Math.abs(residual) > config.hardDriftMs -> {
                        hardSnaps++
                        reanchor(pos, now)
                    }
                    Math.abs(residual) > config.softDriftMs -> {
                        softCorrections++
                        // Move part of the way toward the truth without a visible jump.
                        reanchor(predicted + residual * config.softCorrectionGain, now)
                    }
                    else -> reanchor(pos, now)
                }
            } else {
                reanchor(pos, now)
            }
            /* issue #16：启用时查到「在播」但当时没有位置，等到这一包位置数据再一起进入播放态。
             * 顺序很重要 —— **先 reanchor 再翻 playing**，否则从 0:00 起外推会先闪一下。
             * 放在最后是安全的：上面那个分支按 `!playing` 走了「无插值」路径，结果就是精确锚定到 pos。 */
            if (pendingInitialPlaying) {
                pendingInitialPlaying = false
                playing = true
                if (durationMs > 0 && pos < durationMs - 250.0) ended = false
                resetRateSpan()
            } else {
                // issue #16 自愈：宿主「说不播」但「位置一直在涨」时，以观测事实为准。
                // 这里同样遵循「先 reanchor 再翻 playing」—— 上面的 `!playing` 分支已经把锚点
                // 精确设成 pos，翻状态后不会从旧锚点起跳。
                if (observeAdvanceLocked(pos, now)) selfHealedAt = pos
            }
            rememberUpdate(pos, now)
        }
        // 回调在锁外触发：调用方可能写日志/落盘，不能让它卡住 100 ms 的 state 泵或渲染线程。
        selfHealedAt?.let { onSelfHeal?.invoke(it) }
    }

    /** Called from `PlaybackExtensionPoint.onIsPlayingChanged`. */
    fun onIsPlayingChanged(isPlaying: Boolean) {
        val now = clockNanos()
        synchronized(lock) {
            /* 任何真实回调都让「待定初始状态」作废：上游 KDoc 明说查询与回调不是原子操作，
             * 回调比我们的初始化查询更新，必须以它为准（否则 pending 会在下一包位置数据里
             * 把状态又翻回 true）。 */
            pendingInitialPlaying = false
            /* issue #16：**零信息的回调必须真的零影响**。
             *
             * 只有「真正改变状态」的那条回调才动暂停窗口和自愈证据：
             *  - `true`：清窗口、清证据（明确在播，不需要自愈）；
             *  - 真正的 true→false 跳变：开窗口、清证据（用户可能刚按了暂停）。
             *
             * 「`playing` 本来就是 false 时又来一条 false」不改变任何状态，多半是宿主在插件重新
             * 启用时重播自己缓存的旧状态（issue #16 日志里的 `callback playing first: false` 就落在
             * 位置回调已经跑了几百次之后）。如果它也开窗口，一条每几秒重播一次的旧状态就能把窗口
             * 无限续上、自愈永远等不到机会；如果它清证据，连续前进的证据链同样永远攒不够。两种写法
             * 都会让 issue 原样复发，所以这里对它**什么都不做**。
             *
             * 代价：用户暂停时宿主若恰好重播一条 false，窗口不会开，自愈可能比预期早 2 包生效。
             * 但用户真暂停时位置不动，位置判定（[observeAdvanceLocked] 规则 2）本身就挡住了。 */
            if (isPlaying) {
                pauseCallbackNanos = NO_PAUSE_CALLBACK
                advanceStreak = 0
            } else if (playing) {
                pauseCallbackNanos = now
                advanceStreak = 0
            }
            if (isPlaying == playing) return
            if (isPlaying) {
                // Resume from wherever the frozen clock was.
                reanchor(currentTimeLocked(now), now)
                playing = true
                if (durationMs > 0 && anchorPosMs < durationMs - 250.0) ended = false
            } else {
                reanchor(currentTimeLocked(now), now)
                playing = false
            }
            resetRateSpan()
        }
    }

    /**
     * 启用时向宿主主动查到的播放状态（issue #16）。[positionKnown] 告诉我们是否**已经**拿到过一包
     * 位置数据 —— 决定是能立刻翻状态，还是必须等位置。
     *
     * 调用点是 `FoliaPlaybackExtension` 创建时的那一次 `WorkshopApi.Playback.isPlaying()`。
     * 只在「认为没在播、但宿主说在播」时才有意义；其余情况什么也不做，避免把用户主动暂停覆盖掉。
     */
    fun onInitialPlaying(isPlaying: Boolean) {
        if (!isPlaying) return
        val now = clockNanos()
        synchronized(lock) {
            if (playing) return
            /* 「宿主说在播」也是一条与暂停回调互斥的证据：查询答案与随后的陈旧 false 回调
             * （issue #16 的真实时序）之间，暂停窗口不应该被我们自己刚拿到的答案挡住。 */
            pauseCallbackNanos = NO_PAUSE_CALLBACK
            clearAdvanceEvidence()
            if (lastUpdatePosMs.isNaN()) {
                // 没有位置锚点：只记待定，等 onPositionUpdated 一起锚定（见 pendingInitialPlaying）。
                pendingInitialPlaying = true
            } else {
                // 已经有位置了（位置回调先于扩展创建 / 之前跑过），可以安全地原地起播。
                reanchor(currentTimeLocked(now), now)
                playing = true
                if (durationMs > 0 && anchorPosMs < durationMs - 250.0) ended = false
                resetRateSpan()
            }
        }
    }

    /** Called from `PlaybackExtensionPoint.onStateChanged`. */
    fun onStateChanged(state: PlaybackState) {
        val now = clockNanos()
        synchronized(lock) {
            /* 状态机上的每一次跳变都会让「位置在前进」失去意义：IDLE 归零、ENDED 停在结尾、
             * BUFFERING/READY 是宿主自己的节流。证据链一律清空，避免跨越状态边界把两包无关的
             * 位置拼成一次「前进」（issue #16 自愈只认连续、同一次播放内的前进）。 */
            clearAdvanceEvidence()
            when (state) {
                PlaybackState.IDLE -> {
                    clearPendingSeek()
                    playing = false
                    buffering = false
                    ended = false
                    durationMs = 0L
                    reanchor(0.0, now)
                    resetRateSpan()
                }
                PlaybackState.BUFFERING -> {
                    if (!buffering) reanchor(currentTimeLocked(now), now)
                    buffering = true
                    resetRateSpan()
                }
                PlaybackState.READY -> {
                    if (buffering) reanchor(currentTimeLocked(now), now)
                    buffering = false
                    ended = false
                    resetRateSpan()
                }
                PlaybackState.ENDED -> {
                    if (durationMs > 0) reanchor(durationMs.toDouble(), now) else reanchor(currentTimeLocked(now), now)
                    ended = true
                    playing = false
                    resetRateSpan()
                }
            }
        }
    }

    /** Called from `PlaybackExtensionPoint.onSeekTo`; `targetMs` may be clamped by the host later. */
    fun onSeekTo(targetMs: Long) {
        val now = clockNanos()
        synchronized(lock) {
            seeks++
            val target = clampToTrack(targetMs.toDouble())
            pendingSeekOldPosMs = currentTimeLocked(now)
            pendingSeekTargetMs = target
            pendingSeekDeadlineNanos = now + config.seekAckWindowMs * 1_000_000L
            ended = false
            reanchor(target, now)
            resetRateSpan()
            /* 拖动进度条本身就会让位置「跳一大步」，那不是播放证据；而且 seek 期间用户常常是
             * 暂停状态（拖到目标处再松手播放）。清空证据链，让自愈只建立在 seek 之后连续的前进上。 */
            clearAdvanceEvidence()
        }
    }

    /** Explicit speed change (e.g. plugin setting); otherwise rate is learned from updates. */
    fun onPlaybackRateChanged(newRate: Double) {
        val now = clockNanos()
        synchronized(lock) {
            val r = newRate.coerceIn(config.minRate, config.maxRate)
            if (Math.abs(r - rate) < 1e-9) return
            reanchor(currentTimeLocked(now), now)
            rate = r
            anchorRate = r
            rateChanges++
            resetRateSpan()
        }
    }

    /** New track / new duration; `startPositionMs` defaults to 0. */
    fun onTrackChanged(durationMs: Long, startPositionMs: Long = 0L) {
        val now = clockNanos()
        synchronized(lock) {
            clearPendingSeek()
            this.durationMs = if (durationMs > 0) durationMs else 0L
            rate = config.defaultRate
            anchorRate = config.defaultRate
            ended = false
            reanchor(clampToTrack(startPositionMs.toDouble()), now)
            resetRateSpan()
        }
    }

    // ---------------------------------------------------------------- outputs

    /** Smooth current playback position in milliseconds. Thread-safe. */
    fun currentTimeMs(): Double = synchronized(lock) { currentTimeLocked(clockNanos()) }

    fun snapshot(): TimelineSnapshot = synchronized(lock) {
        val now = clockNanos()
        TimelineSnapshot(
            positionMs = currentTimeLocked(now),
            durationMs = durationMs,
            playing = playing,
            buffering = buffering,
            ended = ended,
            rate = rate,
            seekPending = !pendingSeekTargetMs.isNaN(),
            source = if (clockIsAdvancingLocked(now)) TimeSource.INTERPOLATED else TimeSource.ANCHORED,
        )
    }

    fun stats(): Stats = synchronized(lock) {
        val abs = residuals.map { Math.abs(it) }
        val sorted = abs.sorted()
        Stats(
            updates = updates,
            seeks = seeks,
            seeksAcked = seeksAcked,
            seeksTimedOut = seeksTimedOut,
            hardSnaps = hardSnaps,
            softCorrections = softCorrections,
            rateObservations = rateObservations,
            rateChanges = rateChanges,
            staleUpdatesIgnored = staleUpdatesIgnored,
            selfHeals = selfHeals,
            meanAbsResidualMs = if (abs.isEmpty()) 0.0 else abs.average(),
            p95AbsResidualMs = if (sorted.isEmpty()) 0.0 else sorted[Math.min(sorted.size - 1, (sorted.size * 95) / 100)],
            maxAbsResidualMs = if (sorted.isEmpty()) 0.0 else sorted.last(),
            lastResidualMs = lastResidualMs,
            rate = rate,
        )
    }

    /** Reset all state (plugin reload / helper restart). */
    fun reset() {
        val now = clockNanos()
        synchronized(lock) {
            anchorPosMs = 0.0
            anchorNanos = now
            playing = false
            buffering = false
            ended = false
            durationMs = 0L
            rate = config.defaultRate
            anchorRate = config.defaultRate
            lastUpdatePosMs = Double.NaN
            lastUpdateNanos = 0L
            lastUpdateWasPlaying = false
            pendingInitialPlaying = false
            clearPendingSeek()
            clearAdvanceEvidence()
            pauseCallbackNanos = NO_PAUSE_CALLBACK
            residuals.clear()
            updates = 0; seeks = 0; seeksAcked = 0; seeksTimedOut = 0
            hardSnaps = 0; softCorrections = 0; rateObservations = 0; rateChanges = 0
            staleUpdatesIgnored = 0; selfHeals = 0; lastResidualMs = 0.0
        }
    }

    // ---------------------------------------------------------------- internals

    /** Position at `now` assuming uninterrupted interpolation since the anchor. Caller holds lock. */
    private fun currentTimeLocked(now: Long): Double {
        if (!playing || buffering || ended) return clampToTrack(anchorPosMs)
        return clampToTrack(extrapolate(now))
    }

    /**
     * Whether [currentTimeLocked] will actually produce a larger value one millisecond from [now].
     *
     * `playing = true` alone is not enough to promise a moving clock: buffering and ended stop it,
     * the extrapolation cap stops it after [Config.maxExtrapolationMs] without a fresh position
     * update, and [clampToTrack] stops it once the anchor reaches `durationMs`. In all of those
     * cases the page must pin its time instead of extrapolating on its own — otherwise it advances
     * between two 250 ms clock refreshes and is snapped back by the next one, every refresh, which
     * shows up as the whole visual alternating between two adjacent frames.
     *
     * Caller holds [lock].
     */
    private fun clockIsAdvancingLocked(now: Long): Boolean {
        if (!playing || buffering || ended) return false
        if (anchorRate <= 0.0) return false
        val elapsedMs = (now - anchorNanos) / 1_000_000.0
        if (elapsedMs >= config.maxExtrapolationMs) return false
        if (durationMs > 0) {
            val raw = anchorPosMs + elapsedMs.coerceAtLeast(0.0) * anchorRate
            if (raw >= durationMs.toDouble()) return false
        }
        return true
    }

    private fun extrapolate(now: Long): Double {
        val elapsedMs = (now - anchorNanos) / 1_000_000.0
        val dt = elapsedMs.coerceIn(0.0, config.maxExtrapolationMs)
        /* A pending seek must keep advancing from its optimistic target at the playback rate.
         * Pinning the position at the target until the acknowledgement used to make this clock
         * report a frozen value while `source` still said INTERPOLATED; the page then ran ahead
         * from every clock refresh and was pulled back by the next one (visible twitch). The
         * acknowledgement path re-anchors to the authoritative position as soon as it arrives. */
        return anchorPosMs + dt * anchorRate
    }

    private fun reanchor(positionMs: Double, now: Long) {
        anchorPosMs = clampToTrack(positionMs)
        anchorNanos = now
    }

    private fun rememberUpdate(pos: Double, now: Long) {
        lastUpdatePosMs = pos
        lastUpdateNanos = now
        lastUpdateWasPlaying = playing && !buffering && !ended
    }

    private fun resetRateSpan() {
        lastUpdatePosMs = Double.NaN
        lastUpdateNanos = 0L
        lastUpdateWasPlaying = false
    }

    private fun clearPendingSeek() {
        pendingSeekTargetMs = Double.NaN
        pendingSeekOldPosMs = Double.NaN
        pendingSeekDeadlineNanos = 0L
    }

    /** 丢掉「位置在前进」的证据链。任何状态跳变/seek/重置都会让旧证据失去意义。 */
    private fun clearAdvanceEvidence() {
        advanceStreak = 0
        lastAdvancePosMs = Double.NaN
        lastAdvanceNanos = 0L
    }

    /**
     * issue #16 自愈：在 `playing = false` 时用**观测事实**判断宿主其实在播，并原地起播。
     *
     * ## 为什么需要它
     *
     * 插件重新启用时，宿主可能先给一个正确的 `isPlaying() = true`，几秒后再补发一条**陈旧**的
     * `onIsPlayingChanged(false)`（issue #16 日志：位置回调已跑了几百次，`callback playing first`
     * 却是 false）。按「回调优先」的直觉实现，那条陈旧 false 会把状态打回暂停，页面映射成
     * `PAUSED`、停止外推，于是又只剩 1 Hz 位置回调的阶梯 —— 这正是 v0.6.0 没修好的原因。
     *
     * 任何「回调 vs 查询谁先到」的仲裁都会在这条时序上出错，因为**两条通道本身没有顺序保证**。
     * 唯一与顺序无关的信号是位置本身：用户说在播的曲目，位置在涨；暂停的曲目，位置不动。
     *
     * ## 判定规则（三条同时满足才自愈）
     *
     *  1. 当前 `!playing && !buffering && !ended`，且没有在途 seek —— 别的状态不归这里管；
     *  2. 这一包位置相对**上一包**的增量落在 [Config.advanceMinDeltaMs]..[Config.advanceMaxDeltaMs]：
     *     下界排除「位置不动」（暂停/缓冲），上界排除「跳变」（拖进度条/切歌）；
     *  3. 连续 [Config.selfHealConfirmations] 包都满足 1–2。
     *
     * ## 暂停语义怎么保住（关键）
     *
     * 自愈**不是无条件**的：最近一次真实 `onIsPlayingChanged(false)` 之后 [Config.pauseGraceMs]
     * 内，前进证据一律丢弃（[pauseCallbackNanos]）。用户真暂停时位置本来就不动，规则 2 已经
     * 挡住；这段窗口额外挡住「宿主还有一两包暂停前排队的旧位置数据」——它们的增量与真实播放
     * 无法区分。窗口过后仍允许自愈，因为**用户暂停后位置不会继续涨**，而宿主谎报 paused 时
     * 位置会一直涨。两个条件互斥，所以「真暂停」永远不会被翻回在播。
     *
     * 反过来说，用户暂停后再点播放会带来一条真实的 `onIsPlayingChanged(true)`，它清掉暂停窗口，
     * 于是正常的起播走回调路径，不依赖自愈。
     *
     * 调用方已持有 [lock]，且**已经 reanchor 到本包位置**，所以翻状态后是从权威位置起播。
     *
     * @return true 表示本包完成了自愈（调用方据此在锁外发通知）。
     */
    private fun observeAdvanceLocked(pos: Double, now: Long): Boolean {
        if (playing || buffering || ended) {
            // 已经在播（或处于不该自愈的状态）：不积累证据，避免状态切换时把旧包算进来。
            clearAdvanceEvidence()
            return false
        }
        val pausedAt = pauseCallbackNanos
        if (pausedAt != NO_PAUSE_CALLBACK && now - pausedAt < config.pauseGraceMs * 1_000_000L) {
            /* 刚收到真实暂停：窗口内不采信前进（见 KDoc）。
             *
             * 仍然更新基线（但不累积 streak）：窗口一过，下一包就能立刻和窗口内最后一包比较，
             * 不必再白等一包。基线本身是「暂停期间的位置」，不会让窗口外的判定变松。 */
            advanceStreak = 0
            lastAdvancePosMs = pos
            lastAdvanceNanos = now
            return false
        }
        val previous = lastAdvancePosMs
        val previousNanos = lastAdvanceNanos
        lastAdvancePosMs = pos
        lastAdvanceNanos = now
        if (previous.isNaN()) {
            advanceStreak = 0
            return false
        }
        val delta = pos - previous
        val spanMs = (now - previousNanos) / 1_000_000.0
        // 跨度也要像 1 Hz 回调：太短是重复包，太长说明中间断更过（回调丢了/插件刚启用），
        // 那一包的增量不能代表「连续前进」。
        val plausibleSpan = spanMs >= config.rateMinSpanMs && spanMs <= config.rateMaxSpanMs
        if (!plausibleSpan || delta < config.advanceMinDeltaMs || delta > config.advanceMaxDeltaMs) {
            advanceStreak = 0
            return false
        }
        advanceStreak++
        if (advanceStreak < config.selfHealConfirmations) return false

        // 观测到连续前进：宿主其实在播，回调说的是陈旧的。锚点已由调用方设成 pos。
        advanceStreak = 0
        lastAdvancePosMs = Double.NaN
        lastAdvanceNanos = 0L
        selfHeals++
        playing = true
        if (durationMs > 0 && pos < durationMs - 250.0) ended = false
        /* 证据链不能留着：起播后 learnRate 需要一对「都在播」的样本，否则第一包会被当成
         * 变速样本（跨度来自暂停期，Δpos/Δwall 完全错误）。 */
        resetRateSpan()
        return true
    }

    private fun clampToTrack(positionMs: Double): Double {
        var pos = positionMs.coerceAtLeast(0.0)
        if (durationMs > 0) pos = pos.coerceAtMost(durationMs.toDouble())
        return pos
    }

    private fun recordResidual(residualMs: Double) {
        residuals.addLast(residualMs)
        while (residuals.size > config.residualHistory) residuals.removeFirst()
    }

    /**
     * Learn rate from the two most recent raw position updates. Only observations taken while
     * continuously playing and spanning [Config.rateMinSpanMs]..[Config.rateMaxSpanMs] are used.
     */
    private fun learnRate(pos: Double, now: Long) {
        if (!config.rateLearning) {
            resetRateSpan()
            return
        }
        if (lastUpdatePosMs.isNaN() || !lastUpdateWasPlaying) {
            // No usable previous sample: the pair is reset after this update.
            lastUpdatePosMs = pos
            lastUpdateNanos = now
            lastUpdateWasPlaying = playing && !buffering && !ended
            return
        }
        val spanMs = (now - lastUpdateNanos) / 1_000_000.0
        if (spanMs < config.rateMinSpanMs || spanMs > config.rateMaxSpanMs) return
        val observed = (pos - lastUpdatePosMs) / spanMs
        if (observed < config.minRate || observed > config.maxRate) return
        rateObservations++
        val nearOne = Math.abs(observed - rate) <= config.rateNoOpBand
        if (!nearOne) {
            val blended = rate * (1.0 - config.rateSmoothing) + observed * config.rateSmoothing
            val next = blended.coerceIn(config.minRate, config.maxRate)
            if (Math.abs(next - rate) > config.rateNoOpBand) {
                rate = next
                anchorRate = next
                rateChanges++
            }
        }
        // Interpolation continues from the authoritative update anchored by the caller.
        lastUpdatePosMs = pos
        lastUpdateNanos = now
        lastUpdateWasPlaying = playing && !buffering && !ended
    }

    private companion object {
        /**
         * [pauseCallbackNanos] 的「从未收到过暂停回调」哨兵值。
         *
         * 不能用 0：假时钟在测试里从 1e9 ns 起步，但真实 `System.nanoTime()` 的起点任意，
         * 用一个不可能与「当前时刻」比较的极值才能保证「还没暂停过」这个语义不依赖时钟原点。
         */
        const val NO_PAUSE_CALLBACK = Long.MIN_VALUE
    }
}

// --- TimelineController: plugin-facing wrapper ---------------------------------



/**
 * Callback surface of the parts of SPW Workshop `PlaybackExtensionPoint` (1.19.0) that drive the
 * timeline. The plugin implements this by delegating its `PlaybackExtensionPoint` overrides; the
 * durations/seek-targets are passed through unchanged.
 *
 * Kept as a local interface (instead of depending on the Workshop API jar) so the timeline module
 * compiles and unit-tests as plain JVM code and the Lead can wire it inside the real plugin.
 */
interface WorkshopPlaybackCallbacks {
    /** `PlaybackExtensionPoint.onPositionUpdated(position: Long)` - about 1 Hz. */
    fun onPositionUpdated(position: Long)

    /** `PlaybackExtensionPoint.onIsPlayingChanged(isPlaying: Boolean)`. */
    fun onIsPlayingChanged(isPlaying: Boolean)

    /** `PlaybackExtensionPoint.onStateChanged(state: State)`; map host states to [PlaybackState]. */
    fun onStateChanged(state: PlaybackState)

    /** `PlaybackExtensionPoint.onSeekTo(position: Long)`. */
    fun onSeekTo(position: Long)

    /** Not a Workshop callback: call when the plugin learns the track duration (MediaItem.duration). */
    fun onDurationChanged(durationMs: Long)

    /** Not a Workshop callback: call when the track changes (`onBeforeLoadLyrics`/`onAfterLoadLyrics`). */
    fun onTrackChanged(durationMs: Long, startPositionMs: Long)
}

/**
 * Plugin-facing wrapper: owns a [PlaybackTimeline], implements [WorkshopPlaybackCallbacks], and
 * exposes the interpolated clock together with the last snapshot for the webview bridge.
 *
 * Wiring inside the real plugin:
 * ```
 * class SpwFoliaPlaybackExtension : PlaybackExtensionPoint {
 *     private val controller = TimelineController()
 *     override fun onPositionUpdated(position: Long) = controller.onPositionUpdated(position)
 *     override fun onIsPlayingChanged(isPlaying: Boolean) = controller.onIsPlayingChanged(isPlaying)
 *     override fun onStateChanged(state: State) = controller.onStateChanged(map(state))
 *     override fun onSeekTo(position: Long) = controller.onSeekTo(position)
 *     fun onMediaItemChanged(item: MediaItem?) = controller.onDurationChanged(item?.duration ?: 0)
 * }
 * // 30-60 Hz push loop (or poll on each webview frame):
 * bridge.post(controller.snapshotJson(nowMs()))
 * ```
 *
 * The optional [hostClock] hook lets the Lead swap in `HostPlaybackProbe` (see `docs/audio-timeline.md`):
 * when it returns a non-null position the timeline re-anchors to it instead of extrapolating; this
 * is the path to true 30-60 Hz position once the probe is validated on the real host.
 */
class TimelineController(
    private val timeline: PlaybackTimeline = PlaybackTimeline(),
    /** Optional high-rate position source (HostPlaybackProbe). Return null when unavailable. */
    private val hostClock: (() -> Long?)? = null,
) : WorkshopPlaybackCallbacks {

    private val lastSnapshot = AtomicReference<TimelineSnapshot?>(null)
    private val lastHostAnchorNanos = AtomicReference(0L)

    override fun onPositionUpdated(position: Long) {
        timeline.onPositionUpdated(position)
        lastSnapshot.set(timeline.snapshot())
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        timeline.onIsPlayingChanged(isPlaying)
        lastSnapshot.set(timeline.snapshot())
    }

    /**
     * Forward the one-shot 「host says it is playing」 fact from plugin start-up (issue #16).
     *
     * Deliberately **not** part of [WorkshopPlaybackCallbacks]: that interface mirrors the host's own
     * callbacks, and this has no host callback — it is the answer to a query the plugin makes itself.
     */
    fun onInitialPlaying(isPlaying: Boolean) {
        timeline.onInitialPlaying(isPlaying)
        lastSnapshot.set(timeline.snapshot())
    }

    override fun onStateChanged(state: PlaybackState) {
        timeline.onStateChanged(state)
        lastSnapshot.set(timeline.snapshot())
    }

    override fun onSeekTo(position: Long) {
        timeline.onSeekTo(position)
        lastSnapshot.set(timeline.snapshot())
    }

    override fun onDurationChanged(durationMs: Long) {
        // Keep the current position; only the track length changes.
        timeline.onTrackChanged(durationMs, timeline.currentTimeMs().toLong())
        lastSnapshot.set(timeline.snapshot())
    }

    override fun onTrackChanged(durationMs: Long, startPositionMs: Long) {
        timeline.onTrackChanged(durationMs, startPositionMs)
        lastSnapshot.set(timeline.snapshot())
    }

    fun onPlaybackRateChanged(rate: Double) {
        timeline.onPlaybackRateChanged(rate)
        lastSnapshot.set(timeline.snapshot())
    }

    /**
     * Smooth position used for lyric sync (ms). Polled by the webview bridge at frame rate.
     *
     * When a [hostClock] is configured it is used as a *correction* only: a direct host position is
     * authoritative, but hard-anchoring the timeline on every poll can produce backward steps when
     * the host's own 1 Hz update lands; instead the host reading is fed through the same 1 Hz
     * correction path at a bounded cadence (100 ms) so the timeline keeps its interpolation and
     * only slowly aligns to the host. This keeps the output monotonic in the common case.
     */
    fun positionMs(): Double {
        val host = hostClock
        if (host != null) {
            val now = System.nanoTime()
            val last = lastHostAnchorNanos.get()
            if (now - last >= HOST_CLOCK_MIN_INTERVAL_NANOS) {
                lastHostAnchorNanos.set(now)
                val direct = host()
                if (direct != null && direct >= 0) timeline.onPositionUpdated(direct)
            }
        }
        return timeline.currentTimeMs()
    }

    fun snapshot(): TimelineSnapshot =
        lastSnapshot.get() ?: timeline.snapshot().also { lastSnapshot.set(it) }

    fun stats(): PlaybackTimeline.Stats = timeline.stats()

    fun timeline(): PlaybackTimeline = timeline

    private companion object {
        /** Minimum spacing between direct host-position corrections (100 ms / 10 Hz). */
        const val HOST_CLOCK_MIN_INTERVAL_NANOS = 100_000_000L
    }
}
