/* 「记住上一次使用的歌词样式」——**一条链，一个值**。
 *
 * ## 之前为什么乱
 *
 * 旧实现把「当前画哪一样式」拆成两个字段（`visualizerMode` 内置 + `modVisualizerMode` 模组），
 * 再把「上次选了什么」存在另一个 localStorage 键里，启动时异步读模组清单、校验、预置、再校验。
 * 这条链上有四个独立的失效点，每个都单独能造成「记忆没生效」：
 *
 *  1. 首帧时模组清单还没到，只能先画内置样式（用户看到闪一下）；
 *  2. 预置调用的 `setModVisualizerMode` 会顺手把「随机模式」关掉（副作用）；
 *  3. 远端设置树回推时可能带着更旧的 `styleId`，把刚恢复/刚选好的样式盖回去；
 *  4. 校验用的清单和货架用的清单来源不同，两处判据能分叉。
 *
 * ## 现在的做法
 *
 * - **一个字段**：`useSettingsStore.visualizerMode` 就是 `styleId`，可以是内置 id 或 `mod:` 串；
 * - **一份持久化**：设置树（插件落盘）说了算，`applySnapshot` 只在「本页还没做过选择」时接受
 *   远端值（见 settings.ts 的 `styleChosenLocally`）；
 * - **首帧缓存**：`model/styleCache.ts` 只是同一个值的同步镜像，写入方只有下面这个订阅；
 * - **失效校验**：模组清单/注册表每变一次就校验一次，失效就收回内置回落目标，并**写回**
 *   设置树（订阅会把它 emit 出去）。
 *
 * 这个模块就是「把订阅装上」：写入（缓存 + 校验）在模块加载时装好，与任何组件挂载顺序无关。
 */
import { bridgeOn, forceEmitSettings } from '~/bridge';
import { isModStyleMode } from './modStyles';
import { reconcileVisualizerMode, useSettingsStore } from './settings';
import { readStyleCache, styleCacheWasMigrated, writeStyleCache } from './styleCache';

/** 模组清单（`mods` 事件 / 设置树的 `mods` 成员）的最近一次内容；`null` = 还没见过。 */
let latestMods: unknown[] | null = null;

/** 已经订阅过 `subscribe()` 的 visualizer 数组（每次刷新都会换一个新数组）。 */
const subscribedVisualizers = new WeakSet<object>();

let installed = false;

export interface StyleMemoryProbe {
    /** store 当前的 mode。 */
    mode: string | null;
    /** 首次读到的缓存值（诊断「缓存有没有写进去」）。 */
    cached: string | null;
    /** 最近一次看到的模组数量；-1 = 还没见过清单。 */
    mods: number;
    /** 是否因失效被收回过内置目标。 */
    reconciled: boolean;
    /** 时间线（诊断用，最多 24 条）：哪次安装/事件看到了什么。 */
    log: string[];
}

/** 往探针时间线里记一条；探针不存在就什么都不做。 */
const note = (what: string): void => {
    const probe = probeOf();
    if (!probe) return;
    probe.log.push(`${Math.round(performance.now())} ${what}`);
    if (probe.log.length > 24) probe.log.shift();
};

const probeOf = (): StyleMemoryProbe | null => {
    if (typeof window === 'undefined') return null;
    const host = window as Window & { __SPW_FOLIA_STYLE_PROBE__?: StyleMemoryProbe };
    return host.__SPW_FOLIA_STYLE_PROBE__ ?? null;
};

/** Shim / activator 维护的 visualizer 条目全局（模组异步激活，可能是空数组）。 */
const readVisualizersGlobal = (): unknown => {
    if (typeof window === 'undefined') return null;
    return (window as Window & { __SPW_FOLIA_MOD_VISUALIZERS__?: unknown }).__SPW_FOLIA_MOD_VISUALIZERS__ ?? null;
};

/** `window.__SPW_FOLIA_MODS__.mods`：Shim 维护的已装清单。 */
const readModsFromGlobal = (): unknown[] | null => {
    if (typeof window === 'undefined') return null;
    const host = window as Window & { __SPW_FOLIA_MODS__?: { mods?: unknown } };
    const mods = host.__SPW_FOLIA_MODS__?.mods;
    return Array.isArray(mods) ? mods : null;
};

/**
 * 从一份事件 payload 里取 `mods` 数组；取不到返回 `null`（区别于「空数组」）。
 *
 * 三种形状都见过，必须都认：
 *  1. **数组本身** —— `mods` 事件就是 `emitLocal('mods', list)`（`Shim.js`）；
 *  2. `{ mods: [...] }` —— `settings` 事件里模组清单是它的一个成员；
 *  3. `{ settings: { mods: [...] } }` —— 某些注入路径会再包一层。
 */
const extractMods = (payload: unknown): unknown[] | null => {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return null;
    const source = payload as Record<string, unknown>;
    if (Array.isArray(source.mods)) return source.mods;
    const nested = source.settings;
    if (nested && typeof nested === 'object') {
        const inner = (nested as Record<string, unknown>).mods;
        if (Array.isArray(inner)) return inner;
    }
    return null;
};

/** 订阅 visualizer 数组的更新；同一个数组只订阅一次（刷新时会换新数组）。 */
const subscribeVisualizers = (): (() => void) => {
    const list = readVisualizersGlobal();
    if (!list || typeof list !== 'object') return () => undefined;
    if (subscribedVisualizers.has(list as object)) return () => undefined;
    const subscribe = (list as { subscribe?: unknown }).subscribe;
    if (typeof subscribe !== 'function') return () => undefined;
    subscribedVisualizers.add(list as object);
    const off = (subscribe as (fn: () => void) => (() => void) | void).call(list, () => {
        if (latestMods !== null) reconcileVisualizerMode(latestMods, readVisualizersGlobal());
    });
    return typeof off === 'function' ? off : () => undefined;
};

/**
 * 记录一份模组清单并立刻校验当前选择。
 *
 * ## 两个来源的可信度**不一样**，不能一视同仁
 *
 * - **事件**（`mods` / `settings`）：插件主动推的当前真相。`[]` 是有效值（用户把模组全卸了），
 *   照收。
 * - **全局变量**（`__SPW_FOLIA_MODS__.mods`）：Shim 激活流程的中间状态。真机实测（探针时间线）：
 *   安装时它是 `[]`，`modsReady` 触发的那一刻它**仍然是 `[]`**，几百毫秒后才变成真实清单。
 *   把它当真会做两件坏事：
 *     1. 启动时用 `[]` 把「记忆中的模组样式」判死（每次开窗都丢记忆，甚至等不到清单）；
 *     2. `modsReady` 把刚收到的 9 个模组覆盖成 0 个，用户此时选中模组样式会被立刻收回。
 *
 * 所以全局只用于「还没有任何事件时补一次」，且**空的全局数组不算数**。
 */
const observeMods = (mods: unknown[] | null, source: 'event' | 'global'): void => {
    if (mods === null) { note('observe:null'); return; }
    if (source === 'global') {
        if (latestMods !== null) { note(`global-skip:${mods.length}`); return; }
        if (mods.length === 0) { note('global-skip:0'); return; }
    }
    note(`observe:${source}:${mods.length}`);
    latestMods = mods;
    const probe = probeOf();
    if (probe) probe.mods = mods.length;
    if (reconcileVisualizerMode(mods, readVisualizersGlobal())) {
        if (probe) probe.reconciled = true;
    }
    subscribeVisualizers();
};

/**
 * 装上「缓存写入 + 失效校验」的订阅。**幂等**，模块加载时调用一次即可。
 *
 * 返回值是取消订阅的函数（测试用；产品里不需要取消）。
 */
export const installStyleMemory = (): (() => void) => {
    if (installed) return () => undefined;
    installed = true;

    const probe: StyleMemoryProbe = {
        mode: useSettingsStore.getState().visualizerMode,
        cached: readStyleCache(),
        mods: -1,
        reconciled: false,
        log: [],
    };
    note('install');
    if (typeof window !== 'undefined') {
        (window as Window & { __SPW_FOLIA_STYLE_PROBE__?: StyleMemoryProbe }).__SPW_FOLIA_STYLE_PROBE__ = probe;
    }

    /* 唯一的写入方：`visualizerMode` 的任何变化都镜像进首帧缓存，并顺手校验模组是否还可用。
     * 校验本身会再触发一次订阅回调（改成内置值），第二次就会在 `isModStyleMode` 早退。 */
    const unsubscribeStore = useSettingsStore.subscribe(state => {
        probe.mode = state.visualizerMode;
        writeStyleCache(state.visualizerMode);
        if (isModStyleMode(state.visualizerMode) && latestMods !== null) {
            if (reconcileVisualizerMode(latestMods, readVisualizersGlobal())) probe.reconciled = true;
        }
    });

    /* 旧键迁移来的选择要在这次加载里就写回设置树（否则它只活在缓存里，插件那份还是旧的
     * 内置 styleId；下一次启动虽然还会再迁移一次……但旧键此时已被删除，就丢了）。 */
    if (styleCacheWasMigrated()) {
        note('migrated');
        try { forceEmitSettings(); } catch { /* 没有宿主时（dev）忽略 */ }
    }

    let offs: Array<() => void> = [];
    /* 模块加载这一刻 bridge 可能还没建好（`main.tsx` 在 `./i18n` 之后立刻调本函数）。
     * 拿不到就稍后重试 —— 最多 20 次 × 250 ms = 5 s，够页面起来。 */
    let attempts = 0;
    const subscribe = (): void => {
        attempts += 1;
        try {
            offs = [
                bridgeOn<unknown>('mods', payload => observeMods(extractMods(payload), 'event')),
                bridgeOn<unknown>('settings', payload => observeMods(extractMods(payload), 'event')),
                bridgeOn<unknown>('modsReady', () => observeMods(readModsFromGlobal(), 'global')),
                subscribeVisualizers(),
            ];
            note('bridge');
            // 热重载 / 二次注入时清单可能已经在全局里了（空数组不算，见 [observeMods]）。
            observeMods(readModsFromGlobal(), 'global');
        } catch {
            if (attempts < 20) window.setTimeout(subscribe, 250);
        }
    };
    subscribe();

    return () => {
        unsubscribeStore();
        for (const off of offs) off();
        offs = [];
    };
};
