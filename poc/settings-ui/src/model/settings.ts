/* The POC's configuration store. Field names and defaults mirror Folia's own settings store (its
 * `src/types.ts` defaults) so the reused settings panels can be handed the exact shape they expect;
 * only the persistence layer differs (memory + host bridge here). */
import { create } from 'zustand';
import {
    DEFAULT_CADENZA_TUNING,
    DEFAULT_CAPPELLA_TUNING,
    DEFAULT_CLADDAGH_TUNING,
    DEFAULT_CLASSIC_TUNING,
    DEFAULT_DIORAMA_TUNING,
    DEFAULT_FUME_TUNING,
    DEFAULT_LATENT_BACKGROUND_TUNING,
    DEFAULT_LUMIERE_TUNING,
    DEFAULT_MONET_BACKGROUND_TUNING,
    DEFAULT_MONET_TUNING,
    DEFAULT_NOMAND_BACKGROUND_TUNING,
    DEFAULT_PARTITA_TUNING,
    DEFAULT_PENDOLO_TUNING,
    DEFAULT_SMART_BEAT_SETTINGS,
    DEFAULT_SONNET_TUNING,
    DEFAULT_SORA_BACKGROUND_TUNING,
    DEFAULT_TEMPERA_TUNING,
    DEFAULT_TILT_TUNING,
    type LyricRenderQuality,
    type SmartBeatSettings,
    type SubtitleOverlayLayout,
} from '@/types';
/* 0.7.25: the bottom subtitle's row layout. The default and the validator both live upstream
 * (`parseSubtitleOverlayLayout` is what a stored or imported value must go through), so the literal
 * 'translation' is never retyped here. */
import {
    DEFAULT_SUBTITLE_OVERLAY_LAYOUT,
    getSubtitleOverlayRows,
    parseSubtitleOverlayLayout,
    subtitleOverlayLayoutFromContentMode,
} from '@/utils/lyrics/subtitleOverlayLayout';
/* #929: the global lyric-canvas render tier lives in Folia's own settings store, whose own control
 * sits on 动画与性能 — a page this window does not inject (issue #22 item 1). The value is therefore
 * owned here, handed to the reused panels through the store stub, published materialised into each
 * style's tuning (`publisher/config.ts`) and mirrored into Folia's localStorage key. */
import { DEFAULT_LYRIC_RENDER_QUALITY, normalizeLyricRenderQuality } from '@/utils/lyricRenderQuality';
/* 0.8.6: 智能动感模式从布尔开关改成三态 `mode`（off / cached / on），上游把补丁归并和旧形状
 * 迁移收在 `smartBeatSettings.ts`；这里直接复用，避免再写一份会与上游分叉的归并规则。 */
import { resolveSmartBeatSettings, type SmartBeatPatch } from '@/services/beatFx/smartBeatSettings';
import { getStyleTransparencyCompat } from './transparencyCompat';
import { mergeTuningMap } from './mergeTuning';
import { systemPrefersLight } from './theme';
/* issue #23: 模组样式是**并列**类型，不进 `StyleMode`（见 modStyles.ts 文件头四处断言）。
 *
 * 0.6.2 起 `visualizerMode` 可以**直接**是 `mod:<modId>:<vizId>`：以前分成
 * `visualizerMode`（内置）+ `modVisualizerMode`（模组）两份，由 `effectiveVisualizerMode`
 * 合成；那套双字段 + localStorage 记忆 + 异步恢复的组合是「记忆还是乱」的根因（见文件末尾
 * `AnyStyleMode` 的说明）。现在只有一份。 */
import { isModStyleMode, modIsUsable, parseModStyleMode, type ModStyleMode } from './modStyles';
import { readStyleCache, styleCacheWasMigrated } from './styleCache';
/* 0.7.22 花火's tuning defaults live with the style's own module, not in `src/types.ts` (unlike the
 * 14 older styles), so they are imported from there.
 * 0.7.25 町景 / 雾笺 follow the same convention: both keep their defaults next to the style. */
import { DEFAULT_HANABI_TUNING } from '@/components/visualizer/hanabi/types';
import { DEFAULT_MACHI_TUNING } from '@/components/visualizer/machi/types';
/* 0.7.26 町景: `quality` gained `revision` + the 跟随全局 preset values, and the migration lives in the
 * style's own `normalizeMachiQuality` — imported rather than reimplemented (see normalizeStyleTunings). */
import { normalizeMachiTuning } from '@/components/visualizer/machi/machiTuning';
import { DEFAULT_NEBBIA_TUNING } from '@/components/visualizer/nebbia/types';
import { DEFAULT_METAPHOR_TUNING } from '@/components/visualizer/metaphor/types';
/* 0.8.6 新增调谐与米偌：两者的默认值与上游 `tuning.ts` 的 `defaults` 同名导出，没有走
 * `src/types.ts` 的 `DEFAULT_*_TUNING` 约定。 */
import { defaults as tuneDefaults } from '@/components/visualizer/tune/tuning';
import { defaults as miroDefaults } from '@/components/visualizer/miro/tuning';

export type StyleMode =
    /** 0.8.6 调谐: order 5, ahead of every other style on Folia's shelf. */
    | 'tune'
    | 'sonnet'
    | 'tempera'
    | 'lumiere'
    /** 0.7.22 花火: order 26, between 绘光 (25) and 古典 (30) on Folia's own shelf. */
    | 'hanabi'
    /** 0.7.25 町景: order 27, three.js miniature town dioramas; signs carry the lyrics. */
    | 'machi'
    /** 0.7.25 雾笺: order 29, writing the lyrics on a fogged-up bus window. */
    | 'nebbia'
    /** 0.7.29 隐喻: order 29.5, ink metaballs + halftone screen, hard-cut camera shots per sung word. */
    | 'metaphor'
    /** 0.8.6 米偌: order 29.25, handwritten lyrics over flowing paper lines. */
    | 'miro'
    | 'classic'
    | 'cadenza'
    | 'partita'
    | 'fume'
    | 'tilt'
    | 'claddagh'
    | 'monet'
    | 'pendolo'
    | 'cappella'
    | 'diorama'
    | 'still';

/**
 * 「正在画的歌词样式」：内置样式，或 `mod:<modId>:<vizId>`。
 *
 * `StyleMode` 仍然是上游闭集（`check-style-sync.mjs` 会断言它的成员），所以模组值用
 * `ModStyleMode` 这个并列类型表达；store 的 `visualizerMode` 两者都收。
 *
 * 为什么是**一个**字段而不是以前的 `visualizerMode` + `modVisualizerMode`：
 *  · 两份值必然需要一个「谁优先」的合成规则，而规则本身又要在货架、发布器、随机池、
 *    设置面板、缺失提示五处保持一致 —— 任何一处漏掉就是「货架高亮房间、画面却是 still」；
 *  · 记忆（上次选择）因此也得存两份、在异步的模组清单到达后再「恢复」，于是又出现
 *    首帧闪回、预置值被校验清掉、随机开关被预置副作用关掉这一串问题。
 * 现在「选的」和「画的」是同一个值，设置树里的 `styleId` 也是它 —— 只有一份真相。
 */
export type AnyStyleMode = StyleMode | ModStyleMode;

/** 模组样式失效（卸载/禁用/注册失败）时的回落目标。必须是内置样式里永远可用的一个。 */
export const FALLBACK_VISUALIZER_MODE: StyleMode = 'sonnet';

export type BackgroundMode = 'common' | 'monet' | 'nomand' | 'latent' | 'url' | 'sora';

export type SettingsSection = 'visualizer' | 'background' | 'common' | 'subtitle';

export type FontChoice = 'sans' | 'serif' | 'mono' | 'custom';

/**
 * issue #22 item 2 — 歌词/字幕的文字颜色。
 *
 * 只影响**文字**（`Theme.primaryColor` / `accentColor` / `secondaryColor`），不影响背景与强调色之外的
 * 任何东西：`Theme.backgroundColor` 由封面色决定，改了会把画面本身的底色也翻过去。
 *
 * 三个取值的语义（不要按名字猜，按这一句读）：
 *  - `'light'` = **浅色文字**，适合深色画面（映射到 `themeFromSample` 的 `isLightOverride = false`，
 *    即深色主题）；
 *  - `'dark'`  = **深色文字**，适合浅色画面（`isLightOverride = true`，浅色主题）；
 *  - `'system'`= 维持引入这个设置之前的行为：不透明时由封面亮度决定，透明窗口时跟随系统配色方案。
 *
 * 默认 `'system'`，所以升级用户看到的样子不变。
 */
export type FontColorMode = 'light' | 'dark' | 'system';

export const FONT_COLOR_MODES = ['light', 'dark', 'system'] as const satisfies readonly FontColorMode[];

/** 存着/导入的取值读成合法值；认不得的一律回 `'system'`（保持现状，不改观感）。 */
export const normalizeFontColorMode = (value: unknown): FontColorMode =>
    (FONT_COLOR_MODES as readonly unknown[]).includes(value) ? value as FontColorMode : 'system';

/** Each style's tuning defaults, imported from Folia so its own panel shows Folia's values. */
export const STYLE_TUNING_DEFAULTS: Record<StyleMode, Record<string, unknown>> = {
    tune: { ...tuneDefaults },
    sonnet: { ...DEFAULT_SONNET_TUNING },
    tempera: { ...DEFAULT_TEMPERA_TUNING },
    lumiere: { ...DEFAULT_LUMIERE_TUNING },
    hanabi: { ...DEFAULT_HANABI_TUNING },
    machi: { ...DEFAULT_MACHI_TUNING },
    nebbia: { ...DEFAULT_NEBBIA_TUNING },
    metaphor: { ...DEFAULT_METAPHOR_TUNING },
    miro: { ...miroDefaults },
    classic: { ...DEFAULT_CLASSIC_TUNING },
    cadenza: { ...DEFAULT_CADENZA_TUNING },
    partita: { ...DEFAULT_PARTITA_TUNING },
    fume: { ...DEFAULT_FUME_TUNING },
    tilt: { ...DEFAULT_TILT_TUNING },
    claddagh: { ...DEFAULT_CLADDAGH_TUNING },
    monet: { ...DEFAULT_MONET_TUNING },
    pendolo: { ...DEFAULT_PENDOLO_TUNING },
    cappella: { ...DEFAULT_CAPPELLA_TUNING },
    diorama: { ...DEFAULT_DIORAMA_TUNING },
    still: {},
};

/** Folia's settings keys for each style's tuning: `settings.<key>` is what a style's panel sees. */
export const STYLE_TUNING_KEYS: Record<StyleMode, string> = {
    tune: 'tuneTuning',
    sonnet: 'sonnetTuning',
    tempera: 'temperaTuning',
    lumiere: 'lumiereTuning',
    hanabi: 'hanabiTuning',
    machi: 'machiTuning',
    nebbia: 'nebbiaTuning',
    metaphor: 'metaphorTuning',
    miro: 'miroTuning',
    classic: 'classicTuning',
    cadenza: 'cadenzaTuning',
    partita: 'partitaTuning',
    fume: 'fumeTuning',
    tilt: 'tiltTuning',
    claddagh: 'claddaghTuning',
    monet: 'monetTuning',
    pendolo: 'pendoloTuning',
    cappella: 'cappellaTuning',
    diorama: 'dioramaTuning',
    still: 'stillTuning',
};

export const BACKGROUND_TUNING_DEFAULTS: Record<'monet' | 'nomand' | 'latent' | 'sora', Record<string, unknown>> = {
    monet: { ...DEFAULT_MONET_BACKGROUND_TUNING },
    nomand: { ...DEFAULT_NOMAND_BACKGROUND_TUNING },
    latent: { ...DEFAULT_LATENT_BACKGROUND_TUNING },
    sora: { ...DEFAULT_SORA_BACKGROUND_TUNING },
};

/** The shelf order of `model/styles.tsx` (each entry's `order` ascending). Duplicated here because
 *  `styles.tsx` imports `StyleMode` from this module — a value import back would be a cycle.
 *  `styles.tsx` asserts the two lists agree at module load.
 *
 *  货架顺序 = 上游 `order` 升序（每个样式目录下的 `entry.tsx`）。0.7.29 新增 `metaphor`
 *  （隐喻，上游 `order: 29.5`），因此紧跟在 `nebbia`(29) 之后、`classic`(30) 之前。**这份清单与上游
 *  `BUILTIN_VISUALIZER_MODES` 必须一一对应且同序** —— 不同步的后果是打开设置页白屏
 *  （`styles.tsx` 模块加载期就 throw），见 `model/modStyles.ts` 文件头。 */
export const STYLE_MODE_SHELF_ORDER: StyleMode[] = [
    'tune', 'sonnet', 'tempera', 'lumiere', 'hanabi', 'machi', 'nebbia', 'miro', 'metaphor', 'classic', 'cadenza',
    'partita', 'fume', 'tilt', 'claddagh', 'monet', 'pendolo', 'cappella', 'diorama', 'still',
];

/** 0.7.22 随机歌词样式's default pool: every style ticked, in Folia's shelf order. */
export const DEFAULT_RANDOM_VISUALIZER_MODES: StyleMode[] = [...STYLE_MODE_SHELF_ORDER];

/**
 * 「全不选」写进随机池的哨兵值：表示**显式一项都没勾**，而不是上游的「空 = 全部内置」。
 *
 * 上游 `normalizeRandomVisualizerModes` 把空数组当成「全量内置」（`pool.length > 0 ? ... : 全量`），
 * 所以只写 `[]` 会被归一化展开成全选，界面又全亮起来。用一个不匹配任何内置 id、也不匹配
 * `mod:<modId>:<vizId>` 形状的字符串做哨兵，`normalizeRandomModes` 原样保留它、`pickRandomMode`
 * 不把它当可抽样式，`PictureChecks` 因为不认识这个 value 自然一格都不亮。这样「全不选」是一个
 * **看得见、可保持**的状态，随机池界面也不会因为关掉随机开关而跳走。
 */
export const ALL_UNCHECKED_MARKER = '__spw_random_pool_none__' as StyleMode;

/**
 * 模组样式的 id 形状（`mod:<modId>:<vizId>`）。
 *
 * 这里**刻意只做形状判断**，不查「这个模组还装着吗」：`normalizeRandomModes` 是纯函数，而
 * 设置树（含模组清单）是异步注入的 —— 在清单到达之前把池子里的模组项全部清掉，会让用户的随机
 * 池在每次打开设置页时先被清空一次再被「补回」（而且补不回，因为写入是持久的）。「装了没有」
 * 由 `modIsUsable` 在渲染货架时判断，那里有清单。
 */
const MOD_STYLE_ID_SHAPE = /^mod:[^:]+:.+$/;

/**
 * 把一份可能含模组样式的随机池归一化：内置样式按货架顺序排前，模组样式按原顺序跟后。
 *
 * 上一版只保留 [STYLE_MODE_SHELF_ORDER] 里的内置项，于是 **模组样式会被静默丢弃** ——
 * 用户在池子里勾了模组样式，重开设置页就没了，而且随机永远不会抽到它。
 * 现在内置在前（保持用户熟悉的顺序）、模组在后（保持用户勾选的相对顺序），两类都不丢。
 *
 * 「全不选」的显式哨兵 [ALL_UNCHECKED_MARKER] 原样保留（展开成全选会让界面又全亮）；除此之外，
 * 空选择仍然等于「全内置」：与上游 `normalizeRandomVisualizerModes` 的语义一致
 * （`pool.length > 0 ? ... : 全量`），否则清空池子会变成「什么都不抽」。
 */
export const normalizeRandomModes = (value: unknown): StyleMode[] => {
    const selected = new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
    /* 显式全不选要能存活到渲染和抽取：先认出哨兵，归一化后原样写回，不当成空数组展开。 */
    if (selected.has(ALL_UNCHECKED_MARKER as string)) return [ALL_UNCHECKED_MARKER];
    const builtin = STYLE_MODE_SHELF_ORDER.filter(mode => selected.has(mode));
    // 模组的相对顺序取用户传进来的顺序，不按字母排：那是他自己勾出来的顺序。
    const mods: StyleMode[] = [];
    for (const item of selected) {
        if (!MOD_STYLE_ID_SHAPE.test(item)) continue;
        if (mods.includes(item as StyleMode)) continue;
        mods.push(item as StyleMode);
    }
    const modes = [...builtin, ...mods];
    return modes.length > 0 ? modes : [...STYLE_MODE_SHELF_ORDER];
};

/** Picks inside the pool, excluding the current style whenever another choice exists. */
export const pickRandomMode = (
    modes: readonly StyleMode[],
    current: StyleMode,
    random: () => number = Math.random,
): StyleMode => {
    /* 全不选 = 没有可抽的样式，画面停在最后一次抽到的那一个上（不换样式、也不跳界面）。 */
    if (modes.includes(ALL_UNCHECKED_MARKER)) return current;
    const pool = normalizeRandomModes(modes);
    const alternatives = pool.filter(mode => mode !== current);
    const candidates = alternatives.length > 0 ? alternatives : pool;
    return candidates[Math.floor(random() * candidates.length)];
};

export interface CommonBackgroundSettings {
    opacity: number;
    useCoverColorBg: boolean;
    disableVignette: boolean;
    disableGeometricBackground: boolean;
}

export interface AppearanceSettings {
    fontStyle: FontChoice;
    fontScale: number;
    fontWeight: number | null;
    visualizerOpacity: number;
    customFontFamily: string | null;
    /** v0.4.0: fallback families for a custom font (Folia's `fontFamilyStack`), comma-separated list. */
    customFontStack: string | null;
    /** v0.4.0: which custom font source is in use — `null` when the built-in faces are selected. */
    customFontSource: CustomFontSource | null;
}

/** A user-chosen lyrics font. `system` picks one already installed on this machine (Chromium's
 *  Local Font Access API); `uploaded` is a font file the user imported, registered through the
 *  FontFace API and persisted in IndexedDB so it survives a page reload. */
export type CustomFontSource = 'system' | 'uploaded';

/** One uploaded font as the settings tree persists it (the Blob stays in IndexedDB, keyed by id). */
export interface UploadedFontDescriptor {
    id: string;
    label: string;
    family: string;
    createdAt: number;
}

export interface SubtitleSettings {
    hideTranslationSubtitle: boolean;
    subtitleContentMode: 'translation' | 'romanization' | 'both' | 'none';
    /** 0.7.25 副字幕行数/内容: the bottom subtitle's row layout ("current", "current+translation",
     *  "current+next+romanization", …). Upstream's own type; `parseSubtitleOverlayLayout` there is what
     *  validates a stored/id-synced value, and `DEFAULT_SUBTITLE_OVERLAY_LAYOUT` ('translation') is the
     *  default this store seeds — the literal is not retyped here on purpose. */
    subtitleOverlayLayout: SubtitleOverlayLayout;
    subtitleOverlayOpacity: number;
    subtitleOverlayBackground: boolean;
    subtitleUpcomingLyricsBlur: boolean;
    showHarmonySubtitle: boolean;
    harmonySubtitleBackground: boolean;
    subtitleFontInheritsLyrics: boolean;
    subtitleFontStyle: FontChoice;
    subtitleFontWeight: number | null;
    subtitleFontScale: number;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
    fontStyle: 'sans',
    fontScale: 1,
    fontWeight: null,
    visualizerOpacity: 1,
    customFontFamily: null,
    customFontStack: null,
    customFontSource: null,
};

export const DEFAULT_SUBTITLE_SETTINGS: SubtitleSettings = {
    hideTranslationSubtitle: false,
    subtitleContentMode: 'translation',
    subtitleOverlayLayout: DEFAULT_SUBTITLE_OVERLAY_LAYOUT,
    subtitleOverlayOpacity: 0.6,
    subtitleOverlayBackground: true,
    subtitleUpcomingLyricsBlur: true,
    showHarmonySubtitle: true,
    harmonySubtitleBackground: true,
    subtitleFontInheritsLyrics: true,
    subtitleFontStyle: 'sans',
    subtitleFontWeight: null,
    subtitleFontScale: 1,
};

/** Mirrored Folia storage keys (canonical tree in packaging/testdata/default-settings.json). */
export const DEFAULT_LYRIC_MOTION = 0.8;
export const DEFAULT_TEXTURE_RESOLUTION = 1.0;

/** 「显示播放条」的默认值：与引入开关之前的版本行为一致（见 `useInjectedSwitch.ts` 的同名常量，
 *  两处必须一致 —— 那边是插件注入契约的镜像，这边是页面自己的持久化默认值）。
 *  v0.4.17 (issue #18 item 2): 所有权移到页面侧，所以这个值现在是**页面 store 的默认值**，
 *  不再是只读的注入成员。 */
export const DEFAULT_SHOW_PLAYBACK_BAR = true;

export const DEFAULT_COMMON_BACKGROUND: CommonBackgroundSettings = {
    opacity: 0.75,
    useCoverColorBg: false,
    disableVignette: false,
    disableGeometricBackground: false,
};

interface SettingsState {
    activeSection: SettingsSection;
    setActiveSection: (section: SettingsSection) => void;

    /** 当前样式：内置 id 或 `mod:<modId>:<vizId>`，与设置树的 `styleId` 是同一个值。 */
    visualizerMode: AnyStyleMode;
    /** `options.preserveRandom` (0.7.22): a per-song reroll must not switch 随机模式 back off. */
    setVisualizerMode: (mode: AnyStyleMode, options?: { preserveRandom?: boolean; notify?: boolean }) => void;

    /** Folia's own method names. `stubs/useVisualizerSettingsStore.ts` aliases Folia's store to this
     *  one, so the reused RandomPoolGroup / lyricStyleChoices code calls these three directly. */
    handleSetVisualizerMode: (mode: AnyStyleMode, options?: { notify?: boolean; preserveRandom?: boolean }) => void;
    handleToggleRandomVisualizerModePerSong: (enable: boolean, options?: { notify?: boolean }) => void;
    handleSetRandomVisualizerModes: (modes: readonly StyleMode[]) => void;

    /** 0.7.22 随机歌词样式: one style drawn per song from `randomVisualizerModes`. */
    randomVisualizerModePerSong: boolean;
    setRandomVisualizerModePerSong: (enabled: boolean) => void;
    randomVisualizerModes: StyleMode[];
    setRandomVisualizerModes: (modes: readonly StyleMode[]) => void;
    /** Another style from the pool for the song that is playing (never the current one). */
    rerollVisualizerMode: () => void;

    /** Folia's storage keys mirrored for round-trip fidelity (no control in this window yet). */
    lyricMotion: number;
    setLyricMotion: (value: number) => void;
    textureResolution: number;
    setTextureResolution: (value: number) => void;

    /** #929 / issue #22 item 1: the GLOBAL lyric-canvas render tier (分辨率 / 抗锯齿), read by the
     *  reused panels' `LyricRenderQualityRows` through `stubs/useVisualizerSettingsStore` — that stub
     *  aliases Folia's store to this one, and the rows call `formatLyricRenderScale(global.scale)`,
     *  which throws on `undefined`. Upstream keeps the tier in 「动画与性能」(GraphicsPage); this
     *  window does not inject that page, so `chrome/SpwRenderQualityGroup` is the control and this
     *  store owns the value.
     *
     *  Two consumers, and they need different things (see `publisher/config.ts`):
     *   - the published config: each style's `render.scale === 'global'` is materialised into this
     *     value, because the player page never reads the global tier from the config — it reads its
     *     own localStorage key;
     *   - Folia's own storage: `model/lyricRenderQualityStorage.ts` mirrors this value into
     *     `LYRIC_RENDER_QUALITY_STORAGE_KEY`, so a window opened later starts on the same tier. */
    lyricRenderQuality: LyricRenderQuality;
    handleSetLyricRenderQuality: (patch: Partial<LyricRenderQuality>) => void;

    /** issue #22 item 2: 歌词/字幕的文字颜色（不透明窗口时用的那一份）。 */
    fontColorMode: FontColorMode;
    setFontColorMode: (mode: FontColorMode) => void;
    /** issue #22 item 2: 透明窗口下的文字颜色。需求原文要求它单独一份，因为透明时没有封面底色，
     *  原来的策略（跟随系统配色）与不透明时（跟随封面）本来就不是一回事。 */
    transparentFontColorMode: FontColorMode;
    setTransparentFontColorMode: (mode: FontColorMode) => void;

    smartBeat: SmartBeatSettings;
    handleSetSmartBeat: (patch: SmartBeatPatch) => void;

    styleTunings: Record<StyleMode, Record<string, unknown>>;
    setStyleTuning: (mode: StyleMode, patch: Record<string, unknown>) => void;
    resetStyleTuning: (mode: StyleMode) => void;

    /** Folia player-page transparent background: the host window goes colour-key transparent so the
     *  desktop shows through (v0.1.7). */
    transparentPlayerBackground: boolean;
    setTransparentPlayerBackground: (value: boolean) => void;
    /** v0.1.9: while the player background is transparent, let the mouse fall through to the desktop
     *  (the bottom-right round button and the top-right gear stay clickable). */
    mousePassthrough: boolean;
    setMousePassthrough: (value: boolean) => void;

    /** v0.4.16: effective theme lightness, mirrored from `useConfigPublisher` so the transparent
     *  window guard can tell whether lumiere's light-theme dark field floor applies. v0.3.0: the
     *  cover decides while the window is opaque, the system colour scheme while it is transparent.
     *  Not persisted. */
    isDaylightTheme: boolean;
    setIsDaylightTheme: (value: boolean) => void;

    /**
     * 本地图片取色的**版本号**：每应用/清除一次本地取色就 +1。
     *
     * 为什么需要它：取色结果存在 localStorage 里，而发布器只订阅 store
     * （`useConfigPublisher` 的 `useSettingsStore.subscribe`）。不碰 store 的话，新颜色要等到用户
     * 下次改任何设置才会生效 —— 用户看到的是「选了图，画面没变」。
     *
     * 这个字段是发布器**真正需要的信号**（「取色结果变了，重算主题」），不是一个凑数的脏标记：
     * `localTheme.ts` 在写完颜色后调用 `bumpLocalThemeRevision()`，发布器读它时会重新解析颜色。
     *
     * 不持久化：它只是本次会话内的失效信号，重启后颜色从 localStorage 读、版本号归零即可。
     */
    localThemeRevision: number;
    bumpLocalThemeRevision: () => void;

    /** v0.4.17 (issue #18 item 2): 「显示播放条」now belongs to this page's own settings tree instead
     *  of the plugin's 配置 page (see the contract in `.scratch/issue18-contract.md`). The player page
     *  reads it to decide whether `PlaybackBar` mounts at all (v0.4.10 behaviour: off means the bar and
     *  its hot zone are both gone). Persisted through the tree like every other page-owned setting;
     *  `applySnapshot` seeds it once from the plugin's legacy injected member so the value an existing
     *  user had in `config.json` survives the move. */
    showPlaybackBar: boolean;
    setShowPlaybackBar: (value: boolean) => void;

    backgroundMode: BackgroundMode;
    setBackgroundMode: (mode: BackgroundMode) => void;
    backgroundTunings: Record<'monet' | 'nomand' | 'latent' | 'sora', Record<string, unknown>>;
    setBackgroundTuning: (mode: 'monet' | 'nomand' | 'latent' | 'sora', patch: Record<string, unknown>) => void;
    resetBackgroundTuning: (mode: 'monet' | 'nomand' | 'latent' | 'sora') => void;
    commonBackground: CommonBackgroundSettings;
    setCommonBackground: (patch: Partial<CommonBackgroundSettings>) => void;

    appearance: AppearanceSettings;
    setAppearance: (patch: Partial<AppearanceSettings>) => void;
    resetAppearance: () => void;

    /** v0.4.0: font files the user imported. The file itself lives in IndexedDB under `id`; only
     *  this descriptor list rides the settings tree (so import/export and sync carry the names). */
    uploadedFonts: UploadedFontDescriptor[];
    setUploadedFonts: (fonts: readonly UploadedFontDescriptor[]) => void;
    addUploadedFont: (descriptor: UploadedFontDescriptor) => void;
    removeUploadedFont: (id: string) => void;

    subtitle: SubtitleSettings;
    setSubtitle: (patch: Partial<SubtitleSettings>) => void;
    resetSubtitle: () => void;
}

/**
 * 「本次页面生命周期里，用户/随机是否已经自己选过样式」。
 *
 * [applySnapshot] 用它拒绝远端覆盖：设置树里的 `styleId` 只在该页面还没做过选择时才生效。
 * 为什么可以这样判：这里只有**一个**写者（本页），插件只是把本页发出去的值持久化后回推；
 * 而回推可能比用户刚做的选择更旧（emit ≤10 Hz + 落盘防抖），没有这道锁就会出现「刚选好，
 * 半秒后自己跳回去」。
 *
 * 页面重新加载时归零，所以「关闭 Folia 再打开」仍会恢复上一次的持久选择。
 */
let styleChosenLocally = false;

/**
 * 把「切到某个样式」折成一次 state patch：透明兼容守卫 + 随机开关语义。
 *
 * 三处入口（手选、开启随机、切歌重掷）共用这一份判定，避免同一个规则写三遍后分叉。
 */
const applyModeToState = (
    state: SettingsState,
    visualizerMode: AnyStyleMode,
    options?: { preserveRandom?: boolean },
): Partial<SettingsState> => {
    /* 模组样式**永远不**因此关掉透明（`hazy`，见 `transparencyCompat` 的类型注释）：
     * 用户明确要「保留透明、接受粉色」。内置样式仍按 unsupported 关掉，因为那些我们
     * 完全掌握渲染，判死是负责的。 */
    const compat = getStyleTransparencyCompat(visualizerMode, {
        isDaylight: state.isDaylightTheme,
        acceptModHaze: true,
    });
    // 0.7.22: a reroll inside the random pool keeps 随机 on; a style the user picked by hand
    // while random was on means "play this one", so random switches itself off then.
    const randomPatch = options?.preserveRandom ? {} : { randomVisualizerModePerSong: false };
    if (compat !== 'unsupported') return { visualizerMode, ...randomPatch };
    if (!state.transparentPlayerBackground) return { visualizerMode, ...randomPatch };
    return { visualizerMode, ...randomPatch, transparentPlayerBackground: false, mousePassthrough: false };
};

export const useSettingsStore = create<SettingsState>((set, get) => ({
    activeSection: 'visualizer',
    setActiveSection: activeSection => set({ activeSection }),

    /* 首帧就画「上次的样式」：缓存是设置树 `styleId` 的同步镜像（见 `model/styleCache.ts`）。
     * 缓存没有/坏了才落到默认值。 */
    visualizerMode: (readStyleCache() as AnyStyleMode | null) ?? FALLBACK_VISUALIZER_MODE,
    // v0.2.0: some styles paint a large semi-transparent plate (monet's portrait card, lumiere's
    // light-theme dark field) that the colour-key window would turn into a pink haze. Selecting one
    // of those turns the transparent window (and mouse pass-through) back off, so the style is
    // always usable — see `model/transparencyCompat.ts`.
    setVisualizerMode: (visualizerMode, options) => {
        /* 用户（或随机重掷）自己做了选择 —— 从这一刻起，远端设置树里的 `styleId` 不再覆盖它。
         * 理由见 [applySnapshot]：插件回推的是「页面自己发出去的那一份」，而那次回推可能比用户
         * 刚做的选择更旧（emit 有 100 ms 节流、插件落盘还有 200 ms 防抖）。 */
        styleChosenLocally = true;
        set(state => applyModeToState(state, visualizerMode, options));
    },

    randomVisualizerModePerSong: false,
    setRandomVisualizerModePerSong: enabled =>
        set(state => {
            if (!enabled) return { randomVisualizerModePerSong: false };
            /* 开启随机时立刻换一个样式，否则用户看到「打开了开关但画面没变」。
             * `current` 就是 `state.visualizerMode` —— 现在「选的」和「画的」是同一个字段，
             * 不再有「排除错了对象」的问题（旧实现排除的是内置那份，与画面不同步）。 */
            const pool = normalizeRandomModes(state.randomVisualizerModes);
            const next = pool.length > 0
                ? pickRandomMode(pool, state.visualizerMode as StyleMode)
                : state.visualizerMode;
            styleChosenLocally = true;
            return {
                ...applyModeToState(state, next as AnyStyleMode, { preserveRandom: true }),
                randomVisualizerModePerSong: true,
            };
        }),
    randomVisualizerModes: DEFAULT_RANDOM_VISUALIZER_MODES,
    setRandomVisualizerModes: modes => set({ randomVisualizerModes: normalizeRandomModes(modes) }),
    rerollVisualizerMode: () => {
        const state = get();
        const pool = normalizeRandomModes(state.randomVisualizerModes);
        const next = pickRandomMode(pool, state.visualizerMode as StyleMode);
        if (next === state.visualizerMode) return;
        styleChosenLocally = true;
        set(current => applyModeToState(current, next as AnyStyleMode, { preserveRandom: true }));
    },

    // Folia's names, forwarded to the implementations above so the reused panels (whose store import
    // is aliased to this one) can drive the pool. Kept as store fields so their identity is stable
    // across renders — `useRandomPool` selects them through `useShallow`.
    handleSetVisualizerMode: (mode, options) =>
        get().setVisualizerMode(mode, { preserveRandom: options?.preserveRandom }),
    handleToggleRandomVisualizerModePerSong: enable => get().setRandomVisualizerModePerSong(enable),
    handleSetRandomVisualizerModes: modes => get().setRandomVisualizerModes(modes),

    lyricMotion: DEFAULT_LYRIC_MOTION,
    setLyricMotion: lyricMotion => set({ lyricMotion }),
    textureResolution: DEFAULT_TEXTURE_RESOLUTION,
    setTextureResolution: textureResolution => set({ textureResolution }),

    // #929: same shape/default as Folia's `useVisualizerSettingsStore.lyricRenderQuality`
    // (DEFAULT_LYRIC_RENDER_QUALITY = { scale: 1, antialias: 'auto' } — 「各样式原来的样子」, so an
    // upgrading user's look does not change). The setter is named after Folia's
    // (`handleSetLyricRenderQuality`) and normalises exactly like it does.
    lyricRenderQuality: { ...DEFAULT_LYRIC_RENDER_QUALITY },
    handleSetLyricRenderQuality: patch =>
        set(state => {
            const next = normalizeLyricRenderQuality({ ...state.lyricRenderQuality, ...patch });
            const current = state.lyricRenderQuality;
            if (next.scale === current.scale && next.antialias === current.antialias) return {};
            return { lyricRenderQuality: next };
        }),

    // issue #22 item 2: `'system'` is the pre-existing behaviour in both windows (opaque = cover,
    // transparent = system scheme), so both default to it and an upgrading user sees no change.
    fontColorMode: 'system',
    setFontColorMode: fontColorMode => set({ fontColorMode: normalizeFontColorMode(fontColorMode) }),
    transparentFontColorMode: 'system',
    setTransparentFontColorMode: transparentFontColorMode =>
        set({ transparentFontColorMode: normalizeFontColorMode(transparentFontColorMode) }),

    // The reference window (screenshot 1) has 智能动感模式 on, so the injected window starts the same
    // way. Folia's own stored default is `false` (src/types.ts DEFAULT_SMART_BEAT_SETTINGS); this is a
    // deliberate presentation choice, documented in docs/settings-ui-impl.md.
    // 0.8.6: 智能动感模式改为 `{mode, effects}`；保留「参考窗口默认开启」这条既有展示选择。
    smartBeat: { mode: 'on', effects: {} },
    handleSetSmartBeat: patch =>
        set(state => ({ smartBeat: resolveSmartBeatSettings(patch, state.smartBeat) })),

    styleTunings: JSON.parse(JSON.stringify(STYLE_TUNING_DEFAULTS)),
    setStyleTuning: (mode, patch) =>
        set(state => ({
            styleTunings: { ...state.styleTunings, [mode]: { ...state.styleTunings[mode], ...patch } },
        })),
    resetStyleTuning: mode =>
        set(state => ({
            styleTunings: { ...state.styleTunings, [mode]: { ...STYLE_TUNING_DEFAULTS[mode] } },
        })),

    transparentPlayerBackground: false,
    // v0.2.0: never let the colour key be switched on for a style that cannot render it. The panel
    // disables the switch already; this also covers the host hotkey (Ctrl+Alt+B) and the dev console.
    setTransparentPlayerBackground: transparentPlayerBackground =>
        set(state => {
            if (!transparentPlayerBackground) return { transparentPlayerBackground, mousePassthrough: false };
            // v0.3.0: while transparent the effective lightness is the *system* scheme, so the gate
            // must check that value (lumiere + a light system would paint the dark-field plate).
            const blocked = getStyleTransparencyCompat(state.visualizerMode, {
                isDaylight: systemPrefersLight(),
            }) === 'unsupported';
            return blocked
                ? { transparentPlayerBackground: false, mousePassthrough: false }
                : { transparentPlayerBackground };
        }),

    isDaylightTheme: false,
    localThemeRevision: 0,
    bumpLocalThemeRevision: () => set(state => ({ localThemeRevision: state.localThemeRevision + 1 })),
    // v0.2.0: `lumiere` only becomes unsupported once the effective theme turns out to be a light
    // one (cover-derived when opaque, system-derived while transparent since v0.3.0), which the
    // config publisher knows before the store does. Re-check here so neither a light cover nor a
    // light system can leave the window transparent with a 94%-opaque dark field behind it.
    setIsDaylightTheme: isDaylightTheme =>
        set(state => {
            if (!state.transparentPlayerBackground) return { isDaylightTheme };
            if (getStyleTransparencyCompat(state.visualizerMode, { isDaylight: isDaylightTheme }) !== 'unsupported') {
                return { isDaylightTheme };
            }
            return { isDaylightTheme, transparentPlayerBackground: false, mousePassthrough: false };
        }),

    mousePassthrough: false,
    setMousePassthrough: mousePassthrough => set({ mousePassthrough }),

    // v0.4.17 (issue #18 item 2): page-owned 「显示播放条」. `applySnapshot` replaces this value from
    // the persisted tree (or seeds it from the plugin's legacy injected member exactly once).
    showPlaybackBar: DEFAULT_SHOW_PLAYBACK_BAR,
    setShowPlaybackBar: showPlaybackBar => set({ showPlaybackBar }),

    backgroundMode: 'latent',
    setBackgroundMode: backgroundMode => set({ backgroundMode }),
    backgroundTunings: JSON.parse(JSON.stringify(BACKGROUND_TUNING_DEFAULTS)),
    setBackgroundTuning: (mode, patch) =>
        set(state => ({
            backgroundTunings: { ...state.backgroundTunings, [mode]: { ...state.backgroundTunings[mode], ...patch } },
        })),
    resetBackgroundTuning: mode =>
        set(state => ({
            backgroundTunings: { ...state.backgroundTunings, [mode]: { ...BACKGROUND_TUNING_DEFAULTS[mode] } },
        })),
    commonBackground: { ...DEFAULT_COMMON_BACKGROUND },
    setCommonBackground: patch => set(state => ({ commonBackground: { ...state.commonBackground, ...patch } })),

    appearance: { ...DEFAULT_APPEARANCE },
    setAppearance: patch => set(state => ({ appearance: { ...state.appearance, ...patch } })),
    resetAppearance: () => set({ appearance: { ...DEFAULT_APPEARANCE } }),

    uploadedFonts: [],
    setUploadedFonts: fonts => set({ uploadedFonts: [...fonts] }),
    addUploadedFont: descriptor =>
        set(state => {
            const rest = state.uploadedFonts.filter(font => font.id !== descriptor.id);
            return { uploadedFonts: [...rest, descriptor] };
        }),
    removeUploadedFont: id => set(state => ({ uploadedFonts: state.uploadedFonts.filter(font => font.id !== id) })),

    subtitle: { ...DEFAULT_SUBTITLE_SETTINGS },
    // 0.7.25 副字幕行数/内容: `setSubtitle` is the ONE way a layout enters the store, so the dead-row
    // sanitation lives here as well as in `applySnapshot`. It has to: upstream's rows setting turns
    // 单行 `'translation'` into `'current+translation+romanization'` when the user picks 三行
    // (`withSubtitleOverlayRowCount` fills the third row with romanization by itself), so without this
    // the 三行 button would do nothing at all in this window.
    setSubtitle: patch => set(state => ({
        subtitle: {
            ...state.subtitle,
            ...patch,
            ...(patch.subtitleOverlayLayout === undefined
                ? {}
                : { subtitleOverlayLayout: sanitizeSubtitleOverlayLayout(patch.subtitleOverlayLayout) }),
        },
    })),
    resetSubtitle: () => set({ subtitle: { ...DEFAULT_SUBTITLE_SETTINGS } }),
}));

/**
 * 0.7.26: style-specific normalisation applied AFTER the defaults-first merge.
 *
 * Only 町景 needs it, and it is not optional: its `quality` is a nested object (every other tuning value
 * is a flat scalar or an array), so `mergeTuning`'s shallow rule keeps the stored `quality` whole — a
 * tree persisted before 0.7.26 keeps `renderScale: 1` / `antialias: 'smaa'` and no `revision`, which
 * upstream only migrates inside `normalizeMachiTuning` (legacy 100%/SMAA → 跟随全局). The panel and the
 * renderer both read that bag, and the machi panel computes the 「跟随全局」 preset from it, so the bag
 * this page publishes must already be normalised or the preset row shows 「自定义」 forever for existing
 * users.
 *
 * Every other style keeps the raw merged bag: running their `resolve()` here would be a second source
 * of truth for clamping, and `mergeTuning` is deliberately the only persistence-layer transform
 * (docs/settings-ui-impl.md §4.2).
 */
export const normalizeStyleTunings = (
    merged: Record<StyleMode, Record<string, unknown>>,
): Record<StyleMode, Record<string, unknown>> => ({
    ...merged,
    machi: normalizeMachiTuning(merged.machi) as unknown as Record<string, unknown>,
});

/** The `VisualizerTuningSettings` bag handed to style panels: every tuning under its settings key. */
export const selectTuningSettings = (state: SettingsState): Record<string, unknown> => {
    const bag: Record<string, unknown> = {};
    for (const mode of Object.keys(STYLE_TUNING_KEYS) as StyleMode[]) {
        bag[STYLE_TUNING_KEYS[mode]] = state.styleTunings[mode];
    }
    bag.latentBackgroundTuning = state.backgroundTunings.latent;
    bag.monetBackgroundTuning = state.backgroundTunings.monet;
    bag.nomandBackgroundTuning = state.backgroundTunings.nomand;
    bag.soraBackgroundTuning = state.backgroundTunings.sora;
    bag.smartBeat = state.smartBeat;
    return bag;
};

/** Exactly what the UI persists through the host: Folia storage-key names, JSON-serialisable. */
export interface SettingsSnapshot {
    version: 1;
    /** 正在画的样式：内置 id 或 `mod:<modId>:<vizId>`。与 store 的 `visualizerMode` 同一个值。 */
    styleId: AnyStyleMode;
    /** 0.7.22 随机歌词样式: the pool and whether one style is drawn per song. */
    randomVisualizerModePerSong: boolean;
    randomVisualizerModes: StyleMode[];
    smartBeat: SmartBeatSettings;
    styleTunings: Record<StyleMode, Record<string, unknown>>;
    backgroundMode: BackgroundMode;
    backgroundTunings: Record<'monet' | 'nomand' | 'latent' | 'sora', Record<string, unknown>>;
    commonBackground: CommonBackgroundSettings;
    appearance: AppearanceSettings;
    /** v0.4.0: imported font descriptors (the files live in IndexedDB). */
    uploadedFonts: UploadedFontDescriptor[];
    subtitle: SubtitleSettings;
    lyricMotion: number;
    textureResolution: number;
    /** #929 / issue #22 item 1: 歌词画布的全局分辨率与抗锯齿挡位. Absent from every tree persisted by an
     *  older build — `applySnapshot` falls back to the upstream default (1× / 自动), which is exactly
     *  what those builds rendered with, so the upgrade is invisible. */
    lyricRenderQuality: LyricRenderQuality;
    /** issue #22 item 2: 歌词/字幕的文字颜色。Both default to `'system'` (= 引入前的行为). */
    fontColorMode: FontColorMode;
    transparentFontColorMode: FontColorMode;
    transparentPlayerBackground: boolean;
    mousePassthrough: boolean;
    /** v0.4.17 (issue #18 item 2): 「显示播放条」, page-owned since the 配置 page switch was retired.
     *  Absent from every tree persisted by an older build — `applySnapshot` seeds it from the
     *  plugin's legacy injected member `showPlaybackBarLegacy` in exactly that case. */
    showPlaybackBar: boolean;
}

/**
 * 一个模组样式现在还能不能画出来。
 *
 * 两道判据，缺一不可：
 *  1. **模组已装且启用**（`modIsUsable`，清单来自插件注入的 `mods` 成员）；
 *  2. **该 visualizer 真的注册了**（`window.__SPW_FOLIA_MOD_VISUALIZERS__` 里有一个同 mode 的条目）。
 *     只判 1 不够：模组装着但它的 `client.mjs` 注册失败时，画面会静默回落到 classic ——
 *     用户看到「样式跳了」，却不知道为什么。
 *
 * `visualizers` 为空/不是数组时**不判第 2 条**：模组是异步激活的，清单还没发布的那一刻
 * 不能把用户的合法选择判死（那会把「刚启动」错判成「模组没了」）。
 */
export const styleModeIsUsable = (mode: string, mods: unknown, visualizers: unknown): boolean => {
    if (!isModStyleMode(mode)) return true; // 内置样式不在这里判
    const parsed = parseModStyleMode(mode);
    if (parsed === null) return false;
    if (!modIsUsable(parsed.modId, mods)) return false;
    if (!Array.isArray(visualizers) || visualizers.length === 0) return true;
    return visualizers.some(entry => (
        Boolean(entry) && typeof entry === 'object'
        && (entry as { mode?: unknown }).mode === mode
    ));
};

/**
 * 模组样式失效时把当前选择收回内置回落目标。
 *
 * 只在「清单已经到达」时调用（空清单是「还没到」，不是「模组没了」）。返回是否真的改了，
 * 调用方据此决定要不要写一次持久化。
 *
 * 这里**不保留**失效的 `mod:` 选择：重装同一个模组后不该莫名其妙跳回旧样式，而且留着一个
 * 指向不存在模组的 `styleId` 会让设置树与画面长期不一致。
 */
export const reconcileVisualizerMode = (mods: unknown, visualizers: unknown): boolean => {
    const state = useSettingsStore.getState();
    if (!isModStyleMode(state.visualizerMode)) return false;
    if (styleModeIsUsable(state.visualizerMode, mods, visualizers)) return false;
    styleChosenLocally = true; // 这是一次修正，别让远端的旧值再把它推回去
    useSettingsStore.setState({ visualizerMode: FALLBACK_VISUALIZER_MODE });
    return true;
};

export const snapshotFromState = (state: SettingsState): SettingsSnapshot => ({    version: 1,
    styleId: state.visualizerMode,
    randomVisualizerModePerSong: state.randomVisualizerModePerSong,
    randomVisualizerModes: state.randomVisualizerModes,
    smartBeat: state.smartBeat,
    styleTunings: state.styleTunings,
    backgroundMode: state.backgroundMode,
    backgroundTunings: state.backgroundTunings,
    commonBackground: state.commonBackground,
    appearance: state.appearance,
    uploadedFonts: state.uploadedFonts,
    subtitle: state.subtitle,
    lyricMotion: state.lyricMotion,
    textureResolution: state.textureResolution,
    lyricRenderQuality: state.lyricRenderQuality,
    fontColorMode: state.fontColorMode,
    transparentFontColorMode: state.transparentFontColorMode,
    transparentPlayerBackground: state.transparentPlayerBackground,
    mousePassthrough: state.mousePassthrough,
    showPlaybackBar: state.showPlaybackBar,
});

/**
 * v0.4.17 (issue #18 item 2): the plugin used to own 「显示播放条」 and inject it as a top-level
 * boolean in the settings tree. Ownership moved to this page, so the plugin now ships the old
 * `config.json` value under a different name — `showPlaybackBarLegacy` — and it is only ever read to
 * SEED a tree that has no `showPlaybackBar` of its own (a user upgrading from a build where the
 * switch lived in the 配置 page). Once the tree carries the key, the tree wins forever: that is what
 * "the page owns it" means, and it is also what stops an old plugin from resurrecting a value the
 * user has since changed here.
 *
 * Strict boolean, like `useInjectedSwitch.extractInjectedSwitch`: only `true` / `false` count, so a
 * missing or stringly-typed member falls back to [DEFAULT_SHOW_PLAYBACK_BAR] rather than flipping.
 */
export const LEGACY_SHOW_PLAYBACK_BAR_KEY = 'showPlaybackBarLegacy';

/** Reads the plugin's legacy injected member; `null` when the payload does not carry it. */
export const readLegacyShowPlaybackBar = (snapshot: unknown): boolean | null => {
    if (!snapshot || typeof snapshot !== 'object') return null;
    const value = (snapshot as Record<string, unknown>)[LEGACY_SHOW_PLAYBACK_BAR_KEY];
    return value === true ? true : value === false ? false : null;
};

/**
 * The value 「显示播放条」should take when hydrating from [snapshot]:
 * a `showPlaybackBar` key in the tree always wins; otherwise the legacy injected member seeds it;
 * otherwise the default. Exported so the gate script can drive the migration rule directly.
 */
export const resolveShowPlaybackBar = (snapshot: Partial<SettingsSnapshot> | null | undefined): boolean => {
    if (!snapshot || typeof snapshot !== 'object') return DEFAULT_SHOW_PLAYBACK_BAR;
    const stored = (snapshot as Record<string, unknown>).showPlaybackBar;
    if (typeof stored === 'boolean') return stored;
    return readLegacyShowPlaybackBar(snapshot) ?? DEFAULT_SHOW_PLAYBACK_BAR;
};

/**
 * 0.7.25 副字幕行数/内容 — the rows this page can actually fill.
 *
 * The plugin sends each line's `main` text and its `sub` translation and **nothing else**: there is no
 * romanization in the payload at all (Kotlin's `FoliaPlaybackExtension` writes `"main"` / `"sub"` only),
 * which is also why 副字幕内容 has been pinned to 翻译 since v0.1.3. In the player overlay a
 * `romanization` row resolves to `resolveLyricAlternateText(line, 'romanization')` → `null` and is
 * dropped, so the user would set a row and never see anything in it — a dead control, which this
 * project does not ship (docs/known-inert-settings.md: 「无法生效的控件不再展示」).
 *
 * Two things are therefore done, and they have to be done together:
 *  1. `vite.config.ts` strips the 罗马音 choices out of the rows setting (marker-checked SETTINGS_SURGERY),
 *     so the pickers cannot offer a row that can never fill.
 *  2. This function rewrites a layout that still names such a row into the closest working one, because
 *     upstream's own `withSubtitleOverlayRowCount` **adds** `romanization` by itself when going from one
 *     row to three (`'translation'` → `'current+translation+romanization'`) and a stored tree may
 *     predate this build. Without (2) the 三行 button would look dead (the store would snap back to two
 *     rows) and row 3 would show an option the picker no longer lists.
 *
 * Mapping: a follow-row `romanization` becomes `next` — a row that does work, and the third row of
 * `current+translation+next` is exactly what a two-row layout is meant to grow into (two `next` rows
 * are legal and show the next two lines, per `resolveVisualizerSubtitleOverlayContent`). A single-row
 * `romanization` becomes `translation`. Duplicate non-`next` rows left over by the substitution are
 * dropped. The row count is preserved wherever the result is still a valid layout.
 *
 * Exported so a gate script can drive this rule directly.
 */
export const sanitizeSubtitleOverlayLayout = (layout: SubtitleOverlayLayout): SubtitleOverlayLayout => {
    const rows = getSubtitleOverlayRows(layout);
    if (!rows.includes('romanization')) return layout;
    const mapped = rows.map(row => (row === 'romanization' ? (rows.length === 1 ? 'translation' : 'next') : row));
    const deduped = mapped.filter((row, index) => row === 'next' || mapped.indexOf(row) === index);
    if (deduped.length === 0) return DEFAULT_SUBTITLE_OVERLAY_LAYOUT;
    return parseSubtitleOverlayLayout(deduped.join('+')) ?? DEFAULT_SUBTITLE_OVERLAY_LAYOUT;
};

/**
 * The 副字幕行数/内容 layout a tree should hydrate to.
 *
 * A tree this build persisted carries `subtitle.subtitleOverlayLayout` — `parseSubtitleOverlayLayout`
 * (upstream's own validator) decides whether it is one, and anything else is ignored rather than
 * trusted. A tree persisted before the field existed (v0.4.18 and older) has only
 * `subtitle.subtitleContentMode`; for a legacy `none` (whose overlay previewed the coming lyrics) the
 * first read derives `current+next`, matching what Folia's own `readStoredSubtitleOverlayLayout`
 * migrates a content mode into. Every other legacy mode keeps the default: `romanization` / `both` are
 * normalised to 翻译 by App.tsx at load anyway, and deriving rows from them would resurrect exactly the
 * dead romanization rows [sanitizeSubtitleOverlayLayout] removes.
 * Exported so a gate script can drive the migration rule directly.
 */
export const resolveSubtitleOverlayLayout = (
    snapshot: Partial<SettingsSnapshot> | null | undefined,
    fallback: SubtitleOverlayLayout = DEFAULT_SUBTITLE_OVERLAY_LAYOUT,
): SubtitleOverlayLayout => {
    if (!snapshot || typeof snapshot !== 'object') return fallback;
    const subtitle = (snapshot as { subtitle?: unknown }).subtitle;
    if (!subtitle || typeof subtitle !== 'object') return fallback;
    const stored = parseSubtitleOverlayLayout((subtitle as Record<string, unknown>).subtitleOverlayLayout);
    if (stored) return sanitizeSubtitleOverlayLayout(stored);
    const contentMode = (subtitle as Record<string, unknown>).subtitleContentMode;
    if (contentMode === 'none') return subtitleOverlayLayoutFromContentMode('none');
    return fallback;
};

/* 旧版「模组样式记忆」迁移过来的值，视为用户已有的选择：设置树里还留着旧的内置 `styleId`，
 * 那是「旧版没记过模组样式」的结果，不是用户的当前意图。让远端覆盖它 = 升级后记忆永远失效。 */
if (styleCacheWasMigrated()) styleChosenLocally = true;

/** Hydrates the store from a snapshot the plugin persisted (unknown/missing keys keep defaults). */
export const applySnapshot = (snapshot: Partial<SettingsSnapshot> | null | undefined): void => {
    if (!snapshot || typeof snapshot !== 'object') return;
    const clean = <T>(value: T | undefined, fallback: T): T => (value === undefined || value === null ? fallback : value);
    useSettingsStore.setState(state => {
        /* 远端 `styleId` 只在「本页还没做过选择」时生效。
         *
         * 这是把「记忆」真正收敛到一份的关键一步：设置树是持久层，它回推的就是本页发出去的值；
         * 但回推比用户的操作慢（emit ≤10 Hz、插件落盘防抖），无脑覆盖会让刚选好的样式在半秒后
         * 自己跳回去 —— 那正是用户看到的「记忆一团糟」。
         *
         * 首帧的样式来自 `styleCache`（store 初始值），所以这里即使不覆盖，画面也已经是对的；
         * 一旦用户动过手，远端就只是回声，不该再修改意图。
         */
        const remote = typeof snapshot.styleId === 'string' && snapshot.styleId.length > 0
            ? snapshot.styleId as AnyStyleMode
            : null;
        const visualizerMode = !styleChosenLocally && remote !== null
            ? remote
            : state.visualizerMode;
        // v0.2.0: a persisted snapshot may pair a style that cannot run transparent with the
        // transparent window on (e.g. the persisted store predates the guard, or the persisted
        // style was changed elsewhere). Never hydrate that combination. 模组样式按用户要求保留透明
        // （接受品红雾），所以这里传 `acceptModHaze: true`。
        const transparentBlocked =
            clean(snapshot.transparentPlayerBackground, state.transparentPlayerBackground) &&
            getStyleTransparencyCompat(visualizerMode, {
                isDaylight: state.isDaylightTheme,
                acceptModHaze: true,
            }) === 'unsupported';
        return {
            visualizerMode,
            randomVisualizerModePerSong: clean(snapshot.randomVisualizerModePerSong, state.randomVisualizerModePerSong),
            randomVisualizerModes: snapshot.randomVisualizerModes === undefined
                ? state.randomVisualizerModes
                : normalizeRandomModes(snapshot.randomVisualizerModes),
            // 0.8.6: 旧树里是 `{enabled:boolean, effects}`；`resolveSmartBeatSettings` 负责把 `enabled`
            // 迁移成 `mode`（true → on），并逐项 clamp，缺失字段沿用当前值。
            smartBeat: resolveSmartBeatSettings(snapshot.smartBeat as SmartBeatPatch | undefined, state.smartBeat),
            // v0.4.17 (issue #18 item 1): DEFAULTS FIRST, persisted values on top — never a whole-object
            // replacement. Folia's `defineVisualizerTuning.apply` does not run the style's own
            // `resolve()`, so a tuning key missing from the bag we publish reaches the renderer as
            // `undefined` and turns its maths into NaN (凝彩 lost its whole composition that way when
            // 0.7.25 added `depthOfField` / `depthPan` / `glyphDepth` and every older tree lacked them).
            // Merging per style also keeps the stored `layerImages` array intact, because mergeTuning
            // replaces a whole array instead of spreading it.
            //
            // 0.7.26 machi: `quality` is the ONE nested object in a tuning bag (`{renderScale,
            // antialias, shadows, reflections, glow, adaptive, revision}`), and the shallow merge keeps
            // whatever the tree stored — so a v0.4.18 tree (whose `quality` has no `revision` and still
            // says `renderScale: 1` / `antialias: 'smaa'`, the pre-跟随全局 defaults) would otherwise
            // reach the renderer un-migrated. Upstream's own `normalizeMachiTuning` is the authority for
            // that shape: it fills `revision`, reads the legacy 100%/SMAA pair as 跟随全局 and clamps
            // every field, so run it over the merged bag. It is pure (types + range helpers only), which
            // is why the store can import it; the renderer then receives the same bag Folia would build.
            styleTunings: normalizeStyleTunings(mergeTuningMap(STYLE_TUNING_DEFAULTS, snapshot.styleTunings, state.styleTunings)),
            backgroundMode: clean(snapshot.backgroundMode, state.backgroundMode),
            // The same rule for the background tunings; upstream owns their defaults too.
            backgroundTunings: mergeTuningMap(BACKGROUND_TUNING_DEFAULTS, snapshot.backgroundTunings, state.backgroundTunings),
            commonBackground: { ...state.commonBackground, ...clean(snapshot.commonBackground, {} as CommonBackgroundSettings) },
            appearance: { ...state.appearance, ...clean(snapshot.appearance, {} as AppearanceSettings) },
            uploadedFonts: Array.isArray(snapshot.uploadedFonts) ? snapshot.uploadedFonts : state.uploadedFonts,
            // 0.7.25 副字幕行数/内容: spread the stored subtitle first, then pin the layout through
            // `resolveSubtitleOverlayLayout` — an unparseable stored value (or one from a build that
            // never had the field) must not reach the panel, whose `getSubtitleOverlayRows(layout)`
            // splits on '+' with no default and would throw.
            subtitle: {
                ...state.subtitle,
                ...clean(snapshot.subtitle, {} as SubtitleSettings),
                subtitleOverlayLayout: resolveSubtitleOverlayLayout(snapshot, state.subtitle.subtitleOverlayLayout),
            },
            lyricMotion: clean(snapshot.lyricMotion, state.lyricMotion),
            textureResolution: clean(snapshot.textureResolution, state.textureResolution),
            // #929 / issue #22 item 1: `normalizeLyricRenderQuality` is upstream's own validator, so a
            // tree carrying `{scale: 3}` or `{antialias: 'yes'}` (hand-edited, or written by a build
            // whose option list was longer) hydrates to the default pair instead of reaching the
            // renderer as an unknown pixel density.
            lyricRenderQuality: normalizeLyricRenderQuality(clean(snapshot.lyricRenderQuality, state.lyricRenderQuality)),
            // issue #22 item 2: same rule for the two colour modes; an unknown string means "keep the
            // pre-existing behaviour" rather than a broken theme.
            fontColorMode: normalizeFontColorMode(clean(snapshot.fontColorMode, state.fontColorMode)),
            transparentFontColorMode: normalizeFontColorMode(
                clean(snapshot.transparentFontColorMode, state.transparentFontColorMode),
            ),
            transparentPlayerBackground: transparentBlocked
                ? false
                : clean(snapshot.transparentPlayerBackground, state.transparentPlayerBackground),
            mousePassthrough: transparentBlocked ? false : clean(snapshot.mousePassthrough, state.mousePassthrough),
            showPlaybackBar: resolveShowPlaybackBar(snapshot),
        };
    });
};

/** The `VisualizerBackgroundConfig` bag the background tab reads. */
export const selectBackgroundConfig = (state: SettingsState): Record<string, unknown> => ({
    mode: state.backgroundMode,
    common: state.commonBackground,
    monet: { tuning: state.backgroundTunings.monet },
    nomand: { tuning: state.backgroundTunings.nomand },
    latent: { tuning: state.backgroundTunings.latent },
    sora: { tuning: state.backgroundTunings.sora },
    url: { items: [], selectedId: null },
});

/** The `VisualizerBackgroundActions` bag: writes from the reused background cards. */
export const selectBackgroundActions = (state: SettingsState): Record<string, unknown> => ({
    onModeChange: state.setBackgroundMode,
    common: {
        onOpacityChange: (opacity: number) => state.setCommonBackground({ opacity }),
        onCoverColorChange: (useCoverColorBg: boolean) => state.setCommonBackground({ useCoverColorBg }),
        onDisableVignetteChange: (disableVignette: boolean) => state.setCommonBackground({ disableVignette }),
        onDisableGeometricChange: (disableGeometricBackground: boolean) =>
            state.setCommonBackground({ disableGeometricBackground }),
    },
    monet: {
        onTuningChange: (patch: Record<string, unknown>) => state.setBackgroundTuning('monet', patch),
        onResetTuning: () => state.resetBackgroundTuning('monet'),
    },
    nomand: {
        onTuningChange: (patch: Record<string, unknown>) => state.setBackgroundTuning('nomand', patch),
        onResetTuning: () => state.resetBackgroundTuning('nomand'),
    },
    latent: {
        onTuningChange: (patch: Record<string, unknown>) => state.setBackgroundTuning('latent', patch),
        onResetTuning: () => state.resetBackgroundTuning('latent'),
    },
    sora: {
        onTuningChange: (patch: Record<string, unknown>) => state.setBackgroundTuning('sora', patch),
        onResetTuning: () => state.resetBackgroundTuning('sora'),
    },
});
