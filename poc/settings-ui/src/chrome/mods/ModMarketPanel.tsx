/* issue #23 · 模组市场（设置岛里的**平级模态**，不是第 5 个 tab）。
 *
 * ## 为什么是平级模态
 *
 * 上游 `VisPlaygroundSettingsPanel` 的 tab 集合是闭集，而且 `vite.config.ts` 的 SETTINGS_SURGERY
 * 正在**把 `global` 拿掉** —— 往那个面板上加 tab 会同时踩上游结构与构建期改写两处。所以照
 * `FontPickerModal` 的形状：`App.tsx` 持 `open` 状态，本组件自己画遮罩 + 自建窗口。
 *
 * ## 界面：逐项对齐上游 0.8.2 的模组窗口（`src/mods/market/`）
 *
 * 不是「看起来像」，是照抄它的布局常量与类名。对照表（左边是本文件，右边是上游出处）：
 *
 * | 这里 | 上游 |
 * |---|---|
 * | `grid-cols-[minmax(300px,36%)_minmax(0,1fr)]` | `ModsWorkbench.tsx` 的 `fill` 分支 |
 * | 左列 `border-r` + `p-2` | 同上 |
 * | 右列 `px-7 py-5` | 同上 |
 * | `WIDE_MIN_PX = 600` | `ModsWorkbench.tsx:38` |
 * | 搜索行 `h-8 rounded-lg bg-[var(--st-fill)] px-2.5` + `focus-within` 光圈 | `ModsSidebar.tsx:147` |
 * | 分组头 `text-[11px] font-semibold uppercase`、`ChevronRight rotate-90`、计数为圆角徽章 | `ModsSidebar.tsx` 的 section 标题 |
 * | 条目 `gap-3 rounded-lg px-2.5 py-2`、图标 38、名字 13px、描述 11.5px、作者 11px | `ModListEntry.tsx` |
 * | 详情头 图标 64、标题 17px、元信息 12px、标签页用 kit 的 `Tabs` | `ModDetailPane.tsx:165-256` |
 * | 主按钮用 kit 的 `Button`（`h-8 rounded-lg`，accent 上色） | `ModDetailPane.tsx` 的 `primary` |
 *
 * **为什么主题变量而不是写死颜色**：上游这些控件全部吃 `--st-*`（`--st-fill` / `--st-t1` /
 * `--st-accent` …），它们在设置岛里由上游自己的主题层提供。写死 `zinc-400` 这类颜色在换了观感
 * 之后就会和周围对不上。所以这里一律用 `var(--st-*)`，与上游同一套。
 *
 * **为什么不直接 import 上游的 `ModsWorkbench`**：它依赖 `useModsStore` / `useModMarketStore`，
 * 而那两个 store 走 `src/mods/ipc.ts` 的 45 个 `window.electron.mods.*` 调用，背后是**主进程**
 * 语义（签名校验、原生确认框、RPC/storage/secrets）。本插件的安装/卸载/enable 全在 Kotlin 插件里，
 * 经 postMessage 往返。照形复用 UI、不接假 IPC，代价最小，也不会让人误以为这里做了签名校验。
 *
 * ## 层级（铁律，别改错方向）
 *
 * 岛的容器 z-index 是 **100**，必须 **< 200**（`docs/lessons.md` §4.1：Folia 把下拉菜单/Sheet/
 * Tooltip `createPortal` 到 `document.body`，是岛的**兄弟节点**，岛高于 200 就会压住它们）。
 * ⇒ 本模态用岛内部那组 `214748xxxx`：`MODAL_Z_INDEX = 2147483200`。
 *
 * ## 数据通道（单写者）
 *
 * - 读：`useInjectedMods()`（注入成员 `mods`，插件拥有）+ 页面自己 fetch 的 `catalog.json`；
 * - 写：`modAction({action:'install'|'uninstall'|'setEnabled'|'openFolder', …})`，平铺信封；
 * - 结果回流：插件推新的设置树 → `settings` 事件 → 市场页自动刷新。**页面不维护第二份清单真相。**
 *
 * ## 联网纪律
 *
 * 只请求 `catalog.json`（有 CORS）。**不 fetch 模组 zip**（无 CORS），下载由插件做。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
    AlertTriangle,
    ArrowLeft,
    Bug,
    Check,
    ChevronLeft,
    ChevronRight,
    Code2,
    Download,
    ExternalLink,
    FlaskConical,
    FolderOpen,
    Info,
    Loader2,
    MoreHorizontal,
    RefreshCw,
    Search,
    Store,
    Trash2,
    X,
} from 'lucide-react';
import { Button, Tabs } from '@/components/modal/settings/kit';
import { settingsTokens } from '@/components/modal/settings/kit/kitTheme';
import { bridgeOn, FEEDBACK_ISSUE_URL, modAction, newModActionId, openExternalUrl, openModsFolder, type ModProgressMessage } from '~/bridge';
import { useInjectedMods, type InjectedMod } from '~/model/useInjectedMods';
import {
    embeddedFoliaVersion,
    formatBytes,
    isFoliaCompatible,
    isSupportedCategory,
    loadEmbeddedFoliaVersion,
    modMarketEntryUrl,
    sortCatalog,
    type ModCatalogCategory,
    type ModCatalogEntry,
    type ModSortOrder,
} from './modCatalog';
import {
    isUpdateApplied,
    planAutoModUpdates,
    resolveModUpdate,
    shouldKeepProgress,
    updateTargetKey,
    type ModUpdateCandidate,
} from './modUpdates';
import { useModCatalog, type CatalogState } from './useModCatalog';

/** 模态层级：在 StudioWindow（z-140）与设置浮层容器（2147483000）之上，但仍在岛内部。 */
const MODAL_Z_INDEX = 2147483200;

/** 双栏的宽度门槛 —— 与上游 `ModsWorkbench.WIDE_MIN_PX` 同值。 */
const WIDE_MIN_PX = 600;

/** 详情页的标签页。上游还有「设置」「运行状态」，本插件没有对应物（见文件头）。 */
type DetailTab = 'readme' | 'permissions' | 'version';

/** 一次模组动作的类别。两种都走既有的 `modAction({action:'install'})`（下载 → 校验 → 原子替换）。 */
type ModFlow = 'install' | 'update';

/** 一次在途动作（只活在当前页面会话的 ref 表里，不落盘）。 */
interface ActiveModAction {
    actionId: string;
    modId: string;
    flow: ModFlow;
    /** 通知里用的展示名。 */
    name: string;
    /** 目标版本（catalog 的版本）；更新收尾时用它判断已装清单有没有追上。 */
    targetVersion: string;
    /** 更新的会话去重键（`id@version#sha`）；全新安装为 null。 */
    targetKey: string | null;
    /** 是否由自动更新发起（只影响提示文案）。 */
    automatic: boolean;
    /** 已收到插件的 `done`，正在等重推的已装清单确认结果。 */
    settling: boolean;
    /** 整个动作的兜底计时器（每次进度续期；到点仍没结束按失败收尾）。 */
    deadline: number | null;
    /** 收到 `done` 后等清单刷新的短计时器。 */
    settleTimer: number | null;
    /** 最后一次有动静（派发 / 进度 / done）的时刻。插件安装 worker 是串行的，用来分辨「在排队」与「卡死」。 */
    lastActivity: number;
}

/** 更新失败的会话标记：只对「同一目标」的候选显示；版本追上或 catalog 换目标后自然失效。 */
interface UpdateFailure {
    targetKey: string;
    version: string;
}

/** 整个动作（含慢速下载）的兜底：只要还有进度就不断续期。 */
const ACTION_TIMEOUT_MS = 90_000;

/**
 * 收到 `done` 之后等插件重推已装清单的窗口。
 *
 * `done` 在成功与失败时都会发（`FoliaPlugin.reportInstall`），而且**先于** `pushMods` 到达；
 * 所以 `done` 不能直接当成功或失败，要等清单这一拍。真实耗时是消息往返的几十毫秒，6 秒是给
 * 慢机器/大目录扫描留的余量；超时还没有新版本就是失败（显示重试，不自动循环）。
 */
const SETTLE_TIMEOUT_MS = 6_000;

export interface ModMarketPanelProps {
    open: boolean;
    onClose: () => void;
    /** 市场专用小窗（`mod-market.html?market=1`）：铺满窗口、不要模态遮罩。 */
    standalone?: boolean;
}

/** 左侧列表里的一个条目：已安装的模组，或市场里的某个模组（同一个 id 会合成一条）。 */
interface Listing {
    id: string;
    name: string;
    version: string;
    author: string;
    description: string;
    installed: InjectedMod | null;
    market: ModCatalogEntry | null;
    category: string | null;
    previewUrl: string | null;
}

/**
 * 模组文件的虚拟主机基址，从 Shim 的全局读（与 `model/modStyles.ts` 同源）。
 * 读不到返回 null：dev.html 或模组运行时没起来的页面。
 */
const modsBaseUrl = (): string | null => {
    if (typeof window === 'undefined') return null;
    const host = window as Window & { __SPW_FOLIA_MODS__?: { host?: { modsBase?: unknown } } };
    const value = host.__SPW_FOLIA_MODS__?.host?.modsBase;
    return typeof value === 'string' && value !== '' ? value : null;
};

/**
 * 「已装清单」+「市场清单」按 id 合成一份（上游 `buildModViewItems` 的同形简化）。
 *
 * 已装的在前、市场的在后；同一 id 两边都有时以已装为准（版本取已装的）。**已装但市场里没有的
 * 也必须出现** —— 那是用户手上真实存在的东西，不能被 market 的缺席抹掉。
 */
const buildListings = (
    mods: readonly InjectedMod[],
    entries: readonly ModCatalogEntry[],
    previewOf: (modId: string) => string | null,
): Listing[] => {
    const byId = new Map<string, Listing>();
    for (const mod of mods) {
        byId.set(mod.id, {
            id: mod.id,
            name: mod.name || mod.id,
            version: mod.version,
            author: mod.author ?? '',
            description: '',
            installed: mod,
            market: null,
            category: null,
            previewUrl: previewOf(mod.id),
        });
    }
    for (const entry of entries) {
        const existing = byId.get(entry.id);
        if (existing) {
            existing.market = entry;
            existing.category = entry.category;
            if (existing.previewUrl === null) existing.previewUrl = entry.previewUrl;
            continue;
        }
        byId.set(entry.id, {
            id: entry.id,
            name: entry.name || entry.id,
            version: entry.version,
            author: entry.author,
            description: entry.description,
            installed: null,
            market: entry,
            category: entry.category,
            previewUrl: entry.previewUrl,
        });
    }
    return [...byId.values()];
};

interface Group {
    key: string;
    title: string;
    items: Listing[];
}

export const ModMarketPanel: React.FC<ModMarketPanelProps> = ({ open, onClose, standalone = false }) => {
    const { t, i18n } = useTranslation();
    const mods = useInjectedMods();
    const catalogState = useModCatalog(open);

    const [query, setQuery] = useState('');
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [narrowDetail, setNarrowDetail] = useState(false);
    const [progress, setProgress] = useState<Record<string, ModProgressMessage>>({});
    /* 正在进行的动作，按 modId 记类别：`install` = 全新安装，`update` = 已装模组的更新。
     * 两者共用同一条 modAction 通道，但收尾条件不同（见 resolveAction / 已装清单 effect）。 */
    const [pending, setPending] = useState<Record<string, ModFlow>>({});
    const [notice, setNotice] = useState<string | null>(null);
    /* 更新失败的会话标记：modId → 失败的「目标」（去重键 + 版本）。只对仍存在且目标相同的
     * 「可更新」候选显示；catalog 换成新目标或已装版本追上后自然失效。 */
    const [updateFailures, setUpdateFailures] = useState<Record<string, UpdateFailure>>({});
    const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
    const [wide, setWide] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth >= WIDE_MIN_PX));
    /* 排序：默认「推荐」= catalog 原序（官网的推荐顺序就是维护者排好的那份，见 modCatalog.sortCatalog）。
     * 只影响列表呈现，不影响分组归属 —— 分组仍按 categories 顺序，组内才按这里排。 */
    const [sortOrder, setSortOrder] = useState<ModSortOrder>('recommended');
    /* 批量选择模式：开启后每行左侧出现复选框，标题栏出现批量动作。
     * 关闭时**清空选择** —— 留着看不见的选中项，下次进多选会莫名其妙地带上一堆。 */
    const [selecting, setSelecting] = useState(false);
    const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
    /** 批量操作的进度（`done`/`total`），非 null 时禁止再点批量按钮。 */
    const [batch, setBatch] = useState<{ kind: 'install' | 'uninstall'; done: number; total: number } | null>(null);

    /* 在途动作表（key = actionId）。同一时刻可能有多个：自动更新若干个 + 用户手动安装/批量安装。
     * 进度事件靠 actionId 认领 —— 旧的单一 `pendingActionId` 只能容纳一个，第二条动作的进度会被丢掉。 */
    const activeActions = useRef<Map<string, ActiveModAction>>(new Map());
    /* 页面会话级去重（只在内存里）：已经发起过的更新目标（`id@version#sha`）。 */
    const attemptedUpdates = useRef<Set<string>>(new Set());
    const noticeTimer = useRef<number | null>(null);
    /* `t` 的 ref 镜像：bridge 回调/计时器里读最新语言，而不必把回调放进依赖里反复重订阅。 */
    const translateRef = useRef(t);
    translateRef.current = t;
    /* `installedById` 的 ref 镜像：计时器与进度回调要读**最新**的已装清单，而闭包里的是旧的。 */
    const installedByIdRef = useRef<Map<string, InjectedMod>>(new Map());

    const installedById = useMemo(() => {
        const map = new Map<string, InjectedMod>();
        for (const mod of mods) map.set(mod.id, mod);
        return map;
    }, [mods]);
    installedByIdRef.current = installedById;

    /* 内嵌的 Folia 版本：市场小窗不跑模组激活器，拿不到全局，只能自己取一次 `/mod-host.json`。
     * 取到后要触发重画，否则兼容判断会一直停在「不知道」。
     * `embeddedResolved` 把「还不知道」与「确认读不到」分开：自动更新必须等前者结束，不能拿一个
     * 尚未回来的版本号去猜兼容性（首帧磁盘缓存比 `/mod-host.json` 先到是常态）。 */
    const [embeddedFolia, setEmbeddedFolia] = useState<string | null>(() => embeddedFoliaVersion());
    const [embeddedResolved, setEmbeddedResolved] = useState<boolean>(() => embeddedFoliaVersion() !== null);
    useEffect(() => {
        if (embeddedResolved) return undefined;
        let alive = true;
        void loadEmbeddedFoliaVersion().then(version => {
            if (!alive) return;
            if (version !== null) setEmbeddedFolia(version);
            setEmbeddedResolved(true);
        });
        return () => {
            alive = false;
        };
    }, [embeddedResolved]);

    useEffect(() => {
        if (typeof window === 'undefined') return undefined;
        const onResize = (): void => setWide(window.innerWidth >= WIDE_MIN_PX);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);

    const showNotice = useCallback((text: string) => {
        setNotice(text);
        if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
        noticeTimer.current = window.setTimeout(() => setNotice(null), 4000);
    }, []);

    /** 停掉一个动作的两个计时器（兜底超时 + `done` 后的清单确认窗口）。 */
    const clearActionTimers = useCallback((action: ActiveModAction) => {
        if (action.deadline !== null) {
            window.clearTimeout(action.deadline);
            action.deadline = null;
        }
        if (action.settleTimer !== null) {
            window.clearTimeout(action.settleTimer);
            action.settleTimer = null;
        }
    }, []);

    /**
     * 收尾一个在途动作（幂等：只认仍登记在 `activeActions` 里的那一个）。
     *
     * 进度条与忙碌态的清理只走这里。**不能按「modId 在已装清单里」一刀切**：更新时模组本来就已
     * 安装，那样进度条会在第一条进度到达前就被抹掉（旧 effect 的 bug）。更新的成功判据是已装
     * 版本追上目标版本；失败/超时则留下会话级失败标记并提示，由用户决定何时重试。
     */
    const resolveAction = useCallback((action: ActiveModAction, outcome: 'success' | 'failed') => {
        if (activeActions.current.get(action.actionId) !== action) return;
        clearActionTimers(action);
        activeActions.current.delete(action.actionId);
        setPending(current => {
            if (!(action.modId in current)) return current;
            const next = { ...current };
            delete next[action.modId];
            return next;
        });
        setProgress(current => {
            if (!(action.modId in current)) return current;
            const next = { ...current };
            delete next[action.modId];
            return next;
        });
        if (action.flow === 'update') {
            if (outcome === 'failed') {
                if (action.targetKey !== null) {
                    const targetKey = action.targetKey;
                    setUpdateFailures(current => ({
                        ...current,
                        [action.modId]: { targetKey, version: action.targetVersion },
                    }));
                }
                showNotice(translateRef.current(
                    action.automatic ? 'options.modMarketAutoUpdateFailed' : 'options.modMarketUpdateFailedNotice',
                    { name: action.name },
                ));
            } else {
                setUpdateFailures(current => {
                    if (!(action.modId in current)) return current;
                    const next = { ...current };
                    delete next[action.modId];
                    return next;
                });
                showNotice(translateRef.current(
                    action.automatic ? 'options.modMarketAutoUpdated' : 'options.modMarketUpdateDone',
                    { name: action.name, version: action.targetVersion },
                ));
            }
        } else if (outcome === 'failed') {
            showNotice(translateRef.current('options.modMarketInstallFailed', { name: action.name }));
        }
    }, [clearActionTimers, showNotice]);

    /**
     * 给动作续上兜底超时：每次进度都往后推，下载再慢只要还在报进度就不会被误判。
     *
     * 插件侧的 `modActions` 是**串行** worker：自动更新一次派发多个时，后面的动作会排在前面那个后面，
     * 排队期间收不到任何进度。到点时若还有别的动作比本动作「更晚有动静」，说明 worker 大概率正在处理
     * 它 —— 再等一个窗口而不是把排队误判成失败。每个动作的 `lastActivity` 只会被自己的进度刷新，
     * 所以一批都卡死时最晚有动静的那个先到点失败并退出，其余动作随后逐个到点，不会无限互等。
     */
    const armDeadline = useCallback((action: ActiveModAction, ms: number) => {
        if (action.deadline !== null) window.clearTimeout(action.deadline);
        const tick = (): void => {
            action.deadline = null;
            let queueBehind: ActiveModAction | null = null;
            for (const other of activeActions.current.values()) {
                if (other !== action && other.lastActivity > action.lastActivity) {
                    queueBehind = other;
                    break;
                }
            }
            if (queueBehind !== null) {
                action.deadline = window.setTimeout(tick, ms);
                return;
            }
            const installed = installedByIdRef.current.get(action.modId);
            const satisfied = action.flow === 'install'
                ? installed !== undefined
                : isUpdateApplied(installed?.version, action.targetVersion);
            resolveAction(action, satisfied ? 'success' : 'failed');
        };
        action.deadline = window.setTimeout(tick, ms);
    }, [resolveAction]);

    /* 上一次 effect 看到的 `open`：把「开面板重置」限定在 false→true 的跳变上。StrictMode 会重放
     * effect（cleanup 后紧接着再跑一次 setup）；没有这道闸，第二次 setup 会把刚发起的自动更新在途表
     * 清掉，留下一个永远等不到收尾的 pending。 */
    const wasOpen = useRef(false);
    useEffect(() => {
        if (!open) {
            wasOpen.current = false;
            return;
        }
        if (wasOpen.current) return;
        wasOpen.current = true;
        setQuery('');
        setSelectedId(null);
        setNarrowDetail(false);
        setProgress({});
        setNotice(null);
        setPending({});
        setSelecting(false);
        setSelectedIds(new Set());
        setBatch(null);
        /* 面板关着时进度监听是停的：上一轮在途动作收不到进度/清单确认，这里丢掉跟踪并清掉计时器。
         * `attemptedUpdates` 与 `updateFailures` 不清 —— 会话级去重和失败标记跨面板开关保留。 */
        for (const action of activeActions.current.values()) clearActionTimers(action);
        activeActions.current.clear();
        if (noticeTimer.current !== null) {
            window.clearTimeout(noticeTimer.current);
            noticeTimer.current = null;
        }
    }, [open, clearActionTimers]);

    /* 「完成」的判据（都由插件重推已装清单驱动，`done` 只用来进入确认窗口）：
     *   - 全新安装：清单里出现了这个 id；
     *   - 更新：已装版本追上了目标版本（`isUpdateApplied`，见 modUpdates.ts）。
     * 更新不能沿用「在清单里就清进度」：更新的模组本来就一直在清单里。 */
    useEffect(() => {
        for (const action of [...activeActions.current.values()]) {
            const installed = installedById.get(action.modId);
            if (action.flow === 'install') {
                if (installed) resolveAction(action, 'success');
            } else if (installed && isUpdateApplied(installed.version, action.targetVersion)) {
                resolveAction(action, 'success');
            }
        }
        /* 清理残留进度：只清「已安装但不在更新中」的条目；正在更新的模组保留进度直到 resolveAction。 */
        const updating = new Set<string>();
        for (const action of activeActions.current.values()) {
            if (action.flow === 'update') updating.add(action.modId);
        }
        setProgress(current => {
            let changed = false;
            const next: Record<string, ModProgressMessage> = {};
            for (const [modId, value] of Object.entries(current)) {
                if (!shouldKeepProgress(modId, installedById, updating)) {
                    changed = true;
                    continue;
                }
                next[modId] = value;
            }
            return changed ? next : current;
        });
        /* 已装版本已经追上（或被别处卸掉）的失败标记不再有意义。 */
        setUpdateFailures(current => {
            let changed = false;
            const next: Record<string, UpdateFailure> = {};
            for (const [modId, failure] of Object.entries(current)) {
                const installed = installedById.get(modId);
                if (!installed || isUpdateApplied(installed.version, failure.version)) {
                    changed = true;
                    continue;
                }
                next[modId] = failure;
            }
            return changed ? next : current;
        });
    }, [installedById, resolveAction]);

    useEffect(() => {
        if (!open) return undefined;
        const off = bridgeOn<ModProgressMessage>('modProgress', payload => {
            if (!payload || typeof payload !== 'object') return;
            const modId = payload.modId;
            if (!modId) return;
            let action: ActiveModAction | null = null;
            if (payload.actionId) {
                action = activeActions.current.get(payload.actionId) ?? null;
                if (!action) return;   // 不是本面板当前在途的动作（旧会话残留 / 别的窗口）：不认领
            } else {
                // 老插件可能不带 actionId：按 modId 认领当前在途动作。
                for (const candidate of activeActions.current.values()) {
                    if (candidate.modId === modId) {
                        action = candidate;
                        break;
                    }
                }
                if (!action) return;
            }
            if (action.modId !== modId) return;
            if (payload.phase === 'done') {
                setProgress(current => {
                    if (!(modId in current)) return current;
                    const next = { ...current };
                    delete next[modId];
                    return next;
                });
                if (action.settling) return;
                action.settling = true;
                action.lastActivity = Date.now();
                /* `done` 成功与失败都会发，而且先于 `pushMods` 到达 —— 它不是成功信号。
                 * 先看清单是否已经到了；没到就给清单一个短确认窗口，到点还没追上按失败收尾。 */
                const installedNow = installedByIdRef.current.get(modId);
                if (action.flow === 'install' && installedNow) {
                    resolveAction(action, 'success');
                    return;
                }
                if (action.flow === 'update' && isUpdateApplied(installedNow?.version, action.targetVersion)) {
                    resolveAction(action, 'success');
                    return;
                }
                if (action.settleTimer !== null) window.clearTimeout(action.settleTimer);
                action.settleTimer = window.setTimeout(() => {
                    action.settleTimer = null;
                    const installed = installedByIdRef.current.get(modId);
                    const satisfied = action.flow === 'install'
                        ? installed !== undefined
                        : isUpdateApplied(installed?.version, action.targetVersion);
                    resolveAction(action, satisfied ? 'success' : 'failed');
                }, SETTLE_TIMEOUT_MS);
                return;
            }
            action.lastActivity = Date.now();
            setProgress(current => ({ ...current, [modId]: payload }));
            armDeadline(action, ACTION_TIMEOUT_MS);
        });
        return off;
    }, [open, resolveAction, armDeadline]);

    useEffect(() => () => {
        if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
        /* 在途动作表不在卸载 cleanup 里清：StrictMode 重放会跑一次 cleanup 再重跑 setup，清了会把
         * 刚发起的自动更新变成没人认领的孤儿。真实卸载时页面即将销毁，计时器最迟在兜底超时后自行收尾。 */
    }, []);

    const entries = useMemo(() => catalogState.catalog?.entries ?? [], [catalogState.catalog]);
    /* 只显示本插件支持的类目（用户：「只显示支持的歌词样式，其他模组不显示」）。判据见
     * [SUPPORTED_MOD_CATEGORIES]：上游 catalog 自带的 `category`，不是描述文本猜的。 */
    const supported = useMemo(() => entries.filter(isSupportedCategory), [entries]);
    const listings = useMemo(
        () => buildListings(mods, supported, id => {
            const mod = installedById.get(id);
            if (!mod?.previewEntry) return null;
            const base = modsBaseUrl();
            if (base === null) return null;
            const root = base.endsWith('/') ? base : `${base}/`;
            return `${root}${id}/${mod.previewEntry.replace(/^\.?\//, '')}`;
        }),
        [mods, supported, installedById],
    );

    /* 已装模组的「可更新」候选：卡片渲染 / 详情 / 自动更新扫描共用同一份 `resolveModUpdate` 与同一份
     * `supported` 条目（与安装入口同样的可见范围）。手工导入、市场里没有同 id 条目、版本不可比或
     * 缺校验信息的已装模组不在表里 —— 它们不进任何更新流程。 */
    const updatesById = useMemo(() => {
        const entryById = new Map<string, ModCatalogEntry>();
        for (const entry of supported) entryById.set(entry.id, entry);
        const map = new Map<string, ModUpdateCandidate>();
        for (const mod of mods) {
            const entry = entryById.get(mod.id);
            if (!entry) continue;
            const candidate = resolveModUpdate(mod, entry, embeddedFolia);
            if (candidate) map.set(mod.id, candidate);
        }
        return map;
    }, [mods, supported, embeddedFolia]);

    const categoriesById = useMemo(() => {
        const map = new Map<string, ModCatalogCategory>();
        for (const category of catalogState.catalog?.categories ?? []) map.set(category.id, category);
        return map;
    }, [catalogState.catalog]);

    /** 分类名：优先上游给的中英文标签，退回 id。 */
    const categoryLabel = useCallback((id: string | null): string => {
        if (id === null) return '';
        const found = categoriesById.get(id);
        if (!found) return id;
        return i18n.language.startsWith('zh') ? found.label.zh : found.label.en;
    }, [categoriesById, i18n.language]);

    /* 分组：已安装永远第一组（离线时它是唯一还能用的部分），然后按上游 `categories` 的顺序 ——
     * 那是维护者排的，不是字母序。
     *
     * 排序只作用于**组内**：分组是「这是什么类目」，顺序是「组里先看谁」，两件事不能混。
     * 已安装组**不排序** —— 那是用户手上已有的东西，顺序稳定（按清单原序）比「按更新时间」更有用，
     * 否则装一个新模组就可能让列表跳动。 */
    const groups = useMemo<Group[]>(() => {
        const needle = query.trim().toLocaleLowerCase();
        const keep = (item: Listing): boolean => needle === ''
            || item.name.toLocaleLowerCase().includes(needle)
            || item.author.toLocaleLowerCase().includes(needle)
            || item.id.toLocaleLowerCase().includes(needle)
            || item.description.toLocaleLowerCase().includes(needle);
        const installed = listings.filter(item => item.installed !== null && keep(item));
        const others = listings.filter(item => item.installed === null && keep(item));
        const out: Group[] = [];
        if (installed.length > 0) {
            out.push({ key: 'installed', title: t('options.modMarketInstalledSection'), items: installed });
        }
        /* 排序键取自 market 条目（已装项没有 catalog 时间戳，但「已安装」组不排序，所以无影响）。
         * `sortCatalog` 吃 `ModCatalogEntry[]`，而这里要排的是 `Listing` —— 用 id 顺序做映射：
         * 先排一遍 id，再按那个顺序重排 listing，避免为了排序去构造假的 catalog 条目。 */
        const orderOf = (items: Listing[]): Listing[] => {
            if (sortOrder === 'recommended' || items.length < 2) return items;
            const entries = items
                .map(item => item.market)
                .filter((entry): entry is ModCatalogEntry => entry !== null);
            if (entries.length < 2) return items;
            const rank = new Map<string, number>();
            sortCatalog(entries, sortOrder, i18n.language).forEach((entry, index) => rank.set(entry.id, index));
            // 没有 market 条目的（理论上不会出现在非「已安装」组）沉底，保持原相对顺序。
            return [...items].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER));
        };
        const known = (catalogState.catalog?.categories ?? []).map(category => category.id);
        for (const id of known) {
            const items = others.filter(item => item.category === id);
            if (items.length > 0) out.push({ key: `category:${id}`, title: categoryLabel(id), items: orderOf(items) });
        }
        // 认不得分类的归最后一组，不丢。
        const unknown = others.filter(item => item.category === null || !known.includes(item.category));
        if (unknown.length > 0) out.push({ key: 'category:_other', title: t('options.modMarketSectionOther'), items: orderOf(unknown) });
        return out;
    }, [listings, query, catalogState.catalog, categoryLabel, t, sortOrder, i18n.language]);

    const selected = useMemo(
        () => listings.find(item => item.id === selectedId) ?? null,
        [listings, selectedId],
    );

    /**
     * 发一条安装/更新动作（既有的 `modAction({action:'install'})` 通道；下载、SHA-256 校验、原子替换、
     * 保留启用/禁用状态全由插件 `FoliaModStore.install` 完成）。
     *
     * @param flow      `install` = 全新安装；`update` = 已装模组升级（成功判据不同，进度清理也不同）
     * @param automatic 自动更新发起（只影响提示文案）
     * @returns 是否真的发出了动作（校验信息不全 / 同模组已有在途动作 / 无宿主时为 false）
     */
    const onInstall = useCallback((entry: ModCatalogEntry, flow: ModFlow = 'install', automatic = false): boolean => {
        if (!entry.canInstall || !entry.downloadUrl || !entry.downloadSha256 || !entry.downloadFileName) return false;
        // 同一个模组同一时刻只允许一个动作：自动更新、手动更新、批量安装互不重复发。
        for (const running of activeActions.current.values()) {
            if (running.modId === entry.id) return false;
        }
        const actionId = newModActionId();
        const targetKey = flow === 'update' ? updateTargetKey(entry) : null;
        if (targetKey !== null) {
            /* 会话级去重：自动与手动发起都记上 —— 自动更新失败后不会被下一轮 effect 再次触发；
             * 用户点「重试更新」是显式调用 onInstall，不查这个集合。 */
            attemptedUpdates.current.add(targetKey);
            // 新一轮更新开始：清掉该模组旧的失败标记（重试时按钮立刻回到更新中）。
            setUpdateFailures(current => {
                if (!(entry.id in current)) return current;
                const next = { ...current };
                delete next[entry.id];
                return next;
            });
        }
        const action: ActiveModAction = {
            actionId,
            modId: entry.id,
            flow,
            name: entry.name || entry.id,
            targetVersion: entry.version,
            targetKey,
            automatic,
            settling: false,
            deadline: null,
            settleTimer: null,
            lastActivity: Date.now(),
        };
        activeActions.current.set(actionId, action);
        setPending(current => ({ ...current, [entry.id]: flow }));
        setProgress(current => {
            if (!(entry.id in current)) return current;
            const next = { ...current };
            delete next[entry.id];
            return next;
        });
        armDeadline(action, ACTION_TIMEOUT_MS);
        const posted = modAction({
            action: 'install',
            actionId,
            modId: entry.id,
            download: { url: entry.downloadUrl, sha256: entry.downloadSha256, fileName: entry.downloadFileName },
            mod: {
                id: entry.id,
                name: entry.name,
                version: entry.version,
                author: entry.author,
                origin: entry.origin,
                permissions: entry.permissions,
            },
        });
        if (!posted) {
            /* dev.html / 没有宿主：不留一个转 90 秒的空圈，直接按失败收尾（更新会留下可重试的手动按钮）。 */
            resolveAction(action, 'failed');
            return false;
        }
        return true;
    }, [armDeadline, resolveAction]);

    /* 自动更新的一轮：面板打开 + 目录已加载/刷新 + 已装清单 + 内嵌版本有结论时触发。
     *
     * - 依赖里的 `catalogState.catalog` 在缓存命中/每次刷新回来时换新对象；`mods` 在插件重推已装
     *   清单时换新；`pending` 在在途动作开始/结束时换新 —— 覆盖「更新途中 catalog 刷新成更新的
     *   目标，等当前动作收尾后再处理」这条路径。
     * - `embeddedResolved` 把首帧磁盘缓存压住，等 `/mod-host.json` 有结论，避免在不知道内嵌版本时
     *   误判兼容性。
     * - `attemptedUpdates` 是同步写入的 ref：effect 重入（刷新、StrictMode、重开面板）不会重发同一
     *   目标；`planAutoModUpdates` 只从已装 `mods` 出发，未安装条目永远不会被自动安装。
     * - `activeActions` 里正在跑别的动作的模组先跳过；那个动作收尾后 `pending` 变化会再跑一轮。 */
    useEffect(() => {
        if (!open || !embeddedResolved) return;
        if (catalogState.catalog === null) return;
        void pending; // 只作为「在途动作开始/收尾后重跑一轮」的触发器；真正读的是 activeActions.current 与 attemptedUpdates.current。
        const busyMods = new Set<string>();
        for (const action of activeActions.current.values()) busyMods.add(action.modId);
        const candidates = planAutoModUpdates(mods, supported, embeddedFolia, attemptedUpdates.current)
            .filter(candidate => !busyMods.has(candidate.id));
        if (candidates.length === 0) return;
        let started = 0;
        for (const candidate of candidates) {
            if (onInstall(candidate.entry, 'update', true)) started += 1;
        }
        if (started > 0) {
            showNotice(translateRef.current('options.modMarketAutoUpdateStarted', { count: started }));
        }
    }, [open, embeddedResolved, catalogState.catalog, mods, supported, embeddedFolia, pending, onInstall, showNotice]);

    const onOpenSite = useCallback((url: string, host: string) => {
        openExternalUrl(url);
        showNotice(t('options.modMarketSiteOpened', { host }));
    }, [showNotice, t]);

    const onUninstall = useCallback((mod: InjectedMod) => {
        modAction({ action: 'uninstall', modId: mod.id });
    }, []);

    const onToggle = useCallback((mod: InjectedMod) => {
        modAction({ action: 'setEnabled', modId: mod.id, enabled: !mod.enabled });
    }, []);

    /** 批量卸载的二次确认态（WebView2 里没有可用的原生 `confirm`，见 runBatchUninstall）。 */
    const [batchUninstallConfirm, setBatchUninstallConfirm] = useState(false);

    /* ------------------------------------------------------------------ 批量选择 */
    const toggleSelected = useCallback((id: string) => {
        setSelectedIds(current => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }, []);

    /** 当前可见（未折叠、未被搜索过滤掉）的条目 id —— 全选只选看得见的那些。 */
    const visibleIds = useMemo(() => groups.flatMap(group => (folded.has(group.key) ? [] : group.items.map(item => item.id))),
        [groups, folded]);

    const selectAllVisible = useCallback(() => {
        setSelectedIds(new Set(visibleIds));
    }, [visibleIds]);

    const clearSelection = useCallback(() => setSelectedIds(new Set()), []);

    /* 批量动作的「能不能做」与逐条动作的判据**完全一致**（同一份 `canInstall` / `installed`）：
     * 批量入口不该有自己的一套规则，否则会出现「批量里能装、单条不能装」这种说不清的状态。 */
    const selectedListings = useMemo(
        () => listings.filter(item => selectedIds.has(item.id)),
        [listings, selectedIds],
    );
    const installable = useMemo(
        () => selectedListings.filter(item => item.installed === null && item.market?.canInstall === true),
        [selectedListings],
    );
    const uninstallable = useMemo(
        () => selectedListings.filter(item => item.installed !== null),
        [selectedListings],
    );

    /* 批量安装：**串行**逐个发。
     *
     * 为什么不并发：插件侧的安装走同一个串行 worker（`modActions`），并发发出去只会让它们排队，
     * 而界面上的进度却会同时出现几条，用户无法判断「到底在装哪个」。串行至少让 done/total 有意义。
     * 而且每个安装都要下载几十 MB，同时开多个只会互相抢带宽。
     *
     * 完成判据复用单条的那条：**清单里出现该 id**（插件重推设置树），不是 `done`（失败也发 done）。
     * 这里用一个最长 90 s/项的兜底计时器推进，避免某个安装失败后整批卡死。 */
    const runBatchInstall = useCallback(() => {
        if (installable.length === 0) {
            showNotice(t('options.modMarketBatchNothingInstallable'));
            return;
        }
        const queue = installable.map(item => item.market!).filter(Boolean);
        setBatch({ kind: 'install', done: 0, total: queue.length });
        let index = 0;
        const step = (): void => {
            if (index >= queue.length) {
                setBatch(null);
                setSelecting(false);
                setSelectedIds(new Set());
                return;
            }
            const entry = queue[index];
            setBatch({ kind: 'install', done: index, total: queue.length });
            onInstall(entry);
            index += 1;
            /* 下一项等「这个 id 出现在已装清单里」或超时。轮询而不是订阅事件，是因为清单更新
             * 本身就是通过设置树推来的，而那个信号最终也表现为 `installedById` 变化 —— 用 ref
             * 读最新的那份即可，不必再造一条订阅。 */
            const startedAt = Date.now();
            const tick = (): void => {
                const done = installedByIdRef.current.has(entry.id) || Date.now() - startedAt > 90_000;
                if (done) step();
                else window.setTimeout(tick, 500);
            };
            window.setTimeout(tick, 500);
        };
        step();
    }, [installable, onInstall, t, showNotice]);

    const runBatchUninstall = useCallback(() => {
        if (uninstallable.length === 0) {
            showNotice(t('options.modMarketBatchNothingUninstallable'));
            return;
        }
        /* 卸载是**破坏性**的（删本机文件），批量时更要确认。用宿主确认框做不到 —— 页面在 WebView2 里
         * 没有原生对话框，`window.confirm` 在 WebView2 里默认被宿主禁用（`AreDefaultScriptDialogsEnabled`
         * 未开）。所以用页面自己的确认态：把按钮变成「确认卸载 N 项」，再点一次才执行。 */
        if (!batchUninstallConfirm) {
            setBatchUninstallConfirm(true);
            return;
        }
        setBatchUninstallConfirm(false);
        const queue = uninstallable.map(item => item.installed!);
        setBatch({ kind: 'uninstall', done: 0, total: queue.length });
        queue.forEach((mod, index) => {
            // 卸载没有进度回报（插件删完就重推清单），按 300 ms 间隔顺序发出即可。
            window.setTimeout(() => {
                modAction({ action: 'uninstall', modId: mod.id });
                setBatch({ kind: 'uninstall', done: index + 1, total: queue.length });
                if (index + 1 >= queue.length) {
                    window.setTimeout(() => {
                        setBatch(null);
                        setSelecting(false);
                        setSelectedIds(new Set());
                    }, 600);
                }
            }, index * 300);
        });
    }, [uninstallable, batchUninstallConfirm, showNotice, t]);

    if (!open) return null;

    const hostOf = (url: string): string => url.replace(/^https?:\/\//i, '').split('/')[0] ?? url;

    const showList = wide || !narrowDetail;
    const showDetail = wide || narrowDetail;

    const sidebar = (
        <div className="flex min-h-0 flex-col gap-2">
            {/* 搜索行：与上游 `ModsSidebar` 的 label 同形（h-8 / rounded-lg / focus 光圈）。 */}
            <div className="flex items-center gap-1">
                <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-[var(--st-fill)] px-2.5 focus-within:shadow-[0_0_0_1px_var(--st-accent)]">
                    <Search size={13} className="shrink-0 text-[color:var(--st-t3)]" aria-hidden="true" />
                    <input
                        type="search"
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                        placeholder={t('options.modMarketSearch')}
                        aria-label={t('options.modMarketSearch')}
                        data-spw-mod-market-search="true"
                        className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-[color:var(--st-t1)] outline-none placeholder:text-[color:var(--st-t3)]"
                    />
                </label>
            </div>

            {/* 范围说明：列表本身就只剩歌词动画类，用户需要知道「为什么只有这些」。 */}
            <span
                className="px-1 text-[10px] text-[color:var(--st-t3)]"
                data-spw-mod-market-scope="visualizer"
                title={t('options.modMarketScopeNotice')}
            >
                {t('options.modMarketCategorySuffix')}
            </span>

            {/* 排序 + 多选。两项都是**列表的呈现方式**，所以放在列表正上方而不是标题栏：
                标题栏属于「这个窗口」，这里属于「这一列」。
                排序项与市场官网（`MOD_MARKET_HOST`）的「排序」下拉逐字一致（推荐/最近更新/名称），
                数据也是同一份 catalog.json，换个名字会让人以为两边不是一回事。
                **域名只写在 `modCatalog.ts` 一处**（`verify-mod-market.mjs` 静态检查按这个前提工作），
                注释里也用常量名指代。 */}
            <div className="flex items-center gap-1 px-0.5" data-spw-market-toolbar="true">
                <label className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-lg bg-[var(--st-fill)] px-1.5">
                    <span className="shrink-0 text-[10px] text-[color:var(--st-t3)]">{t('options.modMarketSort')}</span>
                    {/* 原生 `<select>` 的**弹出列表**不是 DOM，样式由浏览器按 `color-scheme` 画，
                     * 不受 `--st-*` 令牌影响。本模态固定用深色令牌（`settingsTokens(false)`），
                     * 而 WebView2 默认跟随系统浅色 ⇒ 弹层是白底、选项文字却继承了我们的浅色字，
                     * 于是**白底白字**看不清（真机截图复现）。
                     *
                     * 修法：在这个 select 上显式声明 `colorScheme: 'dark'`，让 Chromium 用深色绘制
                     * 弹层与其中的 option。同时给 option 也写死深底浅字 —— 部分 WebView2 版本会
                     * 忽略 `color-scheme` 对 option 的作用（只认 option 自身的背景/前景），两层保险
                     * 才不会退回白底白字。**不要**改成自绘下拉：那要重做键盘导航与焦点管理，
                     * 为一个三选项的排序控件不值得。 */}
                    <select
                        value={sortOrder}
                        onChange={event => setSortOrder(event.target.value as ModSortOrder)}
                        aria-label={t('options.modMarketSort')}
                        data-spw-market-sort={sortOrder}
                        style={{ colorScheme: 'dark' }}
                        className="h-full min-w-0 flex-1 cursor-pointer bg-transparent text-[11px] text-[color:var(--st-t1)] outline-none"
                    >
                        <option value="recommended" style={{ backgroundColor: '#2b2b30', color: '#f4f4f5' }}>{t('options.modMarketSortRecommended')}</option>
                        <option value="updated" style={{ backgroundColor: '#2b2b30', color: '#f4f4f5' }}>{t('options.modMarketSortUpdated')}</option>
                        <option value="name" style={{ backgroundColor: '#2b2b30', color: '#f4f4f5' }}>{t('options.modMarketSortName')}</option>
                    </select>
                </label>
                <button
                    type="button"
                    onClick={() => {
                        /* 退出多选时清空选择。**不放在 updater 里**：updater 必须是纯函数，
                         * React 严格模式会调两次，在里面 setState 等于每次点击清两次。 */
                        if (selecting) setSelectedIds(new Set());
                        setSelecting(!selecting);
                        setBatchUninstallConfirm(false);
                    }}
                    aria-pressed={selecting}
                    data-spw-market-selecting={selecting ? 'true' : 'false'}
                    className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[11px] transition-colors ${
                        selecting
                            ? 'bg-[var(--st-accent)] text-[color:var(--st-on-accent)]'
                            : 'bg-[var(--st-fill)] text-[color:var(--st-t2)] hover:text-[color:var(--st-t1)]'
                    }`}
                >
                    {selecting ? t('options.modMarketSelectExit') : t('options.modMarketSelect')}
                </button>
            </div>

            {/* 多选工具条：只在多选模式出现。全选只覆盖**看得见的**行（折叠/搜索过滤掉的不选），
                否则用户会选中一堆自己没看见的东西然后批量卸载。 */}
            {selecting ? (
                <div className="flex flex-col gap-1 rounded-lg bg-[var(--st-fill)] px-2 py-1.5" data-spw-market-batch="true">
                    <div className="flex items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-[11px] text-[color:var(--st-t2)]" data-spw-market-selected-count={selectedIds.size}>
                            {t('options.modMarketSelectedCount', { count: selectedIds.size })}
                        </span>
                        <button
                            type="button"
                            onClick={selectAllVisible}
                            className="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] text-[color:var(--st-t3)] hover:text-[color:var(--st-t1)]"
                        >
                            {t('options.modMarketSelectAll')}
                        </button>
                        <button
                            type="button"
                            onClick={clearSelection}
                            className="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] text-[color:var(--st-t3)] hover:text-[color:var(--st-t1)]"
                        >
                            {t('options.modMarketSelectNone')}
                        </button>
                    </div>
                    {batch !== null ? (
                        <span className="text-[10.5px] text-[color:var(--st-t3)]" data-spw-market-batch-progress="true">
                            {batch.kind === 'install'
                                ? t('options.modMarketBatchInstalling', { done: batch.done, total: batch.total })
                                : t('options.modMarketBatchUninstalling', { done: batch.done, total: batch.total })}
                        </span>
                    ) : (
                        <div className="flex flex-wrap items-center gap-1.5">
                            <button
                                type="button"
                                onClick={runBatchInstall}
                                disabled={installable.length === 0}
                                data-spw-market-batch-install={installable.length}
                                className="inline-flex h-6 items-center whitespace-nowrap rounded-md bg-[var(--st-accent)] px-2 text-[11px] font-medium text-[color:var(--st-on-accent)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                                {t('options.modMarketBatchInstall', { count: installable.length })}
                            </button>
                            <button
                                type="button"
                                onClick={runBatchUninstall}
                                disabled={uninstallable.length === 0}
                                data-spw-market-batch-uninstall={uninstallable.length}
                                className={`inline-flex h-6 items-center whitespace-nowrap rounded-md px-2 text-[11px] font-medium transition-opacity disabled:cursor-not-allowed disabled:opacity-40 ${
                                    batchUninstallConfirm
                                        ? 'bg-[var(--st-warn)] text-black'
                                        : 'bg-[var(--st-fill2)] text-[color:var(--st-t1)] hover:opacity-90'
                                }`}
                            >
                                {batchUninstallConfirm
                                    ? t('options.modMarketBatchConfirmUninstall', { count: uninstallable.length })
                                    : t('options.modMarketBatchUninstall', { count: uninstallable.length })}
                            </button>
                        </div>
                    )}
                </div>
            ) : null}

            {catalogState.status === 'loading' ? (
                <CatalogNotice state={catalogState} t={t} onRetry={catalogState.refresh} />
            ) : groups.length === 0 ? (
                <div className="px-2 py-6 text-center text-[12px] text-[color:var(--st-t3)]" data-spw-market-empty="true">
                    {catalogState.status === 'offline' ? t('options.modMarketOffline') : t('options.modMarketNoResults')}
                </div>
            ) : (
                <div className="flex flex-col gap-0.5">
                    {catalogState.status === 'offline' ? <CatalogNotice state={catalogState} t={t} onRetry={catalogState.refresh} /> : null}
                    {groups.map(group => {
                        const isFolded = folded.has(group.key);
                        return (
                            <div key={group.key} className="flex flex-col gap-0.5" data-spw-market-group={group.key}>
                                {/* 分组头：11px 大写、ChevronRight 折起时转向、计数是圆角徽章（上游同形）。 */}
                                <div className="sticky top-0 z-[1] flex items-center gap-1 bg-[var(--st-card)] py-1 pr-1">
                                    <button
                                        type="button"
                                        aria-expanded={!isFolded}
                                        onClick={() => setFolded(current => {
                                            const next = new Set(current);
                                            if (next.has(group.key)) next.delete(group.key);
                                            else next.add(group.key);
                                            return next;
                                        })}
                                        className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-1 py-0.5 text-left text-[11px] font-semibold uppercase tracking-wide text-[color:var(--st-t2)] hover:text-[color:var(--st-t1)]"
                                    >
                                        <ChevronRight size={13} className={`shrink-0 transition-transform ${isFolded ? '' : 'rotate-90'}`} aria-hidden="true" />
                                        <span className="truncate">{group.title}</span>
                                        <span className="shrink-0 rounded-full bg-[var(--st-fill)] px-1.5 text-[10px] font-medium normal-case tracking-normal">
                                            {group.items.length}
                                        </span>
                                    </button>
                                </div>
                                {isFolded ? null : group.items.map(item => {
                                    const update = updatesById.get(item.id) ?? null;
                                    const failure = updateFailures[item.id];
                                    return (
                                        <ModRow
                                            key={item.id}
                                            item={item}
                                            active={item.id === selectedId}
                                            progress={progress[item.id] ?? null}
                                            pending={pending[item.id] !== undefined}
                                            update={update}
                                            updateFailed={update !== null && failure?.targetKey === update.targetKey}
                                            compatible={item.market ? isFoliaCompatible(item.market, embeddedFolia) : null}
                                            t={t}
                                            selecting={selecting}
                                            checked={selectedIds.has(item.id)}
                                            onToggleChecked={() => toggleSelected(item.id)}
                                            onOpen={() => {
                                                setSelectedId(item.id);
                                                setNarrowDetail(true);
                                            }}
                                            onInstall={onInstall}
                                        />
                                    );
                                })}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );

    const selectedUpdate = selected === null ? null : (updatesById.get(selected.id) ?? null);
    const selectedUpdateFailed = selected !== null && selectedUpdate !== null
        && updateFailures[selected.id]?.targetKey === selectedUpdate.targetKey;
    const detail = selected === null ? null : (
        <ModDetail
            item={selected}
            installed={selected.installed}
            market={selected.market}
            categoryLabel={categoryLabel(selected.category)}
            compatible={selected.market ? isFoliaCompatible(selected.market, embeddedFolia) : null}
            progress={progress[selected.id] ?? null}
            pending={pending[selected.id] !== undefined}
            update={selectedUpdate}
            updateFailed={selectedUpdateFailed}
            narrow={!wide}
            hostOf={hostOf}
            t={t}
            onBack={() => {
                setNarrowDetail(false);
                setSelectedId(null);
            }}
            onInstall={onInstall}
            onUninstall={onUninstall}
            onToggle={onToggle}
            onOpenSite={onOpenSite}
        />
    );

    return (
        <div
            className={
                standalone
                    ? 'font-sans fixed inset-0 flex items-stretch justify-center'
                    : 'font-sans fixed inset-0 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm'
            }
            style={{
                zIndex: MODAL_Z_INDEX,
                pointerEvents: 'auto',
                /* `--st-*` 不是全局变量：上游由 `StudioWindow` 在**自己身上**用 inline style 写一份
                 * （`settingsTokens(isDaylight, theme)`），kit 的每个控件都靠它取色。本模态在
                 * StudioWindow 之外（它是岛里的一层），不自己写一份的话 `var(--st-accent)` 全是空值 ——
                 * 实测症状就是「安装」按钮没有背景、分隔线消失。这里照上游的做法补上同一份。 */
                ...settingsTokens(false),
                /* 放在展开**之后**：即使哪天 `settingsTokens` 也开始返回 `colorScheme`，本模态固定
                 * 深色的意图也不该被它覆盖（本模态永远是 `settingsTokens(false)`，见上一行）。
                 *
                 * 它不是装饰：原生控件（`<select>` 的弹出列表、滚动条、未来的 `<input type=date>`）
                 * 由浏览器按这个属性绘制，而 WebView2 默认跟随**系统**外观 —— 系统是浅色时下拉弹层
                 * 会画成白底，与我们的浅色选项文字撞成白底白字（真机截图复现过）。写在这里而不是
                 * 逐个控件上，是为了让以后新增的原生控件默认就是对的。 */
                colorScheme: 'dark',
            }}
            data-spw-mod-market="true"
            data-spw-mod-market-status={catalogState.status}
            data-spw-mod-market-catalog-total={catalogState.catalog?.entries.length ?? 0}
            data-spw-mod-market-standalone={standalone ? 'true' : 'false'}
            data-spw-market-update-count={updatesById.size}
            role="dialog"
            aria-modal="true"
            aria-label={t('options.modMarketTitle')}
            onMouseDown={event => {
                if (!standalone && event.target === event.currentTarget) onClose();
            }}
        >
            {/* 窗口壳：standalone 铺满；岛内是圆角卡片（`--st-card` 是上游设置卡片的底色）。 */}
            <div
                className={
                    standalone
                        ? 'flex h-full w-full flex-col bg-[var(--st-card)] text-[color:var(--st-t1)]'
                        : 'flex h-[min(86vh,760px)] w-[min(96vw,1180px)] flex-col overflow-hidden rounded-xl border border-[color:var(--st-line)] bg-[var(--st-card)] text-[color:var(--st-t1)] shadow-2xl'
                }
            >
                {/* 标题行：与上游 `StudioWindow` 的 header 逐项对齐 ——
                 * `pl-4 pr-5`、返回键 `h-8 w-8 rounded-lg` + `ChevronLeft 18`、
                 * 标题 `text-xl font-semibold leading-8 ml-1 mr-2`。 */}
                <header className="flex h-16 shrink-0 items-center gap-2 pl-4 pr-5">
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('ui.back')}
                        className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-[color:var(--st-t2)] transition-colors hover:bg-[var(--st-fill)] hover:text-[color:var(--st-t1)]"
                    >
                        <ChevronLeft size={18} aria-hidden="true" />
                    </button>
                    <h2 className="ml-1 mr-2 shrink-0 whitespace-nowrap text-xl font-semibold leading-8 text-[color:var(--st-t1)]">
                        {t('options.modMarketTitle')}
                    </h2>
                    <span className="rounded-full bg-[var(--st-fill)] px-1.5 py-0.5 text-[10px] font-medium text-[color:var(--st-t2)]">
                        {t('options.modMarketBetaBadge')}
                    </span>
                    {/* 免责声明：标题栏里的一条常驻说明。
                     *
                     * 为什么必须常驻而不是塞进「关于」页：模组出问题时用户的第一反应是找作者，
                     * 而他能看到作者名的唯一界面就是这里。这条同时要挡住两个方向的误伤 ——
                     * 找模组作者、找本插件作者 —— 所以措辞把「均与本插件无关」放在前半句。
                     *
                     * `truncate` + `title`：窄窗口下宁可截断也不能把标题行挤爆（那一行还有三个按钮），
                     * 完整句子在悬停提示里，点击直接去本项目的 issue 页。 */}
                    <button
                        type="button"
                        onClick={() => openExternalUrl(FEEDBACK_ISSUE_URL)}
                        title={t('options.modMarketDisclaimer')}
                        aria-label={t('options.modMarketDisclaimer')}
                        data-spw-market-disclaimer="true"
                        className="ml-1 hidden min-w-0 max-w-[420px] shrink items-center gap-1 truncate rounded-md border border-[color:var(--st-line2)] px-2 py-0.5 text-left text-[10.5px] leading-[16px] text-[color:var(--st-t3)] transition-colors hover:border-[color:var(--st-line)] hover:text-[color:var(--st-t2)] md:inline-flex"
                    >
                        <Info size={11} className="shrink-0" aria-hidden="true" />
                        <span className="truncate">{t('options.modMarketDisclaimerShort')}</span>
                    </button>
                    <div className="flex-1" />
                    <div className="flex shrink-0 items-center gap-2">
                    <button
                        type="button"
                        onClick={() => catalogState.refresh()}
                        title={t('options.modMarketRefresh')}
                        aria-label={t('options.modMarketRefresh')}
                        className="grid h-8 w-8 place-items-center rounded-lg text-[color:var(--st-t2)] transition-colors hover:bg-[var(--st-fill)] hover:text-[color:var(--st-t1)]"
                    >
                        <RefreshCw size={14} className={catalogState.refreshing ? 'animate-spin' : ''} aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            openModsFolder();
                            showNotice(t('options.modMarketFolderOpened'));
                        }}
                        title={t('options.modMarketOpenFolder')}
                        aria-label={t('options.modMarketOpenFolder')}
                        className="grid h-8 w-8 place-items-center rounded-lg text-[color:var(--st-t2)] transition-colors hover:bg-[var(--st-fill)] hover:text-[color:var(--st-t1)]"
                    >
                        <FolderOpen size={14} aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('ui.close')}
                        data-spw-mod-market-close="true"
                        className="grid h-8 w-8 place-items-center rounded-lg text-[color:var(--st-t2)] transition-colors hover:bg-[var(--st-fill)] hover:text-[color:var(--st-t1)]"
                    >
                        <X size={16} aria-hidden="true" />
                    </button>
                    </div>
                </header>

                {/* 双栏：上游 `fill` 分支是 `grid-cols-[minmax(300px,36%)_minmax(0,1fr)]` + 上边框。 */}
                {wide ? (
                    <div className="grid min-h-0 flex-1 grid-cols-[minmax(300px,36%)_minmax(0,1fr)] border-t border-[color:var(--st-line)]">
                        <div className="st-scroll min-h-0 overflow-y-auto border-r border-[color:var(--st-line)] p-2">
                            {sidebar}
                        </div>
                        {/* 右列：头部与标签条不滚，只有标签内容滚 —— 与上游 `ModDetailPane`
                         * 的 `flex min-h-0 flex-col` 同形（它整块在一个可滚容器里，但头部本身
                         * 从不满出高度，滚动只发生在内容区）。 */}
                        <div className="flex min-h-0 flex-col overflow-hidden px-7 py-5">
                            {detail ?? <DetailPlaceholder t={t} />}
                        </div>
                    </div>
                ) : (
                    <div className="st-scroll min-h-0 flex-1 overflow-y-auto border-t border-[color:var(--st-line)] p-2">
                        {narrowDetail && detail ? <div className="p-2">{detail}</div> : sidebar}
                    </div>
                )}

                {notice ? (
                    <p
                        data-spw-market-notice="true"
                        role="status"
                        aria-live="polite"
                        className="flex shrink-0 items-center gap-1.5 border-t border-[color:var(--st-line)] px-5 py-2 text-[11px] text-[color:var(--st-t2)]"
                    >
                        <ExternalLink size={11} aria-hidden="true" />
                        {notice}
                    </p>
                ) : null}
            </div>
        </div>
    );
};

/* ------------------------------------------------------------------------------------ 列表行 */

/** 模组图标：有 preview 用图，没有就用 id 着色 + 首字母（上游 `ModIcon` 的同形）。 */
const ModAvatar: React.FC<{ name: string; id: string; previewUrl: string | null; size: number }> = ({ name, id, previewUrl, size }) => {
    const style: React.CSSProperties = {
        width: size,
        height: size,
        borderRadius: Math.round(size / 4.5),
    };
    if (previewUrl) {
        return (
            <span
                aria-hidden="true"
                className="block shrink-0 bg-[var(--st-fill)] bg-cover bg-center"
                style={{ ...style, backgroundImage: `url("${previewUrl.replace(/"/g, '%22')}")` }}
            />
        );
    }
    // 同一份 id 永远同一个色相：每次重画都换颜色会让人以为选了别的模组。
    let hash = 0;
    for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
    const hue = [12, 38, 64, 150, 188, 212, 248, 286, 322][hash % 9];
    const letter = (name.trim().charAt(0) || id.charAt(0) || '?').toUpperCase();
    return (
        <span
            aria-hidden="true"
            className="flex shrink-0 items-center justify-center font-semibold text-white"
            style={{ ...style, fontSize: Math.round(size * 0.46), background: `linear-gradient(135deg, hsl(${hue} 52% 52%), hsl(${(hue + 36) % 360} 48% 40%))` }}
        >
            {letter}
        </span>
    );
};

/** caps 小徽章：版本过期 / Beta / 可更新（上游 `Mark` 同形）。 */
const Mark: React.FC<{ children: React.ReactNode; tone?: 'beta' | 'warn' | 'accent' }> = ({ children, tone = 'beta' }) => {
    const toneClass = tone === 'beta'
        ? 'border-violet-400/40 text-violet-400'
        : tone === 'accent'
            ? 'border-[color:var(--st-accent)]/50 text-[color:var(--st-accent)]'
            : 'border-[color:var(--st-warn)]/50 text-[color:var(--st-warn)]';
    return <span className={`shrink-0 whitespace-nowrap rounded-full border px-1.5 py-px text-[10px] leading-[14px] ${toneClass}`}>{children}</span>;
};

const ModRow: React.FC<{
    item: Listing;
    active: boolean;
    progress: ModProgressMessage | null;
    /** 刚点过安装/更新、插件还没回传第一条进度（或已 done、正在等清单确认）。 */
    pending: boolean;
    /** 市场上有更新版本的候选；null = 无更新。 */
    update: ModUpdateCandidate | null;
    /** 上一次（自动或手动）更新失败，仍可手动重试。 */
    updateFailed: boolean;
    compatible: boolean | null;
    /** 多选模式：左侧出现复选框，点击整行变成「切换选中」而不是「打开详情」。 */
    selecting: boolean;
    checked: boolean;
    onToggleChecked: () => void;
    t: (key: string, options?: Record<string, unknown>) => string;
    onOpen: () => void;
    onInstall: (entry: ModCatalogEntry, flow?: ModFlow) => void;
}> = ({ item, active, progress, pending, update, updateFailed, compatible, selecting, checked, onToggleChecked, t, onOpen, onInstall }) => {
    /* 忙碌态要看**两个**来源：`pending` 是「我刚点了安装/更新」，`progress` 是「插件已经在报进度」。
     *
     * 只看 progress 是不够的 —— 插件那边有 200 ms 节流（`ModProgressThrottle`），再加上 IPC 往返，
     * 从点击到第一条进度之间有一段完全空白的窗口，用户看到的是「点了没反应」，于是会再点一次。
     * 那正是「下载动画响应不及时」的全部来源：不是下载慢，是这几十到几百毫秒里界面什么都没说。 */
    const busy = pending || (progress !== null && progress.phase !== 'done');
    /* 已装模组的忙碌 = 正在更新（更新走同一条 install 通道；模组本来就一直在已装清单里）。 */
    const updating = busy && item.installed !== null;
    /* 已知总量的百分比；`total <= 0` 表示分母未知（分块传输 / 解包），这时画不定长条。
     * 与插件侧 `ModProgressThrottle` 的判据一致：它也用 `total > 0` 才算出百分比。 */
    const rowPercent = progress !== null && progress.total > 0
        ? Math.min(100, Math.max(0, Math.round((progress.received / progress.total) * 100)))
        : null;
    /* 版本不匹配只是**提示**：徽章留着告诉用户「它没跟上内嵌版本」，但安装/手动更新按钮照旧给 ——
     * 模组可能部分可用，能不能用该由用户自己试，不该由我们替他判死。 */
    const outdated = compatible === false;
    /* 只有「目标仍是当前这条 catalog 版本」的失败标记才显示；catalog 换目标后旧失败自然失效。 */
    const failed = update !== null && updateFailed;
    const marketEntry = item.market;
    return (
        <div
            role="button"
            tabIndex={0}
            aria-current={active ? 'true' : undefined}
            data-spw-market-card={item.id}
            data-installed={item.installed ? 'true' : 'false'}
            data-spw-market-category={item.category ?? ''}
            data-spw-market-compatible={compatible === null ? 'unknown' : compatible ? 'true' : 'false'}
            data-spw-market-update-available={update ? 'true' : 'false'}
            data-spw-market-update-version={update ? update.version : ''}
            data-spw-market-updating={updating ? 'true' : 'false'}
            data-spw-market-update-failed={failed ? 'true' : 'false'}
            data-spw-market-checked={selecting ? (checked ? 'true' : 'false') : undefined}
            onClick={selecting ? onToggleChecked : onOpen}
            onKeyDown={event => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    if (selecting) onToggleChecked();
                    else onOpen();
                }
            }}
            aria-pressed={selecting ? checked : undefined}
            className={`group relative flex cursor-pointer select-none items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors ${
                selecting && checked ? 'bg-[var(--st-fill2)] shadow-[inset_0_0_0_1px_var(--st-accent)]'
                    : active ? 'bg-[var(--st-fill2)]'
                        : 'hover:bg-[var(--st-fill)]'
            }`}
        >
            {/* 复选框：多选模式下出现在最左侧。它是**视觉锚点**，点击由整行承担（`onClick` 已按
                `selecting` 分流），所以这里只画不接事件 —— 给复选框单独接事件会出现
                「点框和点行行为不同」的割裂感。 */}
            {selecting ? (
                <span
                    aria-hidden="true"
                    className={`grid h-4 w-4 shrink-0 place-items-center rounded border transition-colors ${
                        checked
                            ? 'border-[color:var(--st-accent)] bg-[var(--st-accent)] text-[color:var(--st-on-accent)]'
                            : 'border-[color:var(--st-line2)]'
                    }`}
                >
                    {checked ? <Check size={11} strokeWidth={3} /> : null}
                </span>
            ) : null}
            <ModAvatar name={item.name} id={item.id} previewUrl={item.previewUrl} size={38} />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-[color:var(--st-t1)]">{item.name}</span>
                    {item.version ? <span className="shrink-0 text-[11px] text-[color:var(--st-t3)]">v{item.version}</span> : null}
                    {update ? (
                        <span
                            className="shrink-0 whitespace-nowrap text-[11px] font-medium text-[color:var(--st-accent)]"
                            data-spw-market-update-target={item.id}
                            title={t('options.modMarketUpdateAvailableHint')}
                        >
                            → v{update.version}
                        </span>
                    ) : null}
                </span>
                {item.description ? (
                    <span className="truncate text-[11.5px] leading-[17px] text-[color:var(--st-t2)]">{item.description}</span>
                ) : null}
                <span className="flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5">
                    {item.author ? <span className="truncate text-[11px] text-[color:var(--st-t3)]">{item.author}</span> : null}
                    {outdated ? (
                        <span data-spw-market-incompatible={item.id} title={t('options.modMarketIncompatibleHint')}>
                            <Mark tone="warn">{t('options.modMarketIncompatible')}</Mark>
                        </span>
                    ) : null}
                    {update ? (
                        <span data-spw-market-update-badge={item.id} title={t('options.modMarketUpdateAvailableHint')}>
                            <Mark tone="accent">{t('options.modMarketUpdateAvailable')}</Mark>
                        </span>
                    ) : null}
                    {failed ? (
                        <span data-spw-market-update-failed-badge={item.id} title={t('options.modMarketUpdateFailedHint')}>
                            <Mark tone="warn">{t('options.modMarketUpdateFailed')}</Mark>
                        </span>
                    ) : null}
                </span>
                {/* 进度条：上游是 3px 的 track + accent 填充；未知总量时整条脉动。
                 * 已知百分比时画**真实宽度**而不是恒定 1/3 的脉动条 —— 后者在下载中途看起来
                 * 和刚开始一模一样，用户会以为卡住了。 */}
                {busy ? (
                    <span className="mt-1 block h-[3px] w-full overflow-hidden rounded-full bg-[var(--st-track)]">
                        <span
                            className={`block h-full rounded-full bg-[var(--st-accent)] transition-[width] duration-200 ${
                                rowPercent === null ? 'w-1/3 animate-pulse' : ''
                            }`}
                            style={rowPercent === null ? undefined : { width: `${Math.max(4, rowPercent)}%` }}
                        />
                    </span>
                ) : null}
            </span>
            <span className="shrink-0" onClick={event => event.stopPropagation()}>
                {item.installed ? (
                    updating ? (
                        /* 已装模组更新中：状态位直接写「更新中 n%」（分母未知时只写「更新中…」）。
                         * 旧逻辑在已装行上先渲染「已安装」，进度只字不提 —— 用户看不出它在更新。 */
                        <span
                            className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--st-fill)] px-2 text-[11px] text-[color:var(--st-t2)]"
                            data-spw-market-update-progress="true"
                            data-spw-market-update-percent={rowPercent === null ? undefined : rowPercent}
                        >
                            <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                            {rowPercent === null
                                ? t('options.modMarketUpdating')
                                : t('options.modMarketUpdatingPercent', { percent: rowPercent })}
                        </span>
                    ) : (
                        <span className="flex items-center gap-1.5">
                            <span className="text-[11px] text-[color:var(--st-t3)]" data-spw-market-installed-mark="true">
                                {item.installed.enabled ? t('options.modMarketInstalled') : t('options.modMarketDisabled')}
                            </span>
                            {update && marketEntry ? (
                                /* 手动入口：自动更新尚未跑（或内嵌版本未知 / 新版本不兼容 / 上次失败）时，
                                 * 已装行上直接给「更新 / 重试更新」按钮 —— 与详情页同一个 onInstall 通道。 */
                                <button
                                    type="button"
                                    data-spw-market-update-button={item.id}
                                    data-spw-market-update-retry={failed ? 'true' : 'false'}
                                    onClick={() => onInstall(marketEntry, 'update')}
                                    className={`inline-flex h-6 items-center whitespace-nowrap rounded-md px-2 text-[11.5px] font-medium transition-[opacity] hover:opacity-90 ${
                                        failed
                                            ? 'bg-[var(--st-accent)] text-[color:var(--st-on-accent)]'
                                            : 'bg-[var(--st-fill2)] text-[color:var(--st-t1)]'
                                    }`}
                                >
                                    {failed ? t('options.modMarketUpdateRetry') : t('options.modMarketUpdate')}
                                </button>
                            ) : null}
                        </span>
                    )
                ) : busy ? (
                    /* 忙碌时给**文字**而不是只有一个转圈：`pending` 阶段还没有百分比，用「准备中」
                     * 明确告诉用户「已经收到了你的点击」；有了百分比就换成数字。 */
                    <span className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--st-fill)] px-2 text-[11px] text-[color:var(--st-t2)]">
                        <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                        {rowPercent === null ? t('options.modMarketPreparing') : `${rowPercent}%`}
                    </span>
                ) : item.market?.canInstall ? (
                    <button
                        type="button"
                        data-spw-market-install={item.id}
                        onClick={() => item.market && onInstall(item.market)}
                        className="inline-flex h-6 items-center whitespace-nowrap rounded-md bg-[var(--st-accent)] px-2 text-[11.5px] font-medium text-[color:var(--st-on-accent)] transition-[opacity] hover:opacity-90"
                    >
                        {t('options.modMarketInstall')}
                    </button>
                ) : null}
            </span>
        </div>
    );
};

/* ------------------------------------------------------------------------------------ 详情 */

/** 未选中任何模组时的占位（上游在窄屏没有这一态，宽屏有「选一个」的空栏语义）。 */
const DetailPlaceholder: React.FC<{ t: (key: string) => string }> = ({ t }) => (
    <div className="grid h-full place-items-center" data-spw-market-placeholder="true">
        <div className="flex flex-col items-center gap-2 text-[color:var(--st-t3)]">
            <Store size={26} aria-hidden="true" />
            <span className="text-[13px]">{t('options.modMarketSelectHint')}</span>
        </div>
    </div>
);

/** 详情页顶部的一个链接（上游 `HeaderLink` 同形：图标 + 文字，hover 变亮）。 */
const HeaderLink: React.FC<{ icon: React.ComponentType<{ size?: number }>; onClick: () => void; children: React.ReactNode; strong?: boolean }> =
({ icon: Icon, onClick, children, strong = false }) => (
    <button
        type="button"
        onClick={onClick}
        className={`inline-flex items-center gap-1 text-[11.5px] transition-colors ${strong ? 'text-[color:var(--st-t2)] hover:text-[color:var(--st-t1)]' : 'text-[color:var(--st-t3)] hover:text-[color:var(--st-t2)]'}`}
    >
        <Icon size={11} />
        {children}
    </button>
);

const ModDetail: React.FC<{
    item: Listing;
    installed: InjectedMod | null;
    market: ModCatalogEntry | null;
    categoryLabel: string;
    compatible: boolean | null;
    progress: ModProgressMessage | null;
    pending: boolean;
    /** 市场上有更新版本的候选；null = 无更新。 */
    update: ModUpdateCandidate | null;
    /** 上一次（自动或手动）更新失败，仍可手动重试。 */
    updateFailed: boolean;
    narrow: boolean;
    hostOf: (url: string) => string;
    t: (key: string, options?: Record<string, unknown>) => string;
    onBack: () => void;
    onInstall: (entry: ModCatalogEntry, flow?: ModFlow) => void;
    onUninstall: (mod: InjectedMod) => void;
    onToggle: (mod: InjectedMod) => void;
    onOpenSite: (url: string, host: string) => void;
}> = ({ item, installed, market, categoryLabel, compatible, progress, pending, update, updateFailed, narrow, hostOf, t, onBack, onInstall, onUninstall, onToggle, onOpenSite }) => {
    const [tab, setTab] = useState<DetailTab>('readme');
    useEffect(() => {
        // 已装的开在权限页（用户多半来查「它要什么权限」），未装的先看说明（上游同判据）。
        setTab(installed ? 'permissions' : 'readme');
    }, [item.id, installed?.id]);

    /* 版本不匹配不挡安装（见 ModRow 同名注释）：这里只负责把「它没跟上」讲清楚。 */
    const outdated = compatible === false;
    const busy = pending || (progress !== null && progress.phase !== 'done');
    /* 已装详情页的忙碌 = 正在更新（模组一直在已装清单里，更新走的仍是 install 通道）。 */
    const updating = busy && installed !== null;
    const updateFailedShown = installed !== null && update !== null && updateFailed;
    /* 详情页的百分比，判据与 `ModRow` 相同（`total > 0` 才算得出）。 */
    const detailPercent = progress !== null && progress.total > 0
        ? Math.min(100, Math.max(0, Math.round((progress.received / progress.total) * 100)))
        : null;
    const repoUrl = market?.sourceUrl ?? null;
    const bugsUrl = market?.bugsUrl ?? null;
    const marketUrl = market?.marketUrl ?? modMarketEntryUrl(item.id);

    const tabs = [
        { id: 'readme', label: t('options.modMarketTab.readme') },
        { id: 'permissions', label: t('options.modMarketTab.permissions') },
        { id: 'version', label: t('options.modMarketTab.version') },
    ];

    return (
        <div
            className="flex h-full min-h-0 flex-col"
            data-spw-market-detail={item.id}
            data-spw-market-update-available={update ? 'true' : 'false'}
            data-spw-market-updating={updating ? 'true' : 'false'}
            data-spw-market-update-failed={updateFailedShown ? 'true' : 'false'}
        >
            {narrow ? (
                <button
                    type="button"
                    onClick={onBack}
                    className="mb-2 inline-flex items-center gap-1 self-start rounded-md px-1.5 py-1 text-[12px] text-[color:var(--st-t2)] hover:bg-[var(--st-fill)]"
                >
                    <ArrowLeft size={13} aria-hidden="true" />
                    {t('options.modMarketBack')}
                </button>
            ) : null}

            {/* 头部：图标 64 + 右侧四段（标题行 / 元信息行 / 说明 / 按钮行 / 链接行），上游同布局。 */}
            <div className="flex items-start gap-4">
                <ModAvatar name={item.name} id={item.id} previewUrl={item.previewUrl} size={64} />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <h3 className="truncate text-[17px] font-semibold text-[color:var(--st-t1)]">{item.name}</h3>
                        {categoryLabel ? (
                            <span className="shrink-0 rounded-full border border-[color:var(--st-line2)] px-1.5 py-px text-[10px] leading-[14px] text-[color:var(--st-t2)]">
                                {categoryLabel}
                            </span>
                        ) : null}
                        {market?.origin === 'beta' ? <Mark>Beta</Mark> : null}
                        {update ? <Mark tone="accent">{t('options.modMarketUpdateAvailable')}</Mark> : null}
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] text-[color:var(--st-t3)]">
                        {item.author ? <span className="text-[color:var(--st-t2)]">{item.author}</span> : null}
                        <span className="font-mono text-[11px]">{item.id}</span>
                        {item.version ? <span>v{item.version}</span> : null}
                        {update ? (
                            <span className="font-medium text-[color:var(--st-accent)]" data-spw-market-update-target={item.id}>
                                → v{update.version}
                            </span>
                        ) : null}
                    </div>
                    {market?.description ? (
                        <p className="text-[12.5px] leading-[19px] text-[color:var(--st-t2)]">{market.description}</p>
                    ) : null}

                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        {installed ? (
                            <>
                                <Button onClick={() => onToggle(installed)}>
                                    {installed.enabled ? t('options.modMarketDisable') : t('options.modMarketEnable')}
                                </Button>
                                {updating ? (
                                    <span
                                        className="inline-flex h-8 items-center gap-1.5 text-[12px] text-[color:var(--st-t2)]"
                                        data-spw-market-update-progress="true"
                                        data-spw-market-update-percent={detailPercent === null ? undefined : detailPercent}
                                    >
                                        <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                                        {detailPercent === null
                                            ? t('options.modMarketUpdating')
                                            : t('options.modMarketUpdatingPercent', { percent: detailPercent })}
                                    </span>
                                ) : update && market ? (
                                    /* 手动「更新 / 重试更新」：兼容性不匹配、内嵌版本未知或上次失败时的出口；
                                     * 与自动更新同一条 onInstall('update') → modAction install 通道。 */
                                    <Button variant="primary" icon={Download} onClick={() => onInstall(market, 'update')}>
                                        {updateFailedShown ? t('options.modMarketUpdateRetry') : t('options.modMarketUpdate')}
                                    </Button>
                                ) : null}
                                <Button variant="quiet" icon={Trash2} onClick={() => onUninstall(installed)}>
                                    {t('options.modMarketUninstall')}
                                </Button>
                            </>
                        ) : busy ? (
                            <span
                                className="inline-flex h-8 items-center gap-1.5 text-[12px] text-[color:var(--st-t2)]"
                                data-spw-market-detail-progress="true"
                            >
                                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                                {detailPercent === null
                                    ? t('options.modMarketPreparing')
                                    : t('options.modMarketInstallingPercent', { percent: detailPercent })}
                            </span>
                        ) : market?.canInstall ? (
                            <Button variant="primary" icon={Download} onClick={() => market && onInstall(market)}>
                                {t('options.modMarketInstall')}
                            </Button>
                        ) : (
                            <span
                                className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--st-fill)] px-3 text-[13px] text-[color:var(--st-t3)]"
                                title={t('options.modMarketUnverifiable')}
                            >
                                <AlertTriangle size={13} aria-hidden="true" />
                                {t('options.modMarketUnverifiableShort')}
                            </span>
                        )}
                        {/* 版本不匹配时的警示行：在**安装按钮旁边**（不是替代它）说明它没跟上内嵌版本，
                         * 并明说是「可能部分可用」而不是「用不了」—— 这句措辞就是这条提示的全部意义。
                         * 标签本身一定要出现（不能只在有区间时换成「需要 Folia …」），否则详情页就成了
                         * 一个没有结论的警告。 */}
                        {outdated ? (
                            <span
                                className="inline-flex items-center gap-1 text-[11px] text-[color:var(--st-warn)]"
                                data-spw-market-outdated-note="true"
                                title={t('options.modMarketIncompatibleHint')}
                            >
                                <AlertTriangle size={11} aria-hidden="true" />
                                {t('options.modMarketIncompatible')}
                                {market?.foliaRange ? (
                                    <span className="opacity-80">（{t('options.modMarketRequires', { range: market.foliaRange })}）</span>
                                ) : null}
                            </span>
                        ) : null}
                        {/* 更新说明：自动更新的策略在这里对用户讲明白（为什么会自动更新 / 为什么只给手动按钮 /
                         * 上次失败怎么重试）。只在已装且不在更新中时显示。 */}
                        {installed && update && !updating ? (
                            <span
                                className={`inline-flex items-start gap-1 text-[11px] leading-[16px] ${
                                    updateFailedShown ? 'text-[color:var(--st-warn)]' : 'text-[color:var(--st-t3)]'
                                }`}
                                data-spw-market-update-note="true"
                                data-spw-market-update-note-kind={updateFailedShown ? 'failed' : update.auto ? 'auto' : update.manualReason ?? 'manual'}
                                title={updateFailedShown ? t('options.modMarketUpdateFailedHint') : undefined}
                            >
                                {updateFailedShown
                                    ? <AlertTriangle size={11} className="mt-0.5 shrink-0" aria-hidden="true" />
                                    : <Info size={11} className="mt-0.5 shrink-0" aria-hidden="true" />}
                                <span>
                                    {updateFailedShown
                                        ? t('options.modMarketUpdateNoteFailed', { version: update.version })
                                        : update.auto
                                            ? t('options.modMarketUpdateNoteAuto', { version: update.version })
                                            : update.manualReason === 'incompatible'
                                                ? t('options.modMarketUpdateNoteIncompatible', { version: update.version, range: market?.foliaRange ?? '' })
                                                : t('options.modMarketUpdateNoteUnknownHost', { version: update.version })}
                                </span>
                            </span>
                        ) : null}
                    </div>

                    {/* 链接行：源码仓库 / 反馈问题 / 市场页面（上游同位置、同顺序）。 */}
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                        {repoUrl ? <HeaderLink icon={Code2} onClick={() => onOpenSite(repoUrl, hostOf(repoUrl))}>{t('options.modMarketRepository')}</HeaderLink> : null}
                        {bugsUrl ? <HeaderLink icon={Bug} strong onClick={() => onOpenSite(bugsUrl, hostOf(bugsUrl))}>{t('options.modMarketReportIssue')}</HeaderLink> : null}
                        <HeaderLink icon={Store} onClick={() => onOpenSite(marketUrl, hostOf(marketUrl))}>{t('options.modMarketPage')}</HeaderLink>
                    </div>
                </div>
            </div>

            {/* 标签页：用上游 kit 的 `Tabs`（accent 下划线会滑动），不是手画的底线。 */}
            <Tabs
                tabs={tabs}
                activeId={tab}
                onSelect={id => setTab(id as DetailTab)}
                label={item.name}
                className="mt-3"
            />

            <div className="st-scroll min-h-0 flex-1 overflow-y-auto pt-3">
                {tab === 'readme' ? (
                    market?.description || market?.previewUrl ? (
                        <div className="flex flex-col gap-3">
                            {market?.previewUrl ? (
                                <img src={market.previewUrl} alt="" loading="lazy" className="max-h-[320px] max-w-full self-start rounded-lg" />
                            ) : null}
                            {market?.description ? (
                                <p className="whitespace-pre-line text-[13px] leading-[21px] text-[color:var(--st-t1)]">{market.description}</p>
                            ) : null}
                        </div>
                    ) : (
                        <span className="text-[12px] text-[color:var(--st-t3)]" data-spw-market-no-readme="true">
                            {t('options.modMarketNoReadme')}
                        </span>
                    )
                ) : null}

                {tab === 'permissions' ? (
                    <div className="flex flex-col gap-2" data-spw-market-permissions="true">
                        <span className="text-[12px] leading-[18px] text-[color:var(--st-t3)]">{t('options.modMarketPermissionsHint')}</span>
                        {(market?.permissions.length ?? 0) === 0 ? (
                            <span className="text-[12px] text-[color:var(--st-t2)]">{t('options.modMarketNoPermissions')}</span>
                        ) : (
                            <ul className="flex flex-wrap gap-1.5">
                                {market?.permissions.map(permission => (
                                    <li key={permission} className="inline-flex items-center gap-1 rounded-md bg-[var(--st-fill)] px-2 py-0.5 text-[11.5px] text-[color:var(--st-t2)]">
                                        <FlaskConical size={10} aria-hidden="true" />
                                        {permission}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                ) : null}

                {tab === 'version' ? (
                    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[12.5px]" data-spw-market-version="true">
                        <dt className="text-[color:var(--st-t3)]">{t('options.modMarketVersionInstalled')}</dt>
                        <dd className="text-[color:var(--st-t1)]">{installed?.version ?? t('options.modMarketNotInstalled')}</dd>
                        <dt className="text-[color:var(--st-t3)]">{t('options.modMarketVersionMarket')}</dt>
                        <dd className="text-[color:var(--st-t1)]">{market?.version ?? '—'}</dd>
                        <dt className="text-[color:var(--st-t3)]">{t('options.modMarketVersionRequires')}</dt>
                        <dd className="text-[color:var(--st-t1)]">{market?.foliaRange ?? t('options.modMarketNoRequirement')}</dd>
                        <dt className="text-[color:var(--st-t3)]">{t('options.modMarketVersionSize')}</dt>
                        <dd className="text-[color:var(--st-t1)]">{formatBytes(market?.downloadSize ?? null) ?? '—'}</dd>
                    </dl>
                ) : null}
            </div>
        </div>
    );
};

/* ------------------------------------------------------------------------------------ 三态 */

/** catalog 还没拿到时的说明：`loading` / `offline` 是两种不同的事实，不能都写成「没有模组」。 */
const CatalogNotice: React.FC<{ state: CatalogState; t: (key: string) => string; onRetry: () => void }> = ({ state, t, onRetry }) => {
    if (state.status === 'loading') {
        return (
            <p className="flex items-center gap-1.5 px-2 py-4 text-[12px] text-[color:var(--st-t3)]" data-spw-catalog-status="loading">
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                {t('options.modMarketLoading')}
            </p>
        );
    }
    return (
        <div className="flex flex-col items-start gap-2 px-2 py-3" data-spw-catalog-status={state.status}>
            <span className="flex items-start gap-1.5 text-[12px] leading-[18px] text-[color:var(--st-t3)]">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                {t('options.modMarketOffline')}
                {state.reason ? <span className="opacity-70">（{state.reason}）</span> : null}
            </span>
            <Button variant="quiet" icon={RefreshCw} onClick={onRetry}>{t('options.modMarketRetry')}</Button>
        </div>
    );
};

/** 保留导入：`MoreHorizontal` 留给后续的「⋯」菜单，模板里暂未用到。 */
void MoreHorizontal;

export default ModMarketPanel;
