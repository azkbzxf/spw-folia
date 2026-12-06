/* 本地图片取色：让用户选一张自己的图片，从它里面取色当主题。
 *
 * ## 为什么需要自己实现
 *
 * 上游的「封面取色」已经有一整套管道（`publisher/deriveTheme.ts` 的 `sampleCover` +
 * `themeFromSample`，canvas 48×48 采样 → 平均色 + 最饱和色 → 主题）。但它的**输入只有封面**：
 * `coverUrl` 由宿主随歌曲下发，用户不能换成自己的图。
 *
 * 这个模块补的就是「输入」这一环：把用户选的本地图片变成一个 data URL，喂进**同一条**取色管道。
 * 不重写取色算法 —— 那会让「本地图片取色」和「封面取色」出两套色，同一个界面上自相矛盾。
 *
 * ## 两档作用域
 *
 *  - **全局**：一张图，所有样式都用它取色；
 *  - **单样式**：某个样式自己的图，覆盖全局。
 *
 * 为什么分两档：用户既要「整体换个色」，也会想「这一个样式单独用这张图」。单样式没有时回落到
 * 全局，全局也没有时才回落到封面 —— 三层回落，每一层都能解释清楚。
 *
 * ## 存哪里
 *
 * 图片本身（data URL）进 **IndexedDB**，不进 localStorage：一张手机拍的图 base64 后常有几 MB，
 * 而 localStorage 的配额通常是 5–10 MB，塞两张就满，满了会连带把设置树写坏。IndexedDB 存
 * Blob 没有这个限制。
 *
 * 取到的**颜色**（几个 hex）反而很小，进 localStorage —— 它要在首帧就能读到，而 IndexedDB 是
 * 异步的，首帧读不到会造成「开页面先闪一下原色再变色」。
 *
 * ## 诊断
 *
 * `window.__SPW_FOLIA_LOCAL_THEME_PROBE__` 记录当前生效的来源与颜色，排查时直接读。
 */
import type { Theme } from '@/types';
import { themeFromSample, type CoverSample } from '~/publisher/deriveTheme';
import { useSettingsStore } from '~/model/settings';

/** localStorage：全局取到的颜色（hex），首帧可读。 */
export const LOCAL_THEME_COLORS_KEY = 'spw-folia.localTheme.colors.v1';
/** localStorage：单样式取到的颜色，键是 `localTheme.<styleId>`。 */
export const localThemeColorsKeyFor = (styleId: string): string => `spw-folia.localTheme.colors.v1.${styleId}`;

/** localStorage：手动选的背景色（第三种色源，与图片互斥）。全局一档。 */
export const LOCAL_THEME_COLOR_KEY = 'spw-folia.localTheme.color.v1';
/** localStorage：单样式手动选的背景色。 */
export const localThemeColorKeyFor = (styleId: string): string => `spw-folia.localTheme.color.v1.${styleId}`;

/** 可被用户显式覆盖的那几个派生颜色。`backgroundColor` 就是手选色本身，不在此列。 */
export type DerivedColorKey = 'primaryColor' | 'secondaryColor' | 'accentColor';
const DERIVED_KEYS: readonly DerivedColorKey[] = ['primaryColor', 'secondaryColor', 'accentColor'];

/** localStorage：派生颜色的显式覆盖（一个 JSON 对象，全局一档）。 */
export const LOCAL_THEME_OVERRIDES_KEY = 'spw-folia.localTheme.overrides.v1';
export const localThemeOverridesKeyFor = (styleId: string): string => `spw-folia.localTheme.overrides.v1.${styleId}`;

/** 派生颜色的显式覆盖；缺省表示「跟自动派生」。 */
export type ThemeColorOverrides = Partial<Record<DerivedColorKey, string>>;

/** 读某个作用域的派生颜色覆盖。坏值、空对象都返回 null。 */
export const readLocalThemeOverrides = (styleId: string | null): ThemeColorOverrides | null => {
    const store = localStorageSafe();
    if (!store) return null;
    try {
        const raw = store.getItem(styleId === null ? LOCAL_THEME_OVERRIDES_KEY : localThemeOverridesKeyFor(styleId));
        if (raw === null) return null;
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const source = parsed as Record<string, unknown>;
        const overrides: ThemeColorOverrides = {};
        for (const key of DERIVED_KEYS) {
            const value = source[key];
            if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim())) {
                overrides[key] = value.trim().toLowerCase();
            }
        }
        return Object.keys(overrides).length > 0 ? overrides : null;
    } catch {
        return null;
    }
};

/** 写某个作用域的派生颜色覆盖；传 null / 空对象等于清掉。 */
export const writeLocalThemeOverrides = (styleId: string | null, overrides: ThemeColorOverrides | null): void => {
    const store = localStorageSafe();
    if (!store) return;
    try {
        const key = styleId === null ? LOCAL_THEME_OVERRIDES_KEY : localThemeOverridesKeyFor(styleId);
        if (overrides === null || Object.keys(overrides).length === 0) {
            store.removeItem(key);
        } else {
            store.setItem(key, JSON.stringify(overrides));
        }
    } catch {
        /* 没有记忆而已 */
    }
    bumpLocalThemeRevision();
};
/** IndexedDB 库名与 store 名。 */
const DB_NAME = 'spw-folia-local-theme';
const DB_STORE = 'images';
const DB_VERSION = 1;

/** 一个作用域里「用户选了本地图片」的完整状态。 */
export interface LocalThemeChoice {
    /** 图片的 data URL（存在 IndexedDB 里，读取时才加载）。 */
    imageUrl: string;
    /** 从这张图取到的颜色；空数组表示取色失败（那时不覆盖主题）。 */
    colors: string[];
}

/** 通知发布器「取色结果变了」。见 `settings.ts` 的 `localThemeRevision` 说明。
 *
 * 定义在文件前部：下面 `applyLocalThemeImage` / `clearLocalThemeImage` 都调用它，而 `const`
 * 有暂时性死区 —— 放后面会 ReferenceError。 */
const bumpLocalThemeRevision = (): void => {
    useSettingsStore.getState().bumpLocalThemeRevision();
};

/* ------------------------------------------------------------------------------- storage ---- */

const localStorageSafe = (): Storage | null => {
    try {
        return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
        return null;
    }
};

/** 读某个作用域取到的颜色。键不存在、坏值都返回 null。 */
export const readLocalThemeColors = (styleId: string | null): string[] | null => {
    const store = localStorageSafe();
    if (!store) return null;
    try {
        const raw = store.getItem(styleId === null ? LOCAL_THEME_COLORS_KEY : localThemeColorsKeyFor(styleId));
        if (raw === null) return null;
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return null;
        const colors = parsed.filter((item): item is string => typeof item === 'string' && /^#[0-9a-f]{6}$/i.test(item));
        return colors.length > 0 ? colors : null;
    } catch {
        return null;
    }
};

const writeLocalThemeColors = (styleId: string | null, colors: string[] | null): void => {
    const store = localStorageSafe();
    if (!store) return;
    try {
        const key = styleId === null ? LOCAL_THEME_COLORS_KEY : localThemeColorsKeyFor(styleId);
        if (colors === null || colors.length === 0) store.removeItem(key);
        else store.setItem(key, JSON.stringify(colors));
    } catch {
        /* 没有记忆而已 */
    }
};

/** IndexedDB 句柄；第一次用才打开。 */
let dbPromise: Promise<IDBDatabase | null> | null = null;

const openDb = (): Promise<IDBDatabase | null> => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(resolve => {
        try {
            if (typeof indexedDB === 'undefined') {
                resolve(null);
                return;
            }
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
    return dbPromise;
};

const idbKey = (styleId: string | null): string => (styleId === null ? '__global__' : styleId);

const readImageBlob = async (styleId: string | null): Promise<string | null> => {
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
        try {
            const tx = db.transaction(DB_STORE, 'readonly');
            const request = tx.objectStore(DB_STORE).get(idbKey(styleId));
            request.onsuccess = () => resolve(typeof request.result === 'string' ? request.result : null);
            request.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
};

const writeImageBlob = async (styleId: string | null, dataUrl: string | null): Promise<void> => {
    const db = await openDb();
    if (!db) return;
    await new Promise<void>(resolve => {
        try {
            const tx = db.transaction(DB_STORE, 'readwrite');
            const store = tx.objectStore(DB_STORE);
            if (dataUrl === null) store.delete(idbKey(styleId));
            else store.put(dataUrl, idbKey(styleId));
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        } catch {
            resolve();
        }
    });
};

/* -------------------------------------------------------------------------------- probing ---- */

interface LocalThemeProbe {
    scope: 'style' | 'global' | 'none';
    styleId: string | null;
    colors: string[];
    hasImage: boolean;
}

/** 诊断锚点：当前生效的本地取色来源。排查「我设了图但没变色」时直接读它。 */
const publishProbe = (value: LocalThemeProbe): void => {
    if (typeof window === 'undefined') return;
    (window as Window & { __SPW_FOLIA_LOCAL_THEME_PROBE__?: LocalThemeProbe }).__SPW_FOLIA_LOCAL_THEME_PROBE__ = value;
};


/* --------------------------------------------------------------------------------- public ---- */

/**
 * 把用户选的图片文件变成 data URL。
 *
 * 直接 `FileReader.readAsDataURL`：不压缩、不改格式。压缩会改变像素，取色结果就和用户看到的
 * 图片不一致了 —— 而「从这张图取色」的全部意义就是「颜色要对得上那张图」。
 */
export const readImageFileAsDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
        const result = reader.result;
        if (typeof result === 'string') resolve(result);
        else reject(new Error('FileReader 没有返回字符串'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
    reader.readAsDataURL(file);
});

/**
 * 为某个作用域设置本地图片：存图 + 取色 + 落盘。
 *
 * [styleId] 为 `null` 表示全局。返回取到的颜色（可能为空，表示这张图取不出颜色 —— 那时**不**
 * 覆盖主题，并在返回值里如实反映）。
 *
 * 取色失败不抛：用户选了一张损坏的图，最坏结果应该是「没变色」，不是「设置页崩了」。
 */
export const applyLocalThemeImage = async (styleId: string | null, dataUrl: string): Promise<string[]> => {
    const sample = await sampleDataUrl(dataUrl);
    const colors = sample === null ? [] : sampleColorsToHex(sample);
    await writeImageBlob(styleId, dataUrl);
    writeLocalThemeColors(styleId, colors.length > 0 ? colors : null);
    publishProbe({
        scope: styleId === null ? 'global' : 'style',
        styleId,
        colors,
        hasImage: true,
    });
    /* 取色结果存在 localStorage 里，而**发布器只订阅 store**（`useConfigPublisher` 的
     * `useSettingsStore.subscribe`）。不碰 store 的话，新颜色要等到用户下次改任何设置才会生效 ——
     * 用户看到的是「选了图，画面没变」。
     *
     * 这里改一个真实字段（`appearance.fontScale` 写回原值不行：zustand 的浅比较会认为没变化）。
     * 用 `setBackgroundMode` 写回当前值同样无效。所以改的是**一个真的会参与发布的字段**：
     * `localThemeRevision`（见 `settings.ts`）。它不是 hack —— 发布器确实需要知道「取色结果变了」。 */
    bumpLocalThemeRevision();
    return colors;
};


/** 清掉某个作用域的本地图片与颜色。 */
export const clearLocalThemeImage = async (styleId: string | null): Promise<void> => {
    await writeImageBlob(styleId, null);
    writeLocalThemeColors(styleId, null);
    publishProbe({ scope: 'none', styleId, colors: [], hasImage: false });
    bumpLocalThemeRevision();
};

/** 读回某个作用域存着的图片（没有就是 null）。 */
export const readLocalThemeImage = (styleId: string | null): Promise<string | null> => readImageBlob(styleId);

/* ---------------------------------------------------------------- 手动选色（第三种色源） ----
 *
 * 与图片取色**互斥**：一个作用域里要么是一张图，要么是一个手选的背景色，不并存。
 *
 * 为什么不并存：两者都是「这个样式该用什么色」的答案，同时存在就必须再定义一套优先级，
 * 而用户心里只有一个答案 —— 他最后选的那个。互斥让「作用域」这一档只有一个色源，
 * 界面上也不会出现「图还在但颜色不生效」这种要读文档才懂的状态。
 *
 * 存 localStorage（一个 hex，几十字节），不占 IndexedDB；写入时顺手清掉同一作用域的图。
 */

/** 读某个作用域手动选的背景色（没有就是 null）。 */
export const readLocalThemeColor = (styleId: string | null): string | null => {
    const store = localStorageSafe();
    if (!store) return null;
    try {
        const raw = store.getItem(styleId === null ? LOCAL_THEME_COLOR_KEY : localThemeColorKeyFor(styleId));
        if (raw === null) return null;
        const trimmed = raw.trim();
        return /^#[0-9a-f]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
    } catch {
        return null;
    }
};

/**
 * 为某个作用域设置手选的背景色，并清掉同一作用域的图片（互斥）。
 *
 * [styleId] 为 `null` 表示全局。写完 bump 一次 revision，让发布器立刻重算主题。
 */
export const applyLocalThemeColor = async (styleId: string | null, color: string): Promise<void> => {
    const hex = color.trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(hex)) return;
    const store = localStorageSafe();
    if (store) {
        try {
            store.setItem(styleId === null ? LOCAL_THEME_COLOR_KEY : localThemeColorKeyFor(styleId), hex);
        } catch {
            /* 没有记忆而已 */
        }
    }
    // 互斥：同一作用域里图片退场，连同它派生出来的那组颜色。
    await writeImageBlob(styleId, null);
    writeLocalThemeColors(styleId, null);
    publishProbe({ scope: styleId === null ? 'global' : 'style', styleId, colors: [hex], hasImage: false });
    bumpLocalThemeRevision();
};

/** 清掉某个作用域手选的背景色。 */
export const clearLocalThemeColor = (styleId: string | null): void => {
    const store = localStorageSafe();
    if (store) {
        try {
            store.removeItem(styleId === null ? LOCAL_THEME_COLOR_KEY : localThemeColorKeyFor(styleId));
        } catch {
            /* 没有记忆而已 */
        }
    }
    publishProbe({ scope: 'none', styleId, colors: [], hasImage: false });
    bumpLocalThemeRevision();
};

/**
 * 选出**当前应该生效**的那一档色源：手选色优先，其次图片取色，两层都按 单样式 > 全局 回落。
 *
 * 顺序即优先级，完整链路是：**单样式色 > 全局色 > 单样式图 > 全局图 > 封面**。
 * 手选色排在最前：它是用户直接点出来的一个值，比从图片里推出来的更明确。
 *
 * 返回 `null` 表示「没有本地色源」，调用方回落到封面取色（原有行为）。
 */
export const resolveLocalThemeSource = (
    styleId: string | null,
): { kind: 'color'; color: string; scope: 'style' | 'global' }
    | { kind: 'image'; colors: string[]; scope: 'style' | 'global' }
    | null => {
    if (styleId !== null) {
        const ownColor = readLocalThemeColor(styleId);
        if (ownColor !== null) return { kind: 'color', color: ownColor, scope: 'style' };
    }
    const globalColor = readLocalThemeColor(null);
    if (globalColor !== null) return { kind: 'color', color: globalColor, scope: 'global' };

    if (styleId !== null) {
        const own = readLocalThemeColors(styleId);
        if (own !== null) return { kind: 'image', colors: own, scope: 'style' };
    }
    const global = readLocalThemeColors(null);
    if (global !== null) return { kind: 'image', colors: global, scope: 'global' };
    return null;
};

/**
 * 选出**当前应该生效**的那一档颜色：单样式 > 全局 > 都没有。
 *
 * 只覆盖图片取色这一条路；手选色走 [resolveLocalThemeSource]。保留它是为了让已有调用方
 * （以及诊断探针）不必一起改。
 */
export const resolveLocalThemeColors = (styleId: string | null): { colors: string[]; scope: 'style' | 'global' } | null => {
    if (styleId !== null) {
        const own = readLocalThemeColors(styleId);
        if (own !== null) return { colors: own, scope: 'style' };
    }
    const global = readLocalThemeColors(null);
    if (global !== null) return { colors: global, scope: 'global' };
    return null;
};

/**
 * 用本地取到的颜色生成主题。
 *
 * **复用 `themeFromSample`**，不另写一套配色规则：把取到的颜色当成「封面平均色/强调色」喂进去，
 * 于是本地图片取色与封面取色得到的主题在明暗、对比度、派生规则上完全一致。
 *
 * `colors[0]` 当平均色、`colors[1] ?? colors[0]` 当强调色 —— 那正是 `CoverSample` 的两个字段。
 */
export const themeFromLocalColors = (
    colors: readonly string[],
    name: string,
    isLightOverride?: boolean,
): { theme: Theme; isDaylight: boolean } | null => {
    if (colors.length === 0) return null;
    const average = hexToRgb(colors[0]);
    const accent = hexToRgb(colors[1] ?? colors[0]);
    if (!average || !accent) return null;
    return themeFromSample({ average, accent }, name, isLightOverride);
};

/**
 * 用手选的背景色生成主题。
 *
 * **同样复用 `themeFromSample`**：把选中的色当成「封面平均色」，强调色取同一色。
 * 于是手选色与图片/封面取色得到的主色、次色、强调色、明暗判定规则完全一致 ——
 * 用户不需要理解「为什么换一种色源，配色逻辑就变了」。
 *
 * 派生出来的那几个颜色仍然可以在面板里逐个改（`themeOverrides`），两者不冲突：
 * 这里是**默认派生**，那里是**用户显式指定的覆盖**。
 */
export const themeFromLocalColor = (
    color: string,
    name: string,
    isLightOverride?: boolean,
): { theme: Theme; isDaylight: boolean } | null => {
    const rgb = hexToRgb(color);
    if (!rgb) return null;
    return themeFromSample({ average: rgb, accent: rgb }, name, isLightOverride);
};

/**
 * 把用户显式指定的派生颜色盖到主题上。
 *
 * 这是**覆盖**，不是重算：用户点了「主色」那一格，他要的就是那个值，不该再被对比度规则拉回去。
 * 所以这里只填值，不动 `isDaylight`（背景侧仍由色源决定，见 `themeFromSample` 的说明）。
 *
 * 传 null 时原样返回 —— 「没有覆盖」与「覆盖成空」在这里是同一件事。
 */
export const applyThemeOverrides = (theme: Theme, overrides: ThemeColorOverrides | null): Theme => {
    if (overrides === null) return theme;
    const next = { ...theme };
    for (const key of DERIVED_KEYS) {
        const value = overrides[key];
        if (value !== undefined) next[key] = value;
    }
    return next;
};

/* ------------------------------------------------------------------------------- internals ---- */

const hexToRgb = (hex: string): { r: number; g: number; b: number } | null => {
    const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
    if (!match) return null;
    const value = Number.parseInt(match[1], 16);
    return { r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff };
};

const rgbToHex = ({ r, g, b }: { r: number; g: number; b: number }): string =>
    `#${[r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;

/** 用与封面取色**完全相同**的采样（48×48 canvas）取这张 data URL 的颜色。 */
const sampleDataUrl = async (dataUrl: string): Promise<CoverSample | null> => {
    try {
        const image = await loadImageElement(dataUrl);
        const canvas = document.createElement('canvas');
        canvas.width = 48;
        canvas.height = 48;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) return null;
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return sampleCanvasColors(canvas);
    } catch {
        return null;
    }
};

const loadImageElement = (url: string): Promise<HTMLImageElement> => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('图片加载失败'));
    image.src = url;
});

/**
 * 48×48 画布 → 平均色 + 最饱和桶色。
 *
 * 与 `publisher/deriveTheme.ts` 的 `sampleColors` **同一套规则**（那里没导出，所以这里复刻；
 * 若上游改了规则，两处要一起改 —— 文件头的注释就是提醒）。
 */
const sampleCanvasColors = (canvas: HTMLCanvasElement): CoverSample | null => {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    let best: { r: number; g: number; b: number; score: number } | null = null;
    for (let index = 0; index < data.length; index += 4) {
        const alpha = data[index + 3];
        if (alpha < 8) continue;
        const pr = data[index];
        const pg = data[index + 1];
        const pb = data[index + 2];
        r += pr;
        g += pg;
        b += pb;
        count += 1;
        const max = Math.max(pr, pg, pb);
        const min = Math.min(pr, pg, pb);
        const saturation = max === 0 ? 0 : (max - min) / max;
        const score = saturation * (max / 255);
        if (best === null || score > best.score) best = { r: pr, g: pg, b: pb, score };
    }
    if (count === 0) return null;
    return {
        average: { r: r / count, g: g / count, b: b / count },
        accent: best === null ? { r: r / count, g: g / count, b: b / count } : { r: best.r, g: best.g, b: best.b },
    };
};

/** 采样 → 一组 hex（平均色在前，强调色在后）。 */
const sampleColorsToHex = (sample: CoverSample): string[] => [
    rgbToHex(sample.average),
    rgbToHex(sample.accent),
];

/* 诊断/自动化入口：把本模块挂到 window 上，供真机探针与交互测试直接驱动。
 *
 * 与 `__SPW_FOLIA_MEMORY_PROBE__` 同一个理由：这类功能的行为（取色成功没有、主题变没变）
 * 从界面外部看不出来，没有这个入口就只能靠「截图肉眼看」，那没法做回归。 */
if (typeof window !== 'undefined') {
    (window as Window & { __SPW_FOLIA_LOCAL_THEME__?: unknown }).__SPW_FOLIA_LOCAL_THEME__ = {
        applyLocalThemeImage,
        clearLocalThemeImage,
        resolveLocalThemeColors,
        readLocalThemeColors,
        themeFromLocalColors,
    };
}