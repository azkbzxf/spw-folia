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
    ChevronLeft,
    ChevronRight,
    Code2,
    Download,
    ExternalLink,
    FlaskConical,
    FolderOpen,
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
import { bridgeOn, modAction, newModActionId, openExternalUrl, openModsFolder, type ModProgressMessage } from '~/bridge';
import { useInjectedMods, type InjectedMod } from '~/model/useInjectedMods';
import {
    embeddedFoliaVersion,
    formatBytes,
    isFoliaCompatible,
    isSupportedCategory,
    loadEmbeddedFoliaVersion,
    modMarketEntryUrl,
    type ModCatalogCategory,
    type ModCatalogEntry,
} from './modCatalog';
import { useModCatalog, type CatalogState } from './useModCatalog';

/** 模态层级：在 StudioWindow（z-140）与设置浮层容器（2147483000）之上，但仍在岛内部。 */
const MODAL_Z_INDEX = 2147483200;

/** 双栏的宽度门槛 —— 与上游 `ModsWorkbench.WIDE_MIN_PX` 同值。 */
const WIDE_MIN_PX = 600;

/** 详情页的标签页。上游还有「设置」「运行状态」，本插件没有对应物（见文件头）。 */
type DetailTab = 'readme' | 'permissions' | 'version';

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
    const [pending, setPending] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
    const [wide, setWide] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth >= WIDE_MIN_PX));

    const pendingActionId = useRef<string | null>(null);
    const noticeTimer = useRef<number | null>(null);

    /* 内嵌的 Folia 版本：市场小窗不跑模组激活器，拿不到全局，只能自己取一次 `/mod-host.json`。
     * 取到后要触发重画，否则兼容判断会一直停在「不知道」。 */
    const [embeddedFolia, setEmbeddedFolia] = useState<string | null>(() => embeddedFoliaVersion());
    useEffect(() => {
        if (embeddedFolia !== null) return undefined;
        let alive = true;
        void loadEmbeddedFoliaVersion().then(version => {
            if (alive && version !== null) setEmbeddedFolia(version);
        });
        return () => {
            alive = false;
        };
    }, [embeddedFolia]);

    useEffect(() => {
        if (typeof window === 'undefined') return undefined;
        const onResize = (): void => setWide(window.innerWidth >= WIDE_MIN_PX);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);

    useEffect(() => {
        if (!open) return;
        setQuery('');
        setSelectedId(null);
        setNarrowDetail(false);
        setProgress({});
        setNotice(null);
        setPending(null);
        pendingActionId.current = null;
        if (noticeTimer.current !== null) {
            window.clearTimeout(noticeTimer.current);
            noticeTimer.current = null;
        }
    }, [open]);

    useEffect(() => {
        if (!open) return undefined;
        const off = bridgeOn<ModProgressMessage>('modProgress', payload => {
            if (!payload || typeof payload !== 'object') return;
            const expected = pendingActionId.current;
            if (expected !== null && payload.actionId && payload.actionId !== expected) return;
            const modId = payload.modId;
            if (!modId) return;
            if (payload.phase === 'done') {
                setProgress(current => {
                    if (!(modId in current)) return current;
                    const next = { ...current };
                    delete next[modId];
                    return next;
                });
                return;
            }
            setProgress(current => ({ ...current, [modId]: payload }));
        });
        return off;
    }, [open]);

    useEffect(() => () => {
        if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    }, []);

    const installedById = useMemo(() => {
        const map = new Map<string, InjectedMod>();
        for (const mod of mods) map.set(mod.id, mod);
        return map;
    }, [mods]);

    /* 安装成功的信号是**清单里出现了这个 id**（插件重推设置树），不是 `done`：`done` 失败时也发。 */
    useEffect(() => {
        setProgress(current => {
            let changed = false;
            const next: Record<string, ModProgressMessage> = {};
            for (const [modId, value] of Object.entries(current)) {
                if (installedById.has(modId)) {
                    changed = true;
                    continue;
                }
                next[modId] = value;
            }
            return changed ? next : current;
        });
        /* `pending` 也必须在这里收掉，而且比 `progress` 更要紧：它表示「我点过安装、还在等」，
         * 装上之后这个状态就不成立了。曾经只在 90 s 超时里清它，于是**装完的模组仍挂着进度条**，
         * 用户看到「已安装」旁边还有一条下载动画。清单里出现该 id 就是收尾信号。 */
        setPending(current => (current !== null && installedById.has(current) ? null : current));
    }, [installedById]);

    const entries = catalogState.catalog?.entries ?? [];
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
     * 那是维护者排的，不是字母序。 */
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
        const known = (catalogState.catalog?.categories ?? []).map(category => category.id);
        for (const id of known) {
            const items = others.filter(item => item.category === id);
            if (items.length > 0) out.push({ key: `category:${id}`, title: categoryLabel(id), items });
        }
        // 认不得分类的归最后一组，不丢。
        const unknown = others.filter(item => item.category === null || !known.includes(item.category));
        if (unknown.length > 0) out.push({ key: 'category:_other', title: t('options.modMarketSectionOther'), items: unknown });
        return out;
    }, [listings, query, catalogState.catalog, categoryLabel, t]);

    const selected = useMemo(
        () => listings.find(item => item.id === selectedId) ?? null,
        [listings, selectedId],
    );

    const showNotice = useCallback((text: string) => {
        setNotice(text);
        if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
        noticeTimer.current = window.setTimeout(() => setNotice(null), 4000);
    }, []);

    const onInstall = useCallback((entry: ModCatalogEntry) => {
        if (!entry.canInstall || !entry.downloadUrl || !entry.downloadSha256 || !entry.downloadFileName) return;
        const actionId = newModActionId();
        pendingActionId.current = actionId;
        setPending(entry.id);
        setProgress(current => {
            if (!(entry.id in current)) return current;
            const next = { ...current };
            delete next[entry.id];
            return next;
        });
        modAction({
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
        window.setTimeout(() => setPending(current => (current === entry.id ? null : current)), 90_000);
    }, []);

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
                                {isFolded ? null : group.items.map(item => (
                                    <ModRow
                                        key={item.id}
                                        item={item}
                                        active={item.id === selectedId}
                                        progress={progress[item.id] ?? null}
                                        pending={pending === item.id}
                                        compatible={item.market ? isFoliaCompatible(item.market, embeddedFolia) : null}
                                        t={t}
                                        onOpen={() => {
                                            setSelectedId(item.id);
                                            setNarrowDetail(true);
                                        }}
                                        onInstall={onInstall}
                                    />
                                ))}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );

    const detail = selected === null ? null : (
        <ModDetail
            item={selected}
            installed={selected.installed}
            market={selected.market}
            categoryLabel={categoryLabel(selected.category)}
            compatible={selected.market ? isFoliaCompatible(selected.market, embeddedFolia) : null}
            progress={progress[selected.id] ?? null}
            pending={pending === selected.id}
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
            }}
            data-spw-mod-market="true"
            data-spw-mod-market-status={catalogState.status}
            data-spw-mod-market-catalog-total={catalogState.catalog?.entries.length ?? 0}
            data-spw-mod-market-standalone={standalone ? 'true' : 'false'}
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

/** caps 小徽章：版本过期 / Beta（上游 `Mark` 同形）。 */
const Mark: React.FC<{ children: React.ReactNode; tone?: 'beta' | 'warn' }> = ({ children, tone = 'beta' }) => {
    const toneClass = tone === 'beta'
        ? 'border-violet-400/40 text-violet-400'
        : 'border-[color:var(--st-warn)]/50 text-[color:var(--st-warn)]';
    return <span className={`shrink-0 whitespace-nowrap rounded-full border px-1.5 py-px text-[10px] leading-[14px] ${toneClass}`}>{children}</span>;
};

const ModRow: React.FC<{
    item: Listing;
    active: boolean;
    progress: ModProgressMessage | null;
    /** 刚点过安装、插件还没回传第一条进度。没有它的话，从点击到首帧进度之间界面毫无反应。 */
    pending: boolean;
    compatible: boolean | null;
    t: (key: string, options?: Record<string, unknown>) => string;
    onOpen: () => void;
    onInstall: (entry: ModCatalogEntry) => void;
}> = ({ item, active, progress, pending, compatible, t, onOpen, onInstall }) => {
    /* 忙碌态要看**两个**来源：`pending` 是「我刚点了安装」，`progress` 是「插件已经在报进度」。
     *
     * 只看 progress 是不够的 —— 插件那边有 200 ms 节流（`ModProgressThrottle`），再加上 IPC 往返，
     * 从点击到第一条进度之间有一段完全空白的窗口，用户看到的是「点了没反应」，于是会再点一次。
     * 那正是「下载动画响应不及时」的全部来源：不是下载慢，是这几十到几百毫秒里界面什么都没说。 */
    const busy = pending || (progress !== null && progress.phase !== 'done');
    /* 已知总量的百分比；`total <= 0` 表示分母未知（分块传输 / 解包），这时画不定长条。
     * 与插件侧 `ModProgressThrottle` 的判据一致：它也用 `total > 0` 才算出百分比。 */
    const rowPercent = progress !== null && progress.total > 0
        ? Math.min(100, Math.max(0, Math.round((progress.received / progress.total) * 100)))
        : null;
    /* 版本不匹配只是**提示**：徽章留着告诉用户「它没跟上内嵌版本」，但安装按钮照旧给 ——
     * 模组可能部分可用，能不能用该由用户自己试，不该由我们替他判死。 */
    const outdated = compatible === false;
    return (
        <div
            role="button"
            tabIndex={0}
            aria-current={active ? 'true' : undefined}
            data-spw-market-card={item.id}
            data-installed={item.installed ? 'true' : 'false'}
            data-spw-market-category={item.category ?? ''}
            data-spw-market-compatible={compatible === null ? 'unknown' : compatible ? 'true' : 'false'}
            onClick={onOpen}
            onKeyDown={event => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onOpen();
                }
            }}
            className={`group relative flex cursor-pointer select-none items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors ${active ? 'bg-[var(--st-fill2)]' : 'hover:bg-[var(--st-fill)]'}`}
        >
            <ModAvatar name={item.name} id={item.id} previewUrl={item.previewUrl} size={38} />
            <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-[color:var(--st-t1)]">{item.name}</span>
                    {item.version ? <span className="shrink-0 text-[11px] text-[color:var(--st-t3)]">v{item.version}</span> : null}
                </span>
                {item.description ? (
                    <span className="truncate text-[11.5px] leading-[17px] text-[color:var(--st-t2)]">{item.description}</span>
                ) : null}
                <span className="flex min-w-0 items-center gap-1.5 pt-0.5">
                    {item.author ? <span className="truncate text-[11px] text-[color:var(--st-t3)]">{item.author}</span> : null}
                    {outdated ? (
                        <span data-spw-market-incompatible={item.id} title={t('options.modMarketIncompatibleHint')}>
                            <Mark tone="warn">{t('options.modMarketIncompatible')}</Mark>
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
                    <span className="text-[11px] text-[color:var(--st-t3)]" data-spw-market-installed-mark="true">
                        {item.installed.enabled ? t('options.modMarketInstalled') : t('options.modMarketDisabled')}
                    </span>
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
    narrow: boolean;
    hostOf: (url: string) => string;
    t: (key: string, options?: Record<string, unknown>) => string;
    onBack: () => void;
    onInstall: (entry: ModCatalogEntry) => void;
    onUninstall: (mod: InjectedMod) => void;
    onToggle: (mod: InjectedMod) => void;
    onOpenSite: (url: string, host: string) => void;
}> = ({ item, installed, market, categoryLabel, compatible, progress, pending, narrow, hostOf, t, onBack, onInstall, onUninstall, onToggle, onOpenSite }) => {
    const [tab, setTab] = useState<DetailTab>('readme');
    useEffect(() => {
        // 已装的开在权限页（用户多半来查「它要什么权限」），未装的先看说明（上游同判据）。
        setTab(installed ? 'permissions' : 'readme');
    }, [item.id, installed?.id]);

    /* 版本不匹配不挡安装（见 ModRow 同名注释）：这里只负责把「它没跟上」讲清楚。 */
    const outdated = compatible === false;
    const busy = pending || (progress !== null && progress.phase !== 'done');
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
        <div className="flex h-full min-h-0 flex-col" data-spw-market-detail={item.id}>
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
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] text-[color:var(--st-t3)]">
                        {item.author ? <span className="text-[color:var(--st-t2)]">{item.author}</span> : null}
                        <span className="font-mono text-[11px]">{item.id}</span>
                        {item.version ? <span>v{item.version}</span> : null}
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
