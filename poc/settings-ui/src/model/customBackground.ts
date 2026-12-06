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
 * 没有「开关」这一层：某一档存着图就算它生效，清掉图就等于关掉它。用户只有一个动作
 * （放图 / 清图），不必再理解「图还在但开关关着」这种中间态。
 */
import { useSettingsStore } from '~/model/settings';

const DB_NAME = 'spw-folia-custom-background';
const DB_STORE = 'images';
const DB_VERSION = 1;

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

/* ---------------------------------------------------------------- 当前编辑哪一档 ----
 *
 * 「作用范围」那一行是 surgery 插进上游卡片里的独立组件，拿不到 Provider 的 props，
 * 所以「当前编辑哪一档」用 localStorage + 自定义事件在两者之间同步。
 *
 * 它**不是设置**（不随设置树持久化、不进配置导入导出）：换一台机器没有意义，
 * 它只表示「这个窗口此刻在看哪一档」。但仍写 localStorage，好让重开设置窗时停在原处。
 */
const ACTIVE_SCOPE_KEY = 'spw-folia.customBackground.activeScope.v1';
const ACTIVE_SCOPE_EVENT = 'spw-folia:custom-background-scope';

/** 读当前编辑的那一档（坏值回落全局）。 */
export const readActiveScope = (): BackgroundScope => {
    try {
        const raw = typeof window === 'undefined' ? null : window.localStorage.getItem(ACTIVE_SCOPE_KEY);
        return raw === 'style' || raw === 'song' ? raw : 'global';
    } catch {
        return 'global';
    }
};

/** 写当前编辑的那一档，并通知另一个组件。 */
export const writeActiveScope = (scope: BackgroundScope): void => {
    try {
        window.localStorage.setItem(ACTIVE_SCOPE_KEY, scope);
    } catch {
        /* 没有记忆而已 */
    }
    try {
        window.dispatchEvent(new CustomEvent(ACTIVE_SCOPE_EVENT, { detail: scope }));
    } catch {
        /* 事件发不出去也不影响当前渲染 */
    }
};

/** 订阅「当前编辑的那一档」的变化。 */
export const subscribeActiveScope = (listener: (scope: BackgroundScope) => void): (() => void) => {
    const handler = (event: Event) => {
        const detail = (event as CustomEvent<BackgroundScope>).detail;
        listener(detail === 'style' || detail === 'song' ? detail : 'global');
    };
    window.addEventListener(ACTIVE_SCOPE_EVENT, handler);
    return () => window.removeEventListener(ACTIVE_SCOPE_EVENT, handler);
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
    useSettingsStore.getState().bumpLocalThemeRevision();
    return { ok: true };
};

/** 清掉某一档的图。清掉就等于关掉这一档 —— 没有单独的开关。 */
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
    useSettingsStore.getState().bumpLocalThemeRevision();
};

/**
 * 选出**当前应该生效**的那一档：歌曲 > 样式 > 全局。
 *
 * 三档都**没有开关**：某一档存着图就算它生效，清掉图就等于关掉它。用户只有一个动作
 * （放图 / 清图），不必再理解「图还在但开关关着」这种中间态。
 *
 * **「有图」必须在这一层判**，不能先选档再去读：否则当前歌曲没有图时，会先选中歌曲档、
 * 读到 null、然后直接回落到封面 —— 明明样式档和全局档都有图却被跳过。所以这里按优先级
 * 找**第一个真的有图**的档，找不到才返回 null（那时才回落到封面）。
 */
export const resolveBackgroundScope = async (
    styleId: string | null,
    songId: string | null,
): Promise<{ scope: BackgroundScope; target: string | null; image: CustomBackgroundImage } | null> => {
    const candidates: Array<{ scope: BackgroundScope; target: string | null }> = [];
    if (songId !== null) candidates.push({ scope: 'song', target: songId });
    if (styleId !== null) candidates.push({ scope: 'style', target: styleId });
    candidates.push({ scope: 'global', target: null });

    for (const candidate of candidates) {
        const image = await readCustomBackground(candidate.scope, candidate.target);
        if (image !== null) return { ...candidate, image };
    }
    return null;
};
