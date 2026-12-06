/* 记住最后一次选中的**模组歌词样式**（issue：选了第三方模组样式后，关掉再开 Folia 就丢了）。
 *
 * ## 为什么不能靠设置树
 *
 * `modVisualizerMode` 有意**不写进** `SettingsSnapshot`（见 `model/settings.ts` 里那段注释）：
 * 模组清单由插件拥有，页面把它写进设置树就会形成第二个写方，卸载模组后那个 `mod:` 值会复活成
 * 一个不存在的 mode。那条不变量必须保住。
 *
 * ## 所以存在页面自己的键里
 *
 * 与 `model/lyricRenderQualityStorage.ts` 同一套做法：写 localStorage、**不进设置树**、读的时候
 * 一律校验可用性。区别是这里连「设置树里有没有这个字段」都不涉及，所以对插件完全透明。
 *
 * ## 读回来必须校验
 *
 * 存的是上一次的选择，而模组可能已经被卸载/禁用。所以 [installModStyleMemory] 在启动时把值读回来
 * 之后，交给调用方用**当前模组清单**验一遍（`modIsUsable`）；不usable 就丢掉这条记忆，绝不硬选
 * 一个渲染不出来的 mode（否则画面会回落成 classic，看起来像「记忆错了」）。
 */
import type { ModStyleMode } from './modStyles';
import { isModStyleMode, modIsUsable } from './modStyles';
import { bridgeOn } from '~/bridge';
import { useSettingsStore } from './settings';

/**
 * 存储键。**不要改名**：改了就等于把用户已有的记忆清空一次。
 * 带 schema 版本后缀是仓库的习惯（见 `useModCatalog` 的 `CATALOG_STORAGE_KEY`），字段形状一变就换键。
 */
export const MOD_STYLE_MEMORY_KEY = 'spw-folia.modStyle.v1';

const storage = (): Storage | null => {
    try {
        return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
        // 私密模式 / 策略禁用：访问器本身抛。
        return null;
    }
};

/** 读回上次的模组样式；没有、坏了、不是 `mod:` 形状都返回 null（绝不抛）。 */
export const readRememberedModStyle = (): ModStyleMode | null => {
    const store = storage();
    if (!store) return null;
    try {
        const raw = store.getItem(MOD_STYLE_MEMORY_KEY);
        if (raw === null) return null;
        return isModStyleMode(raw) ? raw : null;
    } catch {
        return null;
    }
};

/** 写一次；写不进去就静默放弃（配额/私密模式不是错误，只是没有记忆）。 */
const writeRememberedModStyle = (mode: ModStyleMode | null): void => {
    const store = storage();
    if (!store) return;
    try {
        if (mode === null) store.removeItem(MOD_STYLE_MEMORY_KEY);
        else store.setItem(MOD_STYLE_MEMORY_KEY, mode);
    } catch {
        /* 没有记忆而已 */
    }
};

/**
 * 订阅并恢复记忆。
 *
 * ## 为什么必须在**模块加载**时就调用，而不是挂在一个组件的 `useEffect` 里
 *
 * 第一版挂在 `Stage` 上（那是全岛唯一同时拥有「模组清单」和「当前模组样式」的地方），
 * 实测**记忆根本没写进去**：`Stage` 只在设置窗打开时才挂载，而用户是在播放页里点货架的 ——
 * 等他点完，`subscribe` 还没装上。真机验证时 `localStorage` 始终是 `null`。
 *
 * 所以拆成两段：
 *  - [installModStyleWriter]：**模块加载时**调用一次，只负责「选择一变就写」；
 *  - [restoreRememberedModStyle]：等模组清单到达后再调（清单是异步的），负责恢复。
 *
 * 写的一方不依赖清单，所以它可以在最早的时刻装上；读的一方必须有清单才能真正校验。
 */
let writerInstalled = false;
let restorerInstalled = false;

/** 装上写入订阅。幂等：重复调用不会装两次。 */
export const installModStyleWriter = (): void => {
    if (writerInstalled) return;
    writerInstalled = true;
    /* **不要在这里写一次初始值。**
     *
     * 这个函数在**模块加载**时调用，那时 store 刚创建、`modVisualizerMode` 必定是 `null`。
     * 而 `writeRememberedModStyle(null)` 的语义是「删掉记忆」—— 于是每次开页面都会先把用户
     * 上一次的选择抹掉，之后 `restoreRememberedModStyle` 再读就已经什么都没有了。
     *
     * 这正是「自己添加的歌词样式模组无法记忆」的根因：记忆**永远存不住**。第一版写测试时用的是
     * 「选完立即读 localStorage」，那一步确实有值（订阅已经写入）；但下一次加载一开头就被删了，
     * 所以从用户视角看就是「完全没记住」。
     *
     * 正确做法：这里只装订阅、不写任何值。第一次真正写入发生在用户改变选择时。
     */
    let previous = useSettingsStore.getState().modVisualizerMode;
    useSettingsStore.subscribe(state => {
        const next = state.modVisualizerMode;
        if (next === previous) return;
        previous = next;
        writeRememberedModStyle(next);
    });
};

/**
 * 在**模块加载**时就把「恢复」挂到 bridge 上，不等任何 React 组件挂载。
 *
 * ## 为什么不能只靠 App 里的 `useEffect`
 *
 * 第一版把恢复放在 App 的 `useEffect(() => restore(injectedMods), [injectedMods])` 里。真机验证
 * （真实模组、预置记忆键）结果是：记忆键还在，但 `publishedMode` 仍是内置的 `sonnet`，而且
 * **诊断日志一行都没有** —— 那个 effect 根本没跑到，或者跑到时 `mods` 还是空数组（`useInjectedMods`
 * 的初始值来自 `bridge.getSettings()`，页面加载那一刻通常还没有模组清单）。
 *
 * 所以改成：模块加载时直接订阅 bridge 的 `settings` / `modsReady` 两个事件，**每次事件到达都
 * 试着恢复一次**（`restoreRememberedModStyle` 内部用 `restoredOnce` 保证只成功恢复一次）。
 * 这样与 React 的挂载顺序完全无关。
 *
 * 返回值是取消订阅的函数（测试用；产品里不需要取消）。
 */
export const installModStyleRestorer = (): (() => void) => {
    if (restorerInstalled) return () => undefined;
    restorerInstalled = true;

    /* 诊断锚点：页面里可以直接读 `window.__SPW_FOLIA_MEMORY_PROBE__` 看恢复走到哪一步。
     * 没有它，「记忆没生效」既可能是事件没到、也可能是校验失败，从外部看不出区别。
     * 与 `ShelfLiveView` 的 `data-spw-mod-live` 同一个理由：诊断锚点永久保留。 */
    const probe: Record<string, unknown> = {
        subscribed: false,
        attempts: 0,
        lastMods: -1,
        restored: false,
        remembered: null,
    };
    (window as Window & { __SPW_FOLIA_MEMORY_PROBE__?: unknown }).__SPW_FOLIA_MEMORY_PROBE__ = probe;

    const attempt = (payload: unknown): void => {
        const mods = extractModsFromPayload(payload);
        probe.lastMods = mods === null ? -1 : mods.length;
        if (mods !== null) {
            const before = probe.restored;
            restoreRememberedModStyle(mods);
            probe.restored = readRememberedModStyle() !== null || before === true;
        }
    };

    /* `bridgeOn` 内部会 `getBridge()`；模块加载这一刻 bridge 可能还没建好（`main.tsx` 在
     * `./i18n` 之后立刻调本函数）。拿不到就稍后重试 —— 最多 20 次 × 250 ms = 5 s，够页面起来。 */
    let offs: Array<() => void> = [];
    const subscribe = (): void => {
        probe.attempts = (probe.attempts as number) + 1;
        try {
            offs = [
                /* **`mods` 事件是主路径**：Shim 在 `case 'mods'` 里 `emitLocal('mods', list)` 直接
                 * 把已装清单发出来（`Shim.js:710`）。第一版只订阅了 `settings` 与 `modsReady`，
                 * 而 `mods` 清单**不走 `settings`** —— 探针因此在真实环境里一直显示
                 * `lastMods: -1`（订阅成功、事件永远不到），记忆也就永远恢复不了。
                 *
                 * `settings` 里也可能带 `mods`（另一条注入路径），`modsReady` 是「激活完了」的
                 * 刷新信号，三个都订上，谁先到就用谁。 */
                bridgeOn<unknown>('mods', attempt),
                bridgeOn<unknown>('settings', attempt),
                bridgeOn<unknown>('modsReady', () => attempt(readModsFromGlobal())),
            ];
            probe.subscribed = true;
            probe.remembered = readRememberedModStyle();
            // 订阅成功：立刻用当前全局试一次（热重载 / 二次注入时清单已经在）。
            attempt(readModsFromGlobal());
        } catch {
            if ((probe.attempts as number) < 20) window.setTimeout(subscribe, 250);
        }
    };
    subscribe();

    return () => {
        for (const off of offs) off();
        offs = [];
    };
};

/**
 * 从一份事件 payload 里取 `mods` 数组；取不到返回 null（区别于「空数组」）。
 *
 * 三种形状都见过，必须都认：
 *  1. **数组本身** —— `mods` 事件就是 `emitLocal('mods', list)`（`Shim.js:710`）；
 *  2. `{ mods: [...] }` —— `settings` 事件里模组清单是它的一个成员；
 *  3. `{ settings: { mods: [...] } }` —— 某些注入路径会再包一层。
 */
const extractModsFromPayload = (payload: unknown): unknown[] | null => {
    // 1. 裸数组（`mods` 事件）。
    if (Array.isArray(payload)) return payload;
    const source = payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)
        : null;
    if (!source) return null;
    // 2. `{ mods }`。
    if (Array.isArray(source.mods)) return source.mods;
    // 3. `{ settings: { mods } }`。
    const nested = source.settings;
    if (nested && typeof nested === 'object') {
        const inner = (nested as Record<string, unknown>).mods;
        if (Array.isArray(inner)) return inner;
    }
    return null;
};

/** 读 Shim 维护的模组清单全局（`window.__SPW_FOLIA_MODS__.mods`）。 */
const readModsFromGlobal = (): unknown[] | null => {
    if (typeof window === 'undefined') return null;
    const host = window as Window & { __SPW_FOLIA_MODS__?: { mods?: unknown } };
    const mods = host.__SPW_FOLIA_MODS__?.mods;
    return Array.isArray(mods) ? mods : null;
};

/**
 * 用当前模组清单校验并恢复上次的选择。
 *
 * [mods] 是 `useInjectedMods()` 的结果。**只有模组还装着且启用**时才恢复，否则清掉记忆 ——
 * 用户卸载模组后再装回来，不该莫名其妙跳到旧样式上；而卸载后一直留着一个指向不存在模组的键
 * 也没有意义。
 *
 * ## 「只恢复一次」用模块级标记，不用 `modVisualizerMode === null`
 *
 * 第一版用「当前没选模组」当判据，有两个坑：
 *  1. 用户先在货架上点了**内置**样式（那只改 `visualizerMode`，`modVisualizerMode` 仍是 null），
 *     于是下一次 effect 又把记忆恢复上去 —— 把用户刚做的选择顶掉；
 *  2. 反过来，只要任何代码路径先设过一次 `modVisualizerMode`，恢复就永远不执行。
 *
 * 现在用一个显式的 `restoredOnce` 标记：本次页面生命周期里**只在第一次拿到非空清单时**恢复一次，
 * 之后无论清单怎么刷新都不再动用户的选择。
 */
let restoredOnce = false;

export const restoreRememberedModStyle = (mods: readonly unknown[]): void => {
    /* **空清单不是「模组没了」，是「清单还没到」。**
     *
     * 模组清单由插件经 `settings` 事件异步注入，页面首帧几乎总是空的。第一版在这里按
     * `modIsUsable` 判否就清掉记忆 —— 于是每次开页面都会先把用户的记忆抹掉一次，随后清单到达
     * 时已经没有可恢复的东西了。
     *
     * 所以在清单为空时**什么都不做**，等下一次 effect（清单到位）再判。
     */
    if (!Array.isArray(mods) || mods.length === 0) return;
    if (restoredOnce) return;

    const remembered = readRememberedModStyle();
    if (remembered === null) {
        // 没有记忆：清单已到，这个页面生命周期内不必再试。
        restoredOnce = true;
        return;
    }
    const owner = remembered.split(':')[1] ?? '';
    if (!modIsUsable(owner, mods)) {
        // 清单**非空**且里面没有这个模组（或它被停用）：这才是真的没了，清掉记忆。
        writeRememberedModStyle(null);
        restoredOnce = true;
        return;
    }
    restoredOnce = true;
    /* 恢复用户上次的选择。
     *
     * 直接设，不看 `modVisualizerMode` 是否为空：这一次恢复是**页面加载后对「上次状态」的重建**，
     * 发生在用户有机会做任何选择之前（清单到达即执行）。若用户此后手动选别的样式，
     * `restoredOnce` 已为 true，这里不会再跑，不会顶掉他的选择。 */
    useSettingsStore.getState().setModVisualizerMode(remembered);
};
