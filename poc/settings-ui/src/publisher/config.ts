/* Builds the `config` event the host page receives (protocol §4) and pushes it at most 10 Hz.
 * The payload is Folia's own `ObsBrowserSourceConfig`, assembled from our settings store + the
 * plugin's track/lyrics inputs, so the page can hand it to its visualizer untouched. */
import type { Line, LyricData, Theme, Word } from '@/types';
import type { ObsBrowserSourceConfig } from '@/types/obsBrowserSource';
import type { VisualizerTuningBundle } from '@/components/visualizer/tuningRegistry';
import { DEFAULT_SUBTITLE_OVERLAY_LAYOUT } from '@/utils/lyrics/subtitleOverlayLayout';
import { DEFAULT_LYRIC_RENDER_QUALITY } from '@/utils/lyricRenderQuality';
import type { LyricAntialias, LyricRenderQuality, LyricRenderScale } from '@/types';
import { normalizeMachiTuning } from '@/components/visualizer/machi/machiTuning';
import {
    type BackgroundMode,
    type SettingsSnapshot,
    type StyleMode,
    BACKGROUND_TUNING_DEFAULTS,
    DEFAULT_COMMON_BACKGROUND,
    STYLE_TUNING_DEFAULTS,
} from '~/model/settings';
import { suppressesClosingPoster, transparentStyleTuning } from '~/model/transparencyCompat';
import { normalizeRandomModes } from '~/model/settings';
import { attachInterludes } from './interludes';
import { parseFontFamilyStack } from './themeFonts';
import { DEFAULT_THEME } from './deriveTheme';

export const CONFIG_MIN_INTERVAL_MS = 100; // ≤10 Hz, protocol §4
export const CONFIG_JUMP_THRESHOLD_SEC = 0.35; // OBS_CLOCK_JUMP_THRESHOLD_SEC
export const CONFIG_SEED_FALLBACK = 'sonnet';

export type PlayerStateName = 'IDLE' | 'PLAYING' | 'PAUSED';
export type SubtitleContentMode = 'translation' | 'romanization' | 'both' | 'none';

export interface PublisherWord {
    text: string;
    startMs: number;
    endMs: number;
}

export interface PublisherLyricLine {
    startMs: number;
    endMs: number;
    main: string;
    sub?: string;
    romanization?: string;
    id?: string;
    words?: PublisherWord[];
}

export interface PublisherTrack {
    id: string;
    title: string;
    artist?: string | null;
    album?: string | null;
    coverUrl?: string | null;
    durationMs?: number;
    lyrics?: PublisherLyricLine[] | null;
}

export interface PublisherInputs {
    settings: SettingsSnapshot;
    track: PublisherTrack | null;
    lyricOffsetMs: number;
    playerState: PlayerStateName;
    theme: Theme;
    subtitleTheme?: Theme;
    isDaylight: boolean;
    seed?: string;
    /**
     * 当前选中的**模组样式**是否由宿主画背景（`ModStyleEntry.hostBackground`）。内置样式传
     * `undefined`。
     *
     * 必须由调用方传进来而不是在这里读全局：`buildConfig` 是纯函数、在发布那一刻执行，而
     * `window.__SPW_FOLIA_MOD_VISUALIZERS__` 可能在那一刻还没就绪（模组异步激活）。传进来的值
     * 与货架用的是同一份，所以「货架怎么判」与「发出去的配置怎么判」永远一致。
     */
    modHostBackground?: boolean;
    /**
     * 模组样式自己画满视口时，是否**保留**透明窗口（接受品红雾）。缺省 `true`。
     *
     * 与 `transparencyCompat.acceptModHaze` 是同一个开关：publisher 用它决定「要不要按 unsupported
     * 处理」，货架用它决定「要不要提示」。两处读同一个值，结论才不会分叉。
     */
    acceptModHaze?: boolean;
    /** 用户自定义的背景图（莫奈 / 漫游的图源）。`buildBackgroundConfig` 的解释见其自身 KDoc。 */
    customImage?: { name: string; url: string } | null;
}

export interface ConfigPublisherBridge {
    pushConfig: (config: ObsBrowserSourceConfig) => void;
}

/* v0.4.0: the config fields the shipped 0.7.22 page reads for typography and the 随机歌词样式 pool.
 *
 * They are NOT in the 0.7.22 checkout's `ObsBrowserSourceConfig` declaration (that type still lists
 * only `lyricsFontScale`), but the shipped bundle maps them onto its own store — verified in
 * poc/webview/dist/dist/assets/bootstrap-DJI6ZImv.js:
 *   ...e.lyricsFontStyle&&(t.lfs=e.lyricsFontStyle), e.lyricsFontFallbackFamilies?.length&&(t.lff=
 *   e.lyricsFontFallbackFamilies), e.lyricsCustomFontFamily&&(t.lcf=e.lyricsCustomFontFamily), ...
 *   Array.isArray(e.randomVisualizerModes)&&(t.randomVisualizerModes=Iu(e.randomVisualizerModes))
 * and the apply path treats `lyricsCustomFontFamily` as a `source:'system'` custom font. So the
 * fields ride the config as extra keys; the publisher spreads them in without widening the imported
 * type (upstream's own import/export map names them in
 * components/modal/settings/pages/storage/visualConfigTransfer.ts). */
export interface FoliaConfigExtras {
    lyricsFontStyle: string;
    lyricsFontWeight: number | null;
    lyricsCustomFontFamily: string | null;
    lyricsFontFallbackFamilies: string[];
    subtitleFontInheritsLyrics: boolean;
    subtitleFontStyle: string;
    subtitleFontWeight: number | null;
    subtitleFontFamily: string | null;
    subtitleFontFallbackFamilies: string[];
    randomVisualizerModePerSong: boolean;
    randomVisualizerModes: StyleMode[];
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

const toSeconds = (ms: number) => Math.max(0, ms) / 1000;

/** Splits a line into per-character words when the plugin sent no finer boundaries (Folia renders
 *  word-by-word styles from `words`, and a missing array would leave the line unanimated). */
const fallbackWords = (text: string, startMs: number, endMs: number): Word[] => {
    const chars = Array.from(text);
    if (chars.length === 0) return [];
    const step = Math.max(0, endMs - startMs) / chars.length;
    return chars.map((char, index) => ({
        text: char,
        startTime: toSeconds(startMs + step * index),
        endTime: toSeconds(startMs + step * (index + 1)),
    }));
};

const toWord = (word: PublisherWord, lineStartMs: number, lineEndMs: number): Word => ({
    text: word.text,
    startTime: toSeconds(word.startMs || lineStartMs),
    endTime: toSeconds(word.endMs || lineEndMs),
});

export const buildLine = (line: PublisherLyricLine): Line => {
    const startTime = toSeconds(line.startMs);
    const endTime = toSeconds(Math.max(line.endMs, line.startMs));
    const source = line.words && line.words.length > 0 ? line.words : null;
    const words = source
        ? source.map(word => toWord(word, line.startMs, line.endMs))
        : fallbackWords(line.main, line.startMs, line.endMs);
    return {
        words,
        startTime,
        endTime,
        fullText: line.main,
        ...(line.sub ? { translation: line.sub } : {}),
        ...(line.romanization ? { romanization: line.romanization } : {}),
        ...(line.id ? { id: line.id } : {}),
    };
};

export const buildLyricData = (track: PublisherTrack | null): LyricData | null => {
    if (!track || !track.lyrics || track.lyrics.length === 0) return null;
    return {
        /* 预备倒计时点（上游 `finalizeParsedLyricLines` → `attachInterludes` 的同一语义）：SPW 协议行
         * 只描述真实歌词行，长前奏 / 相邻行 >3s 的空隙里上游会插入 `......` 占位行（6 个逐字计时的 `.`），
         * 依赖它的样式（`classic` / `cadenza` / `cappella` / `diorama` 等）才能画出倒计时点。这里只往发布给播放器页的
         * `LyricData.lines` 里插，不写回 `track.lyrics`，所以重复发布不会叠加，真实行的
         * words / translation / romanization / id 保持 `buildLine` 的原样输出。 */
        lines: attachInterludes(track.lyrics.map(buildLine)),
        ...(track.title ? { title: track.title } : {}),
        ...(track.artist ? { artist: track.artist } : {}),
        isWordByWord: true,
    };
};

/** The background config Folia's renderer reads (mode + per-mode tuning bags).
 *
 * [customImage] 是用户自己选的背景图。上游在 OBS 场景里就是往这个字段塞图
 * （`ObsWebSourceApp.tsx` 的 `customImage: { id, name, url }`），莫奈与漫游的管线从
 * `config.background.customImage` 读它；不传时保持 undefined，于是退回封面——
 * 与没有这张图之前逐字节相同。 */
export const buildBackgroundConfig = (settings: SettingsSnapshot, customImage?: { name: string; url: string } | null) => {
    const tuning = (mode: keyof typeof BACKGROUND_TUNING_DEFAULTS) => ({
        tuning: { ...BACKGROUND_TUNING_DEFAULTS[mode], ...settings.backgroundTunings[mode] },
    });
    return {
        mode: settings.backgroundMode,
        // v0.1.7: the player page runs the real renderer, so transparency is a real window property
        // (host colour-key) plus `background.transparent` for Folia's own background renderer.
        transparent: settings.transparentPlayerBackground === true,
        common: { ...DEFAULT_COMMON_BACKGROUND, ...settings.commonBackground },
        latent: tuning('latent'),
        monet: tuning('monet'),
        nomand: tuning('nomand'),
        sora: tuning('sora'),
        url: { items: [], selectedId: null },
        /* 上游的 `customImage` 形状是 `{ id, name, url }`（`definition.ts` 的 `MonetBackgroundImage`）。
         * id 用固定值：这是一张全局图，不是一组可选图。 */
        ...(customImage ? { customImage: { id: 'spw-custom-background', name: customImage.name, url: customImage.url } } : {}),
    };
};

/** 一个样式 tuning 里 `render` 覆盖的形状（上游 `LyricRenderOverride`，`types.ts`）。 */
interface RenderOverride {
    scale: 'global' | LyricRenderScale;
    antialias: 'global' | LyricAntialias;
}

/**
 * #929 / issue #22 item 1: 把「跟随全局」物化成全局挡位里的**具体值**。
 *
 * 为什么必须在发布层做，而不是「把全局挡位也发给播放页」：
 *  - 播放页的全局挡位是它自己的 zustand store 字段，初始值只从 `localStorage['lyric_render_quality']`
 *    读（`stores/visualizerSettingsPersistence.ts` 的 `readStoredLyricRenderQuality`）。上游
 *    `ObsBrowserSourceConfig` 里**没有**这个字段，config 到不了那个 store，所以「config 里带一个全局挡位」
 *    是没有接收方的死字段。
 *  - 渲染器读的是 `useLyricRenderQuality(tuning.render)`（`renderQuality/useLyricRenderQuality.ts`），
 *    也就是「全局挡位叠上覆盖」。把覆盖里的 `'global'` 提前展开成全局值，渲染器拿到的结果与
 *    「播放页的全局挡位恰好等于这里的值」完全相同 —— 这就是让改动立刻生效的唯一通路。
 *
 * 纪律（与 `transparencyCompat` 相同）：**只改发布出去的这份副本**，绝不写回 `settings.styleTunings`。
 * 写回去的话，「跟随全局」这个状态就丢了，用户把全局改回 1× 时那些样式会停在旧值上，再也回不来。
 *
 * 町景另算：它的 `quality.{renderScale,antialias}` 是另一套取值，展开规则与上游
 * `machi/engine/quality.ts` 的 `settle()` 逐字一致（`'global'` → 全局 antialias 为 `'off'` 时取
 * `'off'`，否则取 `'smaa'`），所以这里不另立一套判断。
 */
const materializeRenderQuality = (
    bundle: Record<string, Record<string, unknown>>,
    global: LyricRenderQuality,
): void => {
    for (const [mode, tuning] of Object.entries(bundle)) {
        if (mode === 'machi') continue;
        const render = tuning.render as RenderOverride | undefined;
        // 没有 `render` 一项的样式（2D canvas 之外的、或旧存档）根本没有这两个控件，不动它。
        if (!render || typeof render !== 'object') continue;
        tuning.render = {
            scale: render.scale === 'global' ? global.scale : render.scale,
            antialias: render.antialias === 'global' ? global.antialias : render.antialias,
        } satisfies RenderOverride;
    }
    const machi = bundle.machi;
    const quality = machi?.quality as Record<string, unknown> | undefined;
    if (!machi || !quality || typeof quality !== 'object') return;
    machi.quality = {
        ...quality,
        renderScale: quality.renderScale === 'global' ? global.scale : quality.renderScale,
        antialias: quality.antialias === 'global' ? (global.antialias === 'off' ? 'off' : 'smaa') : quality.antialias,
    };
};

/** Every style's tuning, keyed by mode exactly as Folia's `VisualizerTuningBundle` expects.
 *
 *  v0.2.0: while the player window is transparent, styles that paint a large semi-transparent
 *  plate get a render-only override merged in (see `model/transparencyCompat.ts`). The override is
 *  applied here and not in the settings store, so it disappears as soon as transparency is off and
 *  the user's own tuning values are never touched.
 *
 *  v0.4.17 (issue #18 item 1): upstream's defaults are laid under every bag here as well, as the
 *  LAST line of defence before Folia's renderer. The store already merges them (`applySnapshot`),
 *  but this is the single function whose output becomes `props.<style>Tuning`, and Folia's
 *  `defineVisualizerTuning.apply` stores that bag verbatim — it never runs the style's own
 *  `resolve()`. One `undefined` key there is not an error: a renderer multiplying by it computes
 *  NaN, and a NaN `position` / `alpha` / `scale` silently erases the whole composition (凝彩 lost
 *  its glyphs that way). Belt and braces is cheap here; a NaN canvas is not diagnosable by users. */
export const buildTuningBundle = (
    settings: SettingsSnapshot,
    options?: { transparent?: boolean; isDaylight?: boolean; modHostBackground?: boolean; acceptModHaze?: boolean },
): VisualizerTuningBundle => {
    const bundle: Record<string, Record<string, unknown>> = {};
    for (const [mode, tuning] of Object.entries(settings.styleTunings)) {
        if (mode === 'still') continue;
        const defaults = STYLE_TUNING_DEFAULTS[mode as StyleMode];
        bundle[mode] = defaults ? { ...defaults, ...tuning } : tuning;
    }
    // 0.7.26 町景: the spread above fills every MISSING top-level key, but `quality` is nested, so a bag
    // whose `quality` predates 0.7.26 (no `revision`, renderScale 1 + SMAA) would reach the renderer
    // un-migrated — the shallow layer cannot see inside it. `normalizeMachiTuning` is upstream's own
    // migration (legacy 100%/SMAA → 跟随全局, every field clamped), so the last line of defence applies it
    // too. `still` has no bag; a tree with no machi entry keeps the default bag it just got.
    if (bundle.machi) bundle.machi = normalizeMachiTuning(bundle.machi) as unknown as Record<string, unknown>;
    if (options?.transparent === true) {
        const styleMode = settings.styleId as StyleMode;
        const override = transparentStyleTuning(styleMode, {
            isDaylight: options.isDaylight === true,
            modHostBackground: options.modHostBackground,
            acceptModHaze: options.acceptModHaze,
        });
        if (override) bundle[styleMode] = { ...bundle[styleMode], ...override };
    }
    /* #929 / issue #22 item 1: LAST, after both `normalizeMachiTuning` and the transparent override.
     *  - after the normaliser because it is what turns a legacy machi `quality` into 跟随全局, and only
     *    then does `'global'` appear in the bag this step has to expand;
     *  - after the transparent override because that override only adds render-irrelevant keys today,
     *    but running last means it can never clobber an expanded value either way.
     *  Only the published copy is touched — see the function's own comment. */
    materializeRenderQuality(bundle, settings.lyricRenderQuality ?? DEFAULT_LYRIC_RENDER_QUALITY);
    return bundle as VisualizerTuningBundle;
};

export const buildConfig = ({ settings, track, theme, subtitleTheme, isDaylight, seed, customImage, modHostBackground, acceptModHaze }: PublisherInputs): ObsBrowserSourceConfig => {
    const appearance = settings.appearance;
    const subtitle = settings.subtitle;
    const lyrics = buildLyricData(track);
    // v0.1.3: the injected page only receives translation data from the plugin, so a persisted
    // romanization / both selection degrades to translation instead of rendering nothing.
    const subtitleContentMode: SubtitleContentMode = subtitle.subtitleContentMode === 'romanization'
        || subtitle.subtitleContentMode === 'both'
        ? 'translation'
        : subtitle.subtitleContentMode as SubtitleContentMode;
    const coverUrl = track?.coverUrl ?? null;
    // issue #11: 凝彩 ends a song on an opaque full-bleed closing poster that the colour-key window
    // cannot cut through. Its only lever is the song metadata it is built from, so while the window
    // is transparent this style publishes no title/artist/album and the poster is never built
    // (`suppressesClosingPoster` in model/transparencyCompat.ts explains the derivation).
    const closingPosterHidden = settings.transparentPlayerBackground === true
        && suppressesClosingPoster(settings.styleId as StyleMode, { isDaylight });
    // v0.4.0 (Folia 0.7.22): the lyric font and the 随机歌词样式 pool travel in the config. The page
    // maps both onto its own stores (`lyricsFontStyle`/`lyricsCustomFontFamily` →
    // handleSetLyricsCustomFont({source:'system'}), `randomVisualizerModes` →
    // handleSetRandomVisualizerModes), so no protocol or renderer change is needed. Kept in its own
    // object so the extra keys do not trip the excess-property check on the typed config literal.
    const fontExtras: FoliaConfigExtras = {
        lyricsFontStyle: appearance.fontStyle === 'custom' ? 'sans' : appearance.fontStyle,
        lyricsFontWeight: appearance.fontWeight,
        lyricsCustomFontFamily: appearance.fontStyle === 'custom' ? appearance.customFontFamily : null,
        lyricsFontFallbackFamilies: appearance.fontStyle === 'custom'
            ? parseFontFamilyStack(appearance.customFontStack)
            : [],
        subtitleFontInheritsLyrics: subtitle.subtitleFontInheritsLyrics,
        subtitleFontStyle: subtitle.subtitleFontStyle === 'custom' ? 'sans' : subtitle.subtitleFontStyle,
        subtitleFontWeight: subtitle.subtitleFontWeight,
        subtitleFontFamily: subtitle.subtitleFontInheritsLyrics
            ? null
            : (subtitle.subtitleFontStyle === 'custom' ? appearance.customFontFamily : null),
        subtitleFontFallbackFamilies: subtitle.subtitleFontInheritsLyrics
            ? []
            : (subtitle.subtitleFontStyle === 'custom' ? parseFontFamilyStack(appearance.customFontStack) : []),
        randomVisualizerModePerSong: settings.randomVisualizerModePerSong,
        randomVisualizerModes: normalizeRandomModes(settings.randomVisualizerModes),
    };
    const config: ObsBrowserSourceConfig = {
        ...fontExtras,
        activePlaybackContext: 'main',
        stageSource: null,
        hasTrack: Boolean(track),
        song: track && !closingPosterHidden ? { id: track.id, name: track.title } : null,
        songArtist: closingPosterHidden ? null : (track?.artist ?? null),
        songAlbum: closingPosterHidden ? null : (track?.album ?? null),
        coverUrl,
        lyrics,
        theme: theme ?? DEFAULT_THEME,
        subtitleTheme: subtitleTheme ?? theme ?? DEFAULT_THEME,
        isDaylight,
        visualizerMode: settings.styleId as ObsBrowserSourceConfig['visualizerMode'],
        visualizerTunings: buildTuningBundle(settings, {
            transparent: settings.transparentPlayerBackground === true,
            isDaylight,
            modHostBackground,
            acceptModHaze,
        }),
        background: buildBackgroundConfig(settings, customImage) as ObsBrowserSourceConfig['background'],
        lyricsFontScale: clamp(appearance.fontScale, 0.85, 1.4),
        subtitleFontScale: clamp(subtitle.subtitleFontScale, 0.85, 1.4),
        visualizerOpacity: clamp(appearance.visualizerOpacity, 0.2, 1),
        subtitleOverlayOpacity: clamp(subtitle.subtitleOverlayOpacity, 0.2, 1),
        subtitleOverlayBackground: subtitle.subtitleOverlayBackground,
        subtitleUpcomingLyricsBlur: subtitle.subtitleUpcomingLyricsBlur,
        // No harmony data arrives from the plugin, so the harmony overlay is always off (v0.1.3).
        showHarmonySubtitle: false,
        harmonySubtitleBackground: false,
        staticMode: false,
        hideTranslationSubtitle: subtitle.hideTranslationSubtitle,
        showSubtitleTranslation: !subtitle.hideTranslationSubtitle && subtitleContentMode !== 'none',
        subtitleContentMode,
        /* 0.7.25 副字幕行数/内容: the player page's `VisualizerSubtitleOverlay` defaults this to
         * DEFAULT_SUBTITLE_OVERLAY_LAYOUT when the field is absent, but it must NOT be absent here —
         * the whole point of the control is that the chosen rows reach the page, and the overlay reads
         * this prop and not 副字幕内容 (`subtitleContentMode`) for what the bottom subtitle shows.
         * Always sent, and always a parsed layout (`applySnapshot` guarantees the store value is one).
         * It rides the normal payload, so `configSignature` covers it: changing the rows changes the
         * signature and pushes exactly one new config. */
        subtitleOverlayLayout: subtitle.subtitleOverlayLayout ?? DEFAULT_SUBTITLE_OVERLAY_LAYOUT,
        seed: seed ?? track?.id ?? CONFIG_SEED_FALLBACK,
        updatedAt: Date.now(),
    };
    return config;
};

/** Everything the config depends on except the timestamp: equal signatures mean nothing to push. */
export const configSignature = (config: ObsBrowserSourceConfig): string => {
    const { updatedAt: _updatedAt, ...rest } = config;
    return JSON.stringify(rest);
};

/** Debounces pushes into one per `CONFIG_MIN_INTERVAL_MS` and drops identical payloads. */
export class ConfigPublisher {
    private readonly bridge: ConfigPublisherBridge;
    private inputs: PublisherInputs;
    private lastSignature = '';
    private lastPushAt = 0;
    private timer: number | null = null;
    private disposed = false;

    constructor(bridge: ConfigPublisherBridge, inputs: PublisherInputs) {
        this.bridge = bridge;
        this.inputs = inputs;
    }

    update(patch: Partial<PublisherInputs>): void {
        this.inputs = { ...this.inputs, ...patch };
        this.schedule();
    }

    /** Push now if the payload changed (hosts call this after a drag ends). */
    flush(): void {
        if (this.disposed) return;
        const config = buildConfig(this.inputs);
        const signature = configSignature(config);
        if (signature === this.lastSignature) return;
        this.lastSignature = signature;
        this.lastPushAt = performance.now();
        this.bridge.pushConfig({ ...config, updatedAt: Date.now() });
    }

    /** Forces the next flush through even when the payload is unchanged (host asks for a repaint). */
    invalidate(): void {
        this.lastSignature = '';
        this.schedule();
    }

    dispose(): void {
        this.disposed = true;
        if (this.timer != null) window.clearTimeout(this.timer);
        this.timer = null;
    }

    private schedule(): void {
        if (this.disposed || this.timer != null) return;
        const wait = Math.max(0, CONFIG_MIN_INTERVAL_MS - (performance.now() - this.lastPushAt));
        this.timer = window.setTimeout(() => {
            this.timer = null;
            this.flush();
        }, wait);
    }
}
