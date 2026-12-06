/* 自定义背景图：让用户选一张自己的图片，当作莫奈 / 漫游背景的图源。
 *
 * ## 与「本地图片取色」是两件事
 *
 * 取色（`localTheme.ts`）读的是**颜色**，图本身只是色源，选完就可以丢；
 * 这里要的是**图本身**——它会铺在背景上，必须能被渲染器拿到。
 * 所以两者分开存：取色的图进 `spw-folia-local-theme` 库，背景图进自己的库。
 *
 * ## 图怎么送到渲染器
 *
 * 渲染器（上游 `MonetBackgroundLayer` / 漫游的管线）从 `config.background.customImage` 读图，
 * 而 `config` 由本岛的发布器产出（`publisher/config.ts` 的 `buildBackgroundConfig`）。
 * 上游在 OBS 场景里就是往这个字段塞自定义 CSS 的背景图（`ObsWebSourceApp.tsx`），
 * 本插件走**同一条**通路：发布器读这里的 data URL，塞进 `customImage`。
 *
 * ## 三档范围
 *
 *  - **全局**：一张图，所有样式、所有歌都用；
 *  - **当前样式**：只在选中的那个歌词样式下生效；
 *  - **当前歌曲**：只在当前播放的这首歌下生效。
 *
 * 后两档**可以同时开启**。它们不是「二选一」的：用户完全可能「这首歌唱这一个样式时，我想用这张图」，
 * 于是两档同时开着才是他要的状态。冲突时的优先级是 **歌曲 > 样式 > 全局** —— 越具体越优先，
 * 这与「全局是兜底」的直觉一致，也让每一档都能解释清楚。
 *
 * ## 存哪里
 *
 * 图进 IndexedDB（`spw-folia-custom-background`）：一张手机拍的图 base64 后常有几 MB，
 * localStorage 的 5–10 MB 配额塞不下，写满还会连带把设置树写坏。
 * 每档的**开关**（一个布尔）反而很小，进 localStorage —— 它要在首帧就能读到，
 * 而 IndexedDB 是异步的，首帧读不到会造成「开页面先闪一下封面再变」。
 */
import { useSettingsStore } from '~/model/settings';

const DB_NAME = 'spw-folia-custom-background';
const DB_STORE = 'images';
const DB_VERSION = 1;

/** localStorage：各档的开关。 */
export const CUSTOM_BACKGROUND_ENABLED_KEY = 'spw-folia.customBackground.enabled.v1';

/** 三档范围。 */
export type BackgroundScope = 'global' | 'style' | 'song';

/** 用户选的背景图；`url` 是 data URL。 */
export interface CustomBackgroundImage {
    name: string;
    url: string;
}

/** 一档在 IndexedDB 里的键。 */
const scopeKey = (scope: BackgroundScope, target: string | null): string => {
    if (scope === 'global') return 'global';
    if (target === null) return `${scope}:__none__`;
    return `${scope}:${target}`;
};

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

/* ----------------------------------------------------------------------------------- 开关 ---- */

const localStorageSafe = (): Storage | null => {
    try {
        return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
        return null;
    }
};

/** 读全部开关。缺省视为**关闭**（全局档除外：全局图存在就算开）。 */
export const readBackgroundSwitches = (): Record<string, boolean> => {
    const store = localStorageSafe();
    if (!store) return {};
    try {
        const raw = store.getItem(CUSTOM_BACKGROUND_ENABLED_KEY);
        if (raw === null) return {};
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const out: Record<string, boolean> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'boolean') out[key] = value;
        }
        return out;
    } catch {
        return {};
    }
};

const writeBackgroundSwitch = (scope: BackgroundScope, target: string | null, on: boolean): void => {
    const store = localStorageSafe();
    if (!store) return;
    try {
        const all = readBackgroundSwitches();
        const key = scopeKey(scope, target);
        if (on) all[key] = true;
        else delete all[key];
        if (Object.keys(all).length === 0) store.removeItem(CUSTOM_BACKGROUND_ENABLED_KEY);
        else store.setItem(CUSTOM_BACKGROUND_ENABLED_KEY, JSON.stringify(all));
    } catch {
        /* 没有记忆而已 */
    }
};

/** 某一档是否开着。全局档没有开关：有图就是开。 */
export const isBackgroundScopeOn = (scope: BackgroundScope, target: string | null): boolean =>
    scope === 'global' ? true : readBackgroundSwitches()[scopeKey(scope, target)] === true;

/* ------------------------------------------------------------------------------------- 图 ---- */

/** 读某一档存着的图（没有就是 null）。 */
export const readCustomBackground = async (
    scope: BackgroundScope = 'global',
    target: string | null = null,
): Promise<CustomBackgroundImage | null> => {
    const db = await openDb();
    if (!db) return null;
    return new Promise(resolve => {
        try {
            const tx = db.transaction(DB_STORE, 'readonly');
            const request = tx.objectStore(DB_STORE).get(scopeKey(scope, target));
            request.onsuccess = () => {
                const value = request.result as CustomBackgroundImage | undefined;
                resolve(value && typeof value.url === 'string' ? value : null);
            };
            request.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
};

/**
 * 存一张背景图到某一档，并通知发布器重推配置。
 *
 * 存完必须 bump：发布器只订阅 settings store，不碰 store 的话新图要等用户下次改任何设置才生效，
 * 用户看到的是「选了图，背景没变」。这与 `localTheme.ts` 里 bump 的理由完全相同。
 */
export const saveCustomBackground = async (
    file: File,
    scope: BackgroundScope = 'global',
    target: string | null = null,
): Promise<{ ok: boolean; error?: string }> => {
    const read = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = reader.result;
            if (typeof result === 'string') resolve(result);
            else reject(new Error('FileReader 没有返回字符串'));
        };
        reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
        reader.readAsDataURL(file);
    }).catch((error: unknown) => (error instanceof Error ? error.message : '读取图片失败'));

    if (typeof read !== 'string') return { ok: false, error: read };

    const db = await openDb();
    if (!db) return { ok: false, error: '当前环境不支持 IndexedDB' };

    const saved = await new Promise<boolean>(resolve => {
        try {
            const tx = db.transaction(DB_STORE, 'readwrite');
            tx.objectStore(DB_STORE).put({ name: file.name, url: read } satisfies CustomBackgroundImage, scopeKey(scope, target));
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        } catch {
            resolve(false);
        }
    });
    if (!saved) return { ok: false, error: '保存背景图失败' };
    // 传图即视为「这一档要启用」：用户选图的动作本身就是「我想用它」。
    writeBackgroundSwitch(scope, target, true);
    useSettingsStore.getState().bumpLocalThemeRevision();
    return { ok: true };
};

/** 清掉某一档的图（连同它的开关）。 */
export const clearCustomBackground = async (
    scope: BackgroundScope = 'global',
    target: string | null = null,
): Promise<void> => {
    const db = await openDb();
    if (db) {
        await new Promise<void>(resolve => {
            try {
                const tx = db.transaction(DB_STORE, 'readwrite');
                tx.objectStore(DB_STORE).delete(scopeKey(scope, target));
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            } catch {
                resolve();
            }
        });
    }
    writeBackgroundSwitch(scope, target, false);
    useSettingsStore.getState().bumpLocalThemeRevision();
};

/** 单独开关某一档（不动图）。 */
export const setBackgroundScopeEnabled = (
    scope: BackgroundScope,
    target: string | null,
    on: boolean,
): void => {
    writeBackgroundSwitch(scope, target, on);
    useSettingsStore.getState().bumpLocalThemeRevision();
};

/**
 * 选出**当前应该生效**的那一张图：歌曲 > 样式 > 全局。
 *
 * 返回 `null` 表示没有可用的自定义图，调用方回落到封面（原有行为）。
 * 只读开关与 IndexedDB 的键，不碰图本身 —— 图由调用方按需再读，避免每帧搬几 MB。
 */
export const resolveBackgroundScope = (
    styleId: string | null,
    songId: string | null,
): { scope: BackgroundScope; target: string | null } | null => {
    if (songId !== null && isBackgroundScopeOn('song', songId)) return { scope: 'song', target: songId };
    if (styleId !== null && isBackgroundScopeOn('style', styleId)) return { scope: 'style', target: styleId };
    return { scope: 'global', target: null };
};
