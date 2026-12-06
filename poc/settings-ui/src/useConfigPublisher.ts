/* Feeds the config publisher from every input the page owns: the persisted settings, the host's
 * track/lyrics events, and the cover-derived theme (protocol §4). */
import { useEffect, useState } from 'react';
import {
    getBridge,
    bridgeOn,
    bridgeIsInjected,
    bridgeTrackCover,
    DEMO_TRACK,
    type BridgeTrackMessage,
} from '~/bridge';
import {
    effectiveVisualizerMode,
    snapshotFromState,
    useSettingsStore,
    type FontColorMode,
    type SettingsSnapshot,
    type StyleMode,
} from '~/model/settings';
import { onSystemSchemeChange, systemPrefersLight } from '~/model/theme';
import {
    ConfigPublisher,
    type PublisherLyricLine,
    type PublisherTrack,
    type PublisherWord,
} from '~/publisher/config';
import { sampleCover, themeFromSample, type CoverSample } from '~/publisher/deriveTheme';
import { applyThemeOverrides, readLocalThemeOverrides, resolveLocalThemeSource, themeFromLocalColor, themeFromLocalColors } from '~/model/localTheme';
import { readCustomBackground, resolveBackgroundScope } from '~/model/customBackground';
import { applyThemeFonts } from '~/publisher/themeFonts';
import type { Theme } from '@/types';
import type { ObsBrowserSourceConfig } from '@/types/obsBrowserSource';

const isLyricLine = (value: unknown): value is { startMs: number; endMs: number; main: string } =>
    Boolean(value) && typeof value === 'object' && typeof (value as { main?: unknown }).main === 'string';

/** One protocol karaoke cell (SPW `PlaybackExtensionPoint.LyricsLine.Cell`), absolute milliseconds. */
interface ProtocolCell {
    startMs: number;
    endMs: number;
    text: string;
}

const isProtocolCell = (value: unknown): value is ProtocolCell =>
    Boolean(value) && typeof value === 'object'
    && typeof (value as ProtocolCell).startMs === 'number'
    && typeof (value as ProtocolCell).endMs === 'number'
    && typeof (value as ProtocolCell).text === 'string';

/**
 * 逐字时轴 (issue #13). The plugin sends SPW's real per-cell karaoke timing as `cells`
 * (protocol §1 `lines:[{startMs,endMs,main,sub,cells:[{startMs,endMs,text}]}]`), but this
 * mapper used to drop them. Folia's word-by-word styles animate from `words`, so the publisher
 * then fell back to `fallbackWords()`, which spreads a line's duration evenly over its
 * characters — a fabricated timeline that visibly drifts from the audio on held notes and long
 * words. Cells are absolute ms and already one glyph/word each, so they map 1:1 onto
 * `PublisherWord`; empty-text cells are timing gaps and are skipped. When a line has no usable
 * cells the `words` member stays absent and the even-split fallback still applies.
 */
const toPublisherWords = (line: unknown): PublisherWord[] | undefined => {
    const cells = (line as { cells?: unknown }).cells;
    if (!Array.isArray(cells)) return undefined;
    const words: PublisherWord[] = [];
    for (const cell of cells) {
        if (!isProtocolCell(cell) || cell.text.length === 0) continue;
        words.push({ text: cell.text, startMs: cell.startMs, endMs: cell.endMs });
    }
    return words.length > 0 ? words : undefined;
};

/** The `lyrics` event payload as the host page hands it over: our line shape, or Folia's LyricData. */
const toPublisherLyrics = (payload: unknown): PublisherLyricLine[] | null => {
    if (!payload || typeof payload !== 'object') return null;
    const lines = (payload as { lines?: unknown }).lines;
    if (!Array.isArray(lines)) return null;
    const mapped: PublisherLyricLine[] = [];
    for (const line of lines) {
        if (isLyricLine(line)) {
            const words = toPublisherWords(line);
            mapped.push({
                startMs: line.startMs,
                endMs: line.endMs,
                main: line.main,
                ...(typeof (line as { sub?: unknown }).sub === 'string' ? { sub: (line as { sub: string }).sub } : {}),
                ...(typeof (line as { id?: unknown }).id === 'string' ? { id: (line as { id: string }).id } : {}),
                ...(words ? { words } : {}),
            });
            continue;
        }
        // Folia LyricData line: times in seconds, text in fullText.
        const folia = line as { startTime?: number; endTime?: number; fullText?: string; translation?: string; id?: string };
        if (typeof folia.fullText === 'string' && typeof folia.startTime === 'number' && typeof folia.endTime === 'number') {
            mapped.push({
                startMs: folia.startTime * 1000,
                endMs: folia.endTime * 1000,
                main: folia.fullText,
                ...(folia.translation ? { sub: folia.translation } : {}),
                ...(folia.id ? { id: folia.id } : {}),
            });
        }
    }
    return mapped.length > 0 ? mapped : null;
};

const toPublisherTrack = (track: BridgeTrackMessage | null | undefined, lyrics: PublisherLyricLine[] | null): PublisherTrack | null => {
    if (!track && !lyrics) return null;
    const source = track ?? DEMO_TRACK;
    return {
        id: source.id ?? 'unknown',
        title: source.title ?? 'Unknown Track',
        artist: source.artist ?? null,
        album: source.album ?? null,
        // Accept both `coverUrl` and the plugin-side `coverDataUrl` spelling (see bridge.ts).
        coverUrl: bridgeTrackCover(source),
        lyrics,
    };
};

export interface ConfigPublisherHandle {
    republish: () => void;
}

/**
 * issue #22 item 2: 把「文字颜色」的两个模式折成 `themeFromSample` 的入参。
 *
 * 三件事要一起看：
 *  1. 透明窗口用 `transparentFontColorMode`，不透明用 `fontColorMode` —— 需求原文要求分开选，因为
 *     透明时没有封面底色，原来的策略（跟随系统配色）与不透明时（跟随封面明暗）本来就不同。
 *  2. `'system'` 必须逐字保持引入这个设置之前的行为：透明时 `systemPrefersLight()`，不透明时 `undefined`
 *     （由封面亮度决定）。这是「均默认为跟随系统设置，即当前的设置策略不变」的唯一实现方式。
 *  3. `'light'` = **浅色文字** → 深色主题 → `isLightOverride = false`；`'dark'` = 深色文字 → 浅色主题 →
 *     `true`。名字指的是文字，不是主题，别按主题的直觉写反。
 *
 * 显式选择只驱动**文字**那一侧（`textIsLight`），不驱动背景：`isLightOverride` 保持 `'system'` 时该有的
 * 值。这样 `isDaylight` 不变，各样式按明暗分支的调色板也不动 —— issue 明确要求只影响文字。
 */
const resolveIsLightOverride = (state: {
    transparentPlayerBackground: boolean;
    fontColorMode: FontColorMode;
    transparentFontColorMode: FontColorMode;
}): { isLightOverride: boolean | undefined; textIsLight: boolean | undefined } => {
    const transparent = state.transparentPlayerBackground === true;
    const mode = transparent ? state.transparentFontColorMode : state.fontColorMode;
    // 'system'：文字与背景同侧，交给封面（不透明）或系统配色（透明）决定。
    const backgroundSide = transparent ? systemPrefersLight() : undefined;
    if (mode === 'light') return { isLightOverride: backgroundSide, textIsLight: false };
    if (mode === 'dark') return { isLightOverride: backgroundSide, textIsLight: true };
    return { isLightOverride: backgroundSide, textIsLight: undefined };
};

/** The theme the live publisher last used (font settings already applied). The live preview inside
 *  the settings window renders with the same theme, so it must not guess: it asks for this. */
let lastPublishedTheme: Theme | null = null;
let lastPublishedSubtitleTheme: Theme | null = null;

export const getLastPublishedTheme = (): Theme | null => lastPublishedTheme;
export const getLastPublishedSubtitleTheme = (): Theme | null => lastPublishedSubtitleTheme;

/* v0.4.1 真实预览: the stage used to rebuild a config of its own from hand-copied placeholder songs,
 * which made the preview a simulation. The window now renders the config the player page actually
 * received: Shim.js keeps the last `config` event (the page-side publisher's pushConfig and a
 * host-sent config both land there) and re-emits it as a local bridge event, so the stage follows the
 * player instead of guessing — same track, lyrics, theme, background and transparent flag. */
let playerConfig: ObsBrowserSourceConfig | null = null;
const configSubscribers = new Set<(config: ObsBrowserSourceConfig) => void>();
let configSourceBound = false;

/** Diagnostic ring for the real-preview acceptance probe (v0.4.1). */
interface PublishHistoryEntry {
    at: number;
    song: string | null;
    lyricLines: number;
    transparent: boolean;
    updatedAt: number;
}
const publishHistory: PublishHistoryEntry[] = [];

export const getPlayerConfig = (): ObsBrowserSourceConfig | null => playerConfig;

/** Subscribe to every config the player page receives (the stage renders the preview with it). */
export const subscribePlayerConfig = (listener: (config: ObsBrowserSourceConfig) => void): (() => void) => {
    configSubscribers.add(listener);
    return () => {
        configSubscribers.delete(listener);
    };
};

const rememberPlayerConfig = (config: ObsBrowserSourceConfig | null | undefined): void => {
    if (!config || config === playerConfig) return;
    playerConfig = config;
    // Diagnostic ring the real-preview acceptance probe reads (v0.4.1).
    publishHistory.push({
        at: Math.round(performance.now()),
        song: config.song?.name ?? null,
        lyricLines: config.lyrics?.lines?.length ?? 0,
        transparent: !!config.background?.transparent,
        updatedAt: config.updatedAt,
    });
    if (publishHistory.length > 40) publishHistory.shift();
    (window as unknown as Record<string, unknown>).__spwFoliaPublishHistory = publishHistory;
    for (const listener of [...configSubscribers]) {
        try {
            listener(config);
        } catch (error) {
            console.error('[settings-ui] player-config listener failed', error);
        }
    }
};

/** Diagnostic: the last configs handed to the player (v0.4.1 real-preview probe). */
export const getPublishHistory = () => publishHistory;

/** Bind the player-config source once: the shim's cached config + every later `config` event. */
const ensurePlayerConfigSource = (): void => {
    if (configSourceBound) return;
    configSourceBound = true;
    try {
        const bridge = getBridge();
        rememberPlayerConfig(bridge.lastConfig?.() ?? null);
        bridgeOn<ObsBrowserSourceConfig | null>('config', next => rememberPlayerConfig(next));
    } catch (error) {
        console.warn('[settings-ui] player-config source unavailable', error);
    }
};

/** The config the player currently shows; `null` until the player received one. */
export const usePlayerConfig = (): ObsBrowserSourceConfig | null => {
    const [config, setConfig] = useState<ObsBrowserSourceConfig | null>(() => playerConfig);
    useEffect(() => {
        ensurePlayerConfigSource();
        setConfig(playerConfig);
        return subscribePlayerConfig(setConfig);
    }, []);
    return config;
};

export const useConfigPublisher = (): void => {
    useEffect(() => {
        const bridge = getBridge();
        // v0.4.1 真实预览: remember whatever config the player page already holds and follow every
        // later `config` event, so the stage can mirror the player even before this effect publishes.
        ensurePlayerConfigSource();
        // The last cover sample (v0.3.0): the base theme is rebuilt synchronously from it, with the
        // 字体 settings applied on top (v0.1.3) and the effective lightness chosen per mode.
        let coverSample: CoverSample | null = null;
        /* 用户自定义的背景图。同步读（首帧就要对），由 `refreshCustomBackground` 从 IndexedDB 预热。
         * 与取色图不同：那张图只是色源，选完就丢；这张要铺在背景上，必须一路送到渲染器。 */
        let customBackgroundImage: { name: string; url: string } | null = null;
        /** 换歌 / 换样式时重新挑一次背景图。定义在下面，因为要用到闭包里的 track 状态。 */
        let customBackgroundLoader: (() => void) | null = null;
        /** 当前歌曲的稳定 id —— 「当前歌曲」那一档就是按它取图的。 */
        const currentSongId = (): string | null => {
            const message = bridge.inputs?.track as { id?: unknown } | null | undefined;
            return typeof message?.id === 'string' && message.id.length > 0 ? message.id : null;
        };
        let lyrics: PublisherLyricLine[] = toPublisherLyrics(bridge.inputs?.lyrics);
        let track = toPublisherTrack(bridge.inputs?.track, lyrics);
        // The raw track message, kept so a lyrics event can re-apply it without inventing a track.
        let trackMessage = bridge.inputs?.track ?? null;
        // Guards out-of-order async theme derivations (cover A resolving after cover B).
        let themeToken = 0;
        let disposed = false;

        /** settings + theme + subtitleTheme, with the persisted 字体/字幕字体 selections applied. */
        const themedInputs = () => {
            const state = useSettingsStore.getState();
            // v0.3.0: while the player window is transparent the text colours follow the system
            // colour scheme (dark system → light text), not the cover's darkness. The cover still
            // supplies the hue; the non-transparent window keeps the cover-driven palette.
            // issue #22 item 2: the two colour modes override that default per window kind.
            const { isLightOverride, textIsLight } = resolveIsLightOverride(state);
            /* 本地色源优先于封面取色。
             *
             * 完整链路（顺序即优先级）：**单样式手选色 → 全局手选色 → 单样式图片 → 全局图片 → 封面**。
             * 手选色排最前：它是用户直接点出来的一个值，比从图片里推出来的更明确。
             * 手选色与图片**互斥**（同一作用域只会有一个，见 `localTheme.ts`），所以这里不需要
             * 在同档内再比一次。
             *
             * 颜色值存在 localStorage 里（首帧可读），所以这里同步读、不需要 await —— 异步读会让
             * 首帧先出封面颜色再跳成本地颜色，看起来像闪一下。
             *
             * `themeFromLocalColor` / `themeFromLocalColors` 内部都复用 `themeFromSample`，所以明暗/
             * 对比度派生规则与封面取色完全一致；`resolveIsLightOverride` 的结果照样传进去
             * （用户选的明暗档优先于色源）。 */
            const localSource = resolveLocalThemeSource(state.visualizerMode);
            const fromLocal = localSource === null
                ? null
                : localSource.kind === 'color'
                    ? themeFromLocalColor(localSource.color, track?.title ?? 'Local Colour', isLightOverride)
                    : themeFromLocalColors(localSource.colors, track?.title ?? 'Local Image', isLightOverride);
            const derived = fromLocal ?? themeFromSample(coverSample, track?.title, isLightOverride, { textIsLight });
            /* 派生颜色的显式覆盖。**与色源无关**：不管配色是封面、图片还是手选色派生出来的，
             * 用户点过的那几个颜色都盖在上面。这也是「保留对派生颜色的修改设置」的落点 ——
             * 手选色只决定背景与默认派生，主色/次色/强调色仍可逐个改。
             * 按作用域回落，与色源同一套顺序（单样式 > 全局）。 */
            const overrides = readLocalThemeOverrides(state.visualizerMode) ?? readLocalThemeOverrides(null);
            const themed = applyThemeOverrides(derived.theme, overrides);
            const theme = applyThemeFonts(themed, state.appearance);
            const subtitleTheme = state.subtitle.subtitleFontInheritsLyrics
                ? theme
                : applyThemeFonts(themed, {
                    fontStyle: state.subtitle.subtitleFontStyle,
                    fontWeight: state.subtitle.subtitleFontWeight,
                    // v0.4.0: one custom face is imported at a time, so a custom subtitle font uses
                    // the same family/fallback list as the lyric font (upstream keeps a second
                    // `subtitleFontFamily`; the injected page has no second picker).
                    customFontFamily: state.appearance.customFontFamily,
                    customFontStack: state.appearance.customFontStack,
                });
            lastPublishedTheme = theme;
            lastPublishedSubtitleTheme = subtitleTheme;
            /* issue #23 (second round): the SELECTED MOD STYLE has to reach `config.visualizerMode`.
             *
             * The store keeps two fields on purpose (`model/settings.ts:305-321`): `visualizerMode` is
             * always a legal builtin id — it is the fallback the player drops back to when a mod is
             * uninstalled or disabled — and `modVisualizerMode` is the open-string `mod:<id>:<viz>`
             * choice. `effectiveVisualizerMode` composes them, and until now only `Stage.tsx` used it
             * (to highlight the right shelf tile). The publisher consumed the raw snapshot, so
             * clicking a mod tile moved the highlight and re-pushed the SAME builtin mode: the player
             * stayed on `classic` and the mod appeared to do nothing — the user's 「启用后没有效果」.
             *
             * Projected HERE, not in `snapshotFromState`: that snapshot is also what the page persists
             * through the plugin (`bridge.ts` → `setSettings`), and persisting a `mod:` styleId would
             * destroy the fallback invariant above and resurrect a mode whose mod is gone. This is a
             * read of the current intent at publish time, not a second writer.
             *
             * The cast is the field's own shape: `SettingsSnapshot.styleId` is the builtin union, while
             * upstream's published `VisualizerMode` is `BuiltinVisualizerMode | (string & {})`
             * (`work/folia/folia-major-main/src/types.ts`), so a `mod:` value is legal on the wire and
             * nothing downstream needs a type change. Builtin tunings lookups keyed on `styleId` simply
             * miss for a mod style, which is the correct conservative behaviour (`docs/mods.md`). */
            const snapshot: SettingsSnapshot = {
                ...snapshotFromState(state),
                styleId: effectiveVisualizerMode(state) as StyleMode,
            };
            return {
                settings: snapshot,
                theme,
                subtitleTheme,
                isDaylight: derived.isDaylight,
                /* 用户自定义的背景图（莫奈 / 漫游的图源）。同步读：`customBackground` 把图缓存在
                 * 这个模块变量里（见 `refreshCustomBackground`），异步读会让首帧先出封面再跳过去。 */
                customImage: customBackgroundImage,
            };
        };

        const publisher = new ConfigPublisher({ pushConfig: config => {
            // The shim re-emits `config` locally, so this only feeds the preview when the page has no
            // shim (browser dev): identity-checked, so the shim path never double-notifies.
            rememberPlayerConfig(config);
            bridge.pushConfig(config);
        } }, {
            ...themedInputs(),
            track,
            lyricOffsetMs: bridge.inputs?.state?.lyricOffsetMs ?? 0,
            playerState: bridge.inputs?.state?.playerState ?? 'IDLE',
        });

        /** Publishes the effective inputs and mirrors the effective lightness into the store, where
         *  the transparent-window guards (and their auto-close fallback) consume it. */
        const sync = () => {
            let inputs = themedInputs();
            const store = useSettingsStore.getState();
            if (store.isDaylightTheme !== inputs.isDaylight) {
                store.setIsDaylightTheme(inputs.isDaylight);
                // The mirror can flip transparency back off (lumiere on a light scheme); recompute.
                inputs = themedInputs();
            }
            publisher.update(inputs);
        };

        const refreshTheme = async () => {
            const cover = track?.coverUrl ?? null;
            const token = ++themeToken;
            // A switched song reports its track before the new cover is loaded (v0.1.8): keep the
            // previous palette instead of flashing the dark fallback, then derive once the cover
            // data URL actually arrives.
            if (!cover) return;
            const sample = await sampleCover(cover);
            if (disposed || token !== themeToken) return;
            coverSample = sample;
            // v0.2.0: the transparent-window compatibility of `lumiere` depends on the theme being
            // light or dark (v0.3.0: cover-derived when opaque, system-derived while transparent),
            // so the store mirrors the effective flag for the panel/switch logic.
            sync();
        };

        const applyTrack = (nextTrack: BridgeTrackMessage | null | undefined, nextLyrics: PublisherLyricLine[] | null) => {
            const previousCover = track?.coverUrl ?? null;
            track = toPublisherTrack(nextTrack, nextLyrics);
            publisher.update({ track });
            if ((track?.coverUrl ?? null) !== previousCover) void refreshTheme();
        };

        const unsubscribeStore = useSettingsStore.subscribe(() => {
            sync();
            /* 换样式 / 改开关都要重挑背景图：「当前样式」那一档绑的是样式 id，
             * 而 `bumpLocalThemeRevision` 正是「图或开关变了」的信号。 */
            customBackgroundLoader?.();
        });

        const offTrack = bridgeOn<BridgeTrackMessage>('track', payload => {
            trackMessage = payload ?? null;
            applyTrack(trackMessage, lyrics);
            // 换歌要重选背景图：「当前歌曲」那一档绑的是歌曲 id，换一首就是另一张（或没有）。
            customBackgroundLoader?.();
        });
        const offLyrics = bridgeOn<unknown>('lyrics', payload => {
            lyrics = toPublisherLyrics(payload);
            if (trackMessage) applyTrack(trackMessage, lyrics);
        });
        const offSettings = bridgeOn('settings', () => publisher.invalidate());
        const offConfig = bridgeOn('hello', () => publisher.invalidate());
        // v0.3.0: a system dark/light flip while the window is transparent re-tints the text.
        const offScheme = onSystemSchemeChange(() => sync());

        void refreshTheme();
        /* 预热自定义背景图：按当前生效的那一档（歌曲 > 样式 > 全局）异步读 IndexedDB，读完再推一次。
         * 不 await 在首推之前：一张几 MB 的图会让首帧黑屏，而封面派生出的背景本来就该先出来。
         *
         * 换歌 / 换样式都要重选一次 —— 每一档绑的是不同的键，图也就不同。 */
        const loadCustomBackground = () => {
            const style = useSettingsStore.getState().visualizerMode;
            const song = currentSongId();
            /* `resolveBackgroundScope` 按 歌曲 > 样式 > 全局 找**第一个真有图**的档，并把图一并带回，
             * 所以这里不需要二次读库。 */
            void resolveBackgroundScope(style, song).then(picked => {
                if (disposed) return;
                const next = picked === null ? null : { name: picked.image.name, url: picked.image.url };
                const changed = next?.url !== customBackgroundImage?.url;
                customBackgroundImage = next;
                if (changed) sync();
            });
        };
        customBackgroundLoader = loadCustomBackground;
        loadCustomBackground();
        publisher.update({ ...themedInputs(), track, lyricOffsetMs: bridge.inputs?.state?.lyricOffsetMs ?? 0 });

        // A settings UI only pushes when something moved; this first flush publishes the initial state.
        publisher.flush();

        return () => {
            disposed = true;
            unsubscribeStore();
            offTrack();
            offLyrics();
            offSettings();
            offConfig();
            offScheme();
            publisher.dispose();
        };
    }, []);
};

export const publisherDebug = (): { injected: boolean } => ({ injected: bridgeIsInjected() });
