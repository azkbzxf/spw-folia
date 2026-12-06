/* 歌词样式的「首帧缓存」：**一个**同步可读的值，和设置树里的 `styleId` 是同一件事。
 *
 * ## 为什么需要它
 *
 * 页面第一帧渲染时，设置树还没到 —— 插件把 `settings` 交给宿主、宿主再 `PostToPage`，
 * 这一圈必然是异步的（`bridge.subscribeSettingsRoundTrip` 在 App 的 effect 里才接上）。
 * 没有缓存的话，首帧只能画 store 的默认值（`sonnet`），用户看到的是「先闪一下自带样式，
 * 过一下才变成我上次选的」。
 *
 * ## 为什么它**不是**第二份真相
 *
 * 它存的字符串与 `SettingsSnapshot.styleId` **逐字相同**，写入方只有 store 的订阅
 * （`model/styleMemory.ts` 的 `installStyleMemory`），读取方只有 store 的初始值。
 * 模组样式的记忆以前是另一套（`spw-folia.modStyle.v1` + `modVisualizerMode` 字段），
 * 那是真的两份真相：设置树里存的是内置样式，记忆里存的是模组样式，两边可以互相矛盾。
 * 现在只有一份：`visualizerMode` 就是「正在画的样式」，它可以是一个 `mod:` 串。
 *
 * ## 旧键的一次性迁移
 *
 * `spw-folia.modStyle.v1` 是上一版「模组样式记忆」的键。升级上来的用户如果最后一次选的是
 * 模组样式，新缓存还不存在 —— 这里把它搬过来（然后删掉旧键），否则升级会丢一次记忆。
 * 迁移只做「读」，不参与任何运行时判断。
 */

/**
 * 当前样式缓存。**不要改名**：改了等于把用户已有的记忆清空一次。
 * 带 schema 版本后缀是仓库的习惯（见 `useModCatalog` 的 `CATALOG_STORAGE_KEY`）。
 */
export const STYLE_CACHE_KEY = 'spw-folia.styleId.v1';

/** 上一版「模组样式记忆」的键，只用于一次性迁移（见文件头）。 */
const LEGACY_MOD_MEMORY_KEY = 'spw-folia.modStyle.v1';

/** 一个 mode 字符串的长度上限。`mod:<modId>:<vizId>` 正常是几十字节；超长多半是坏数据。 */
const MAX_MODE_LENGTH = 200;

const storage = (): Storage | null => {
    try {
        return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
        // 私密模式 / 策略禁用：访问器本身抛。
        return null;
    }
};

/**
 * 本次页面生命周期里，首帧缓存是不是从旧键迁移来的。
 *
 * 迁移来的值必须当成**用户已有的选择**：设置树里还是旧的内置 `styleId`（旧版从不持久化模组
 * 样式），如果让它在加载时覆盖迁移值，升级用户会永远看不到自己上次选的模组样式 —— 每次开窗
 * 都是「缓存写对了、又被设置树盖回去」。`settings.ts` 用这个标记决定「远端 styleId 是否生效」，
 * `styleMemory.ts` 用它补一次持久化，把迁移值写回设置树。
 */
let migratedFromLegacy = false;

/** 上次 [readStyleCache] 是否动用了旧键。只读，不改变任何状态。 */
export const styleCacheWasMigrated = (): boolean => migratedFromLegacy;

const usableMode = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= MAX_MODE_LENGTH;

/**
 * 读回首帧要用的 mode；没有、坏了、形状不对都返回 `null`（绝不抛）。
 *
 * 旧键迁移放在这里而不是单独一个「安装」步骤：它必须发生在 store 创建之前，
 * 而 store 的初始值就是这个函数的结果。
 */
export const readStyleCache = (): string | null => {
    const store = storage();
    if (!store) return null;
    try {
        const raw = store.getItem(STYLE_CACHE_KEY);
        if (usableMode(raw)) return raw;
        const legacy = store.getItem(LEGACY_MOD_MEMORY_KEY);
        if (usableMode(legacy)) {
            store.setItem(STYLE_CACHE_KEY, legacy);
            store.removeItem(LEGACY_MOD_MEMORY_KEY);
            migratedFromLegacy = true;
            return legacy;
        }
        return null;
    } catch {
        return null;
    }
};

/** 写一次；写不进去就静默放弃（配额/私密模式不是错误，只是没有首帧缓存）。 */
export const writeStyleCache = (mode: string): void => {
    if (!usableMode(mode)) return;
    const store = storage();
    if (!store) return;
    try {
        store.setItem(STYLE_CACHE_KEY, mode);
    } catch {
        /* 没有缓存而已 */
    }
};
