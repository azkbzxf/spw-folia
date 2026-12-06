/* The window's left stage: the live sample of the chosen style and the 17-picture style shelf plus
 * the 随机 tile, laid out exactly like VisPlayground.tsx:425-530. StudioWindow already wraps this in
 * the stage <section>, so this component renders the two children only.
 *
 * 0.7.22 随机歌词样式: the last tile is Folia's `__random__` picker choice, never a renderer id.
 * v0.4.12 实时货架: the tiles are no longer `thumbs/<mode>.jpg` stills — each one is Folia's own
 * `LyricStylePicture`, i.e. the real renderer with upstream's image/hover-turn machine
 * (model/ShelfLive.tsx). The random tile stays a Shuffle glyph, drawn by the same function.
 *
 * v0.4.1 真实预览: the sample is no longer a simulation. The stage renders the *exact* config the
 * player page received (`usePlayerConfig`): the song that is playing, its
 * lyrics, the user's theme/background choices and — when enabled — the transparent-playback flag.
 * The same-origin `preview.html` iframe runs Folia's real renderer against that config and the
 * parent forwards the host's real clock/audio events into it (docs/live-preview-iframe.md), so the
 * window shows what the player window shows, including the transparent background (drawn as the
 * standard checkerboard here). If the iframe never reports ready (older bundle without preview.html,
 * missing child shim) Stage falls back to the captured-frame sample (StylePreview, Ken Burns) — the
 * pause button drives whichever sample is showing. */
import React, { useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { STYLE_COUNT, STYLE_ENTRIES, type StyleEntry } from './styles';
import StylePreview from './StylePreview';
import LivePreview from './LivePreview';
import { FALLBACK_VISUALIZER_MODE, useSettingsStore, type AnyStyleMode, type StyleMode } from './settings';
import { isModStyleMode, type ModStyleEntry } from './modStyles';
import { useInjectedMods, useModStyles } from './useInjectedMods';
import { usePlayerConfig } from '~/useConfigPublisher';
import { sendPlaybackControl } from '~/bridge';
import { usePlaybackClock } from '~/chrome/playback/playbackClock';
import { LyricStyleShelf, RANDOM_VISUALIZER_CHOICE, useShelfProbe, type ShelfValue } from './ShelfLive';

interface StageProps {
    t: (key: string) => string;
    visualizerMode: AnyStyleMode;
    onVisualizerModeChange: (mode: AnyStyleMode) => void;
    /** 0.7.22 随机池: whether the shelf should show the 随机 tile as chosen. */
    randomEnabled: boolean;
    onRandomChange: (enabled: boolean) => void;
    /** Whether the settings window is on screen: the injected overlay is hidden, not unmounted, and
     *  the shelf's preview clock must not keep a frame loop alive behind `display:none`. */
    active: boolean;
}

/* The tiles themselves live in `./ShelfLive` (Folia's LyricStylePicture + its image/hover machine);
 * this component only places the grid under the big sample, as VisPlayground does. */

/** issue #23: 模组样式的 preview 图（给 `StylePreview` 的兜底路径用）；找不到就是 null。 */
const resolveModPreview = (mode: string, entries: readonly ModStyleEntry[]): string | null =>
    entries.find(entry => entry.mode === mode)?.previewUrl ?? null;

const Stage: React.FC<StageProps> = ({ t, visualizerMode, onVisualizerModeChange, randomEnabled, onRandomChange, active }) => {
    /* 预览窗右上角那颗键 = **播放器的**播放/暂停键，不是「冻结这块小窗」。
     *
     * 以前它是纯本地 state：点它只让预览动画停住，播放器照旧在放 —— 用户看到的是「画面停了但
     * 声音还在走」，而按钮图标又和播放器真实状态无关（播放器自己暂停时它还画着 ⏸）。
     *
     * 现在两条方向都接上：
     *  - **读**：`usePlaybackClock().meta.playing` 是播放器推来的真实状态（`state` 事件里的
     *    `playing`，由 Shim/插件按宿主播放状态填）。图标与 `paused` 都跟随它。
     *  - **写**：点击发 `control` 的 `toggle`（与播放页播放条同一套协议，见 docs/protocol.md §3.1），
     *    页面**不自己改状态**，等宿主回推 `state` 再重绘 —— 这样宿主拒绝或延迟时不会出现
     *    「图标已经变了但声音没变」的假象。
     *
     * `paused` 同时驱动预览动画（LivePreview / 货架 / 兜底静态图）。播放器暂停时预览本来就该停，
     * 所以两者共用一个值不会打架；区别只在于这个值现在来自播放器而不是本地开关。 */
    const { meta } = usePlaybackClock();
    const playerPlaying = meta.playing;
    const paused = !playerPlaying;
    const togglePlayback = React.useCallback(() => {
        sendPlaybackControl('toggle');
    }, []);
    const [liveFailed, setLiveFailed] = useState(false);
    const settingsState = useSettingsStore();
    /* issue #23: 模组样式走「第二套并行清单」——一份只在运行期存在、绝不进 STYLE_ENTRIES 的清单。
     * `useInjectedMods()` 是已装清单（插件拥有的注入成员），`useModStyles()` 把它与「模组注册了哪些
     * visualizer」合成货架格。模组没装/没启用时这里是空数组，货架与计数完全与改动前一致。 */
    const injectedMods = useInjectedMods();
    const modEntries = useModStyles(injectedMods);
    /* 舞台大图与货架「选中格」都用**真正在画的那个 mode**：它现在就是 store 的
     * `visualizerMode`（内置 id 或 `mod:` 串），不再需要两份值合成。 */
    const effectiveMode = settingsState.visualizerMode;
    /* 两个上游组件要的是内置样式联合（它们按 mode 取字形/时钟）；模组样式对它们没有意义，
     * 传回落目标即可 —— 真正的画面由 `value={effectiveMode}` 与 `thumbUrl` 决定。 */
    const builtinMode: StyleMode = isModStyleMode(effectiveMode)
        ? FALLBACK_VISUALIZER_MODE
        : effectiveMode as StyleMode;
    // The player's current config, verbatim: no placeholder song, no guessed theme, no preset
    // background. `null` only until the player page has received its first config.
    const config = usePlayerConfig();
    const transparent = config?.background?.transparent === true;
    // The host probe reads the shelf through `window.__SPW_SHELF_STATE__` (see ShelfLive.tsx).
    useShelfProbe();

    return (
        <>
            {/* Big sample: Folia's real renderer in a scaled 1920x1080 iframe, showing the real song. */}
            <div
                className={`relative min-h-[160px] flex-1 overflow-hidden rounded-xl shadow-[0_0_0_1px_var(--st-line)]${transparent ? ' st-stage-transparent' : ''}`}
            >
                {config != null && (liveFailed
                    ? <StylePreview mode={builtinMode} paused={paused} thumbUrl={isModStyleMode(effectiveMode) ? resolveModPreview(effectiveMode, modEntries) : null} />
                    : (
                        <LivePreview
                            paused={paused}
                            config={config}
                            uploadedFonts={settingsState.uploadedFonts}
                            onError={() => setLiveFailed(true)}
                        />
                    ))}
                {transparent && (
                    <span className="absolute bottom-3 left-3 z-40 rounded-full bg-black/45 px-2.5 py-1 text-[11px] leading-none text-white/90">
                        {t('options.transparentPlayerBackground')}
                    </span>
                )}
                <button
                    type="button"
                    aria-label={t(paused ? 'options.resumePreview' : 'options.pausePreview')}
                    title={t(paused ? 'options.resumePreview' : 'options.pausePreview')}
                    /* 无障碍：这颗键切换的是播放器，告诉读屏软件它不是「预览」开关。 */
                    aria-pressed={!paused}
                    onClick={togglePlayback}
                    className="st-t-fast absolute right-3 top-3 z-40 grid h-8 w-8 place-items-center rounded-full bg-black/45 text-white hover:bg-black/65"
                >
                    {paused
                        ? <Play size={14} fill="currentColor" aria-hidden="true" />
                        : <Pause size={14} fill="currentColor" aria-hidden="true" />}
                </button>
            </div>

            {/* Style shelf: Folia's own 7-column grid of live pictures (4 where the window is one
                column), the count beside the heading. Choosing 随机 turns the pool on; choosing a
                style by hand turns it off again through the store's `setVisualizerMode`. */}
            <div className="flex shrink-0 flex-col">
                <h3 className="mb-2 flex min-h-6 items-center px-1 text-[13px] font-semibold leading-5 text-[color:var(--st-t2)]">
                    {t('options.lyricStyles')}
                    {/* 计数把模组格算进去：`STYLE_COUNT` 只数内置样式，模组格是本页新增的第二组。 */}
                    <span className="ml-1.5 font-normal text-[color:var(--st-t3)]" data-spw-style-count={STYLE_COUNT + modEntries.length}>
                        {STYLE_COUNT + modEntries.length}
                    </span>
                    {/* 诊断锚点（**永久保留**）：模组格的 previewUrl 是不是拿到了、URL 是什么，
                     * 从外面完全看不出来 —— 「画成 Puzzle 图标」既可能是没图，也可能是图 404。
                     * 这个属性把「货架到底拿到了什么」摊在 DOM 上，探针一次就能分清。 */}
                    <span
                        className="hidden"
                        data-spw-mod-entries={modEntries.map(entry => `${entry.mode}|${entry.previewUrl ?? 'null'}`).join(';')}
                        data-spw-mod-count={String(injectedMods.length)}
                        data-spw-mod-preview-entries={injectedMods.map(mod => `${mod.id}:${mod.previewEntry ?? 'null'}`).join(';')}
                    />
                </h3>
                <LyricStyleShelf
                    mode={builtinMode}
                    value={randomEnabled ? RANDOM_VISUALIZER_CHOICE : effectiveMode}
                    options={[
                        ...STYLE_ENTRIES.map((entry: StyleEntry) => ({
                            value: entry.mode as ShelfValue,
                            label: t(entry.labelKey) || entry.labelFallback,
                        })),
                        /* issue #23: 模组格是**第二组**，拼在内置样式之后、随机格之前。上游
                         * `PictureGrid` 只吃 `{value,label}[]`，所以这一步是安全的；而这批值
                         * **没有**进 `STYLE_ENTRIES` / `STYLE_MODE_SHELF_ORDER` / `STYLE_MODES`
                         * （那三处各有一条会炸的断言，见 modStyles.ts 文件头）。 */
                        ...modEntries.map((entry: ModStyleEntry) => ({
                            value: entry.mode as ShelfValue,
                            label: entry.label,
                        })),
                        { value: RANDOM_VISUALIZER_CHOICE as ShelfValue, label: t('ui.visualizerRandom') },
                    ]}
                    onChange={value => {
                        if (value === RANDOM_VISUALIZER_CHOICE) {
                            onRandomChange(true);
                            return;
                        }
                        /* 内置与模组走同一条路：`visualizerMode` 收得下两种值。 */
                        onVisualizerModeChange(value as AnyStyleMode);
                    }}
                    label={t('ui.animationMode')}
                    paused={paused}
                    active={active}
                    modEntries={modEntries}
                />
            </div>
        </>
    );
};

export default Stage;
