/* 模组自动更新的**纯决策逻辑**（无 React / 无 DOM / 无网络 / 无 I/O），门禁脚本直接执行。
 *
 * 职责只有两件：
 *   1. 判定「某个已安装模组 + 某条 catalog 条目」是不是有可更新的新版本，以及能不能自动更新；
 *   2. 从一份已装清单里挑出本轮自动更新的动作（跳过本页面会话里已经试过的目标）。
 * 下载、SHA-256 校验、解包、原子替换、保留启用状态仍然是插件 `FoliaModStore.install` 的事；
 * 页面只发既有的 `modAction({action:'install'})`，本模块不碰任何 I/O。
 *
 * ## 版本判定
 * 比较函数在 `modVersions.ts`（与 catalog 的 Folia 区间判定共用同一份）。这里额外两条保守规则：
 *   - **任一边版本号缺失/不可解析 → 不算有更新**。上游的 compare 把不可解析的排在最底；若直接套用，
 *     `installed='unknown'` 会把任意可解析的市场版本判成「更新」并触发自动替换 —— 这不能接受。
 *   - **严格大于才算**：`compareModVersions(market, installed) > 0`，相等/更旧都不动。
 *
 * ## 自动更新策略（与「安装」的口径差别，改之前先读）
 * 「安装」对 Folia 区间不匹配的条目是**提示但不拦截**（用户点了才装，自己承担）。自动更新没有逐次
 * 确认这一步，所以更保守：
 *   - catalog 条目的 `folia` 区间**明确拒绝**内嵌版本（`isFoliaRangeCompatible === false`）→ **不自动更新**，
 *     只在卡片上标「可更新」并给手动「更新」按钮（与安装同样提示、同样由用户决定）。这样不会把一个
 *     当前能用的旧版静默换成一个声明不支持本体内嵌版本的版本。
 *   - 条目声明了区间、但内嵌版本读不出来（`null`：市场小窗的 `/mod-host.json` 还没回来或读取失败）→
 *     也**不自动更新**（无法判断就不静默替换）。面板会等内嵌版本有结论（读到，或确认读不到）再跑自动更新。
 *   - 没有声明区间、或区间接受内嵌版本 → 可自动更新。
 *   - `canInstall !== true`（缺 url / sha256 / fileName 任意一项）→ 永远不是候选：没有校验值就不下载。
 *   - 只更新**已安装**的模组；未安装的 catalog 条目不会因为出现在清单里而被自动安装。
 *   - 已安装但市场里没有同 id 条目的不更新（手工导入的模组不受影响）。
 *
 * ## 会话级去重
 * `updateTargetKey` 把「同一个模组 + 同一个目标版本 + 同一个下载 sha256」编码成一个键。面板在每次
 * 发起更新（无论自动还是手动）时把它记进页面会话级的 Set；`planAutoModUpdates` 跳过已记录的目标。
 * 于是：失败/超时不会自动重试成循环；用户点「重试更新」是显式动作，不受此限；catalog 后来变成
 * 另一个目标（新版本号或新 sha）则算新目标，可以自动尝试。
 */
import type { ModCatalogEntry } from './modCatalog';
import { compareModVersions, isFoliaRangeCompatible, isParseableModVersion } from './modVersions';

/** 已装模组参与更新判定所需的最小形状（`InjectedMod` 结构上满足它）。 */
export interface InstalledModVersion {
    id: string;
    version: string;
}

/** 一条「已安装 → 市场有更新」的候选。 */
export interface ModUpdateCandidate {
    /** 模组 id（= catalog 条目 id = 已装模组 id）。 */
    id: string;
    /** 已安装版本（原样，仅展示/诊断）。 */
    installedVersion: string;
    /** catalog 上的目标版本（原样，仅展示/诊断）。 */
    version: string;
    /** 会话去重键，见 [updateTargetKey]。 */
    targetKey: string;
    /** 目标 catalog 条目（`canInstall` 已确认为 true，下载字段齐全）。 */
    entry: ModCatalogEntry;
    /** true：满足自动更新条件；false：只给手动「更新」按钮。 */
    auto: boolean;
    /** 不自动更新的原因；`auto === true` 时为 null。 */
    manualReason: 'incompatible' | 'unknown-host' | null;
}

/** 会话级去重键：模组 id + 目标版本 + 目标下载 sha256。 */
export const updateTargetKey = (entry: Pick<ModCatalogEntry, 'id' | 'version' | 'downloadSha256'>): string =>
    `${entry.id}@${entry.version}#${entry.downloadSha256 ?? ''}`;

/**
 * 解析「这个已安装版本 + 这条 catalog 条目」是否有可更新版本。
 *
 * 返回 null 表示没有更新（或信息不足，保守地不更新）。不检查条目分类 —— 调用方只传本市场实际
 * 展示/支持的条目（`isSupportedCategory` 过滤后的那份），与安装入口同一口径；已装清单的匹配按 id
 * 在调用方完成（本函数只读两个对象的版本字段）。
 */
export const resolveModUpdate = (
    installed: Pick<InstalledModVersion, 'version'> | null | undefined,
    entry: ModCatalogEntry | null | undefined,
    embeddedFolia: string | null,
): ModUpdateCandidate | null => {
    if (!installed || !entry) return null;
    if (entry.canInstall !== true || !entry.downloadUrl || !entry.downloadSha256 || !entry.downloadFileName) return null;
    if (!isParseableModVersion(installed.version) || !isParseableModVersion(entry.version)) return null;
    if (compareModVersions(entry.version, installed.version) <= 0) return null;

    const range = entry.foliaRange;
    let auto = true;
    let manualReason: ModUpdateCandidate['manualReason'] = null;
    if (range !== null && range.trim() !== '') {
        const compatible = isFoliaRangeCompatible(range, embeddedFolia);
        if (compatible === false) {
            auto = false;
            manualReason = 'incompatible';
        } else if (compatible === null) {
            auto = false;
            manualReason = 'unknown-host';
        }
    }
    return {
        id: entry.id,
        installedVersion: installed.version,
        version: entry.version,
        targetKey: updateTargetKey(entry),
        entry,
        auto,
        manualReason,
    };
};

/**
 * 本轮可自动更新的条目（按已装清单顺序稳定返回）。
 *
 * @param installed     已装模组（注入成员 `mods`）
 * @param entries       catalog 条目（与界面同一份已过滤条目）
 * @param embeddedFolia 内嵌 Folia 版本；null = 不知道（声明了区间的条目不会被自动更新）
 * @param attempted     本次页面会话里已经发起过的 `updateTargetKey`
 */
export const planAutoModUpdates = (
    installed: readonly InstalledModVersion[],
    entries: readonly ModCatalogEntry[],
    embeddedFolia: string | null,
    attempted: ReadonlySet<string>,
): ModUpdateCandidate[] => {
    if (installed.length === 0 || entries.length === 0) return [];
    const byId = new Map<string, ModCatalogEntry>();
    for (const entry of entries) {
        // 同一个 id 重复出现时保留第一条（catalog 解析器已经去过重；直接调用本函数的调用方也照此口径）。
        if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
    const out: ModUpdateCandidate[] = [];
    const seen = new Set<string>();
    for (const mod of installed) {
        if (seen.has(mod.id)) continue;
        seen.add(mod.id);
        const entry = byId.get(mod.id);
        if (!entry) continue;
        const candidate = resolveModUpdate(mod, entry, embeddedFolia);
        if (!candidate || !candidate.auto) continue;
        if (attempted.has(candidate.targetKey)) continue;
        out.push(candidate);
    }
    return out;
};

/**
 * 已装版本是否已经追上（或超过）某个更新目标版本 —— 面板判断「这次更新是否成功」的唯一判据。
 *
 * 两边都必须可解析：不可解析的版本永远不算「已追上新版」，否则一次失败的更新会被误判成成功
 * （上游的 compare 会把不可解析的排在最底/最顶，不能直接拿来当成功判据）。
 */
export const isUpdateApplied = (
    installedVersion: string | null | undefined,
    targetVersion: string | null | undefined,
): boolean => {
    if (!isParseableModVersion(installedVersion) || !isParseableModVersion(targetVersion)) return false;
    return compareModVersions(installedVersion, targetVersion) >= 0;
};

/** 任何带 `has(id)` 的东西（`Set` / `Map`）都可以当「id 集合」查。 */
export interface IdLookup {
    has(id: string): boolean;
}

/**
 * 已装清单变化时，某条安装/更新进度是否还应该保留。
 *
 *   - 全新安装：进度只在「id 还没出现在已装清单里」时有意义；一旦出现就收尾清掉。
 *   - 更新：模组**本来就在已装清单里**，所以不能按「在清单里就清」处理 —— 否则进度条一出现
 *     （甚至还没出现）就被抹掉。更新中的进度要保留到动作收尾（成功/失败/超时）显式清掉。
 *
 * 面板把这条规则单独放在这里，是因为它是自动更新 UI 最容易回退的断点，必须被纯函数测试钉住。
 */
export const shouldKeepProgress = (
    modId: string,
    installedIds: IdLookup,
    updatingIds: IdLookup,
): boolean => !installedIds.has(modId) || updatingIds.has(modId);
