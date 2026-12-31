/* The injected settings window: Folia's own StudioWindow frame + lyric-style window layout, wired to
 * the POC's configuration store (model/settings.ts) instead of Folia's persisted app store. */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Settings, X, LifeBuoy } from 'lucide-react';
import StudioWindow from '@/components/shared/StudioWindow';
import VisPlaygroundSettingsPanel from '@/components/visualizer/window/VisPlaygroundSettingsPanel';
/* 模组样式的设置面板：按 activator 发布的 schema **数据**自绘，值走同一份参数 store
 * （`ModStyleEntry.settingsAccess`），见 styleEntry 处的说明。 */
import ModSettingsForm from '~/chrome/mods/ModSettingsForm';
import { useInjectedMods, useModStyles } from '~/model/useInjectedMods';
import type { FontChoice } from '@/components/visualizer/window/FontTiles';
import type { StyleDraft } from '@/components/visualizer/window/useTuningDrafts';
import type { VisPlaygroundEditSection } from '@/components/visualizer/window/VisPlaygroundPreviewHotspots';
import type { SubtitleContentMode, Theme, VisualizerMode } from '@/types';
/* 0.7.25 副字幕行数/内容: the store owns the layout; this is only the last-resort fallback for the
 * reused panel's required prop. Upstream's constant, not a retyped literal. */
import { DEFAULT_SUBTITLE_OVERLAY_LAYOUT } from '@/utils/lyrics/subtitleOverlayLayout';
import {
    DEFAULT_SHOW_PLAYBACK_BAR,
    FALLBACK_VISUALIZER_MODE,
    selectBackgroundActions,
    selectBackgroundConfig,
    selectTuningSettings,
    snapshotFromState,
    useSettingsStore,
    type SettingsSection,
    type StyleMode,
} from '~/model/settings';
import Stage from '~/model/Stage';
import { getStyleEntry, type StyleEntry } from '~/model/styles';
import { isModStyleMode } from '~/model/modStyles';
import { getStyleTransparencyCompat } from '~/model/transparencyCompat';
/* issue #22 item 1: 全局歌词画布挡位 → Folia 自己的 localStorage 键（下次开窗一致）。 */
import { installLyricRenderQualityMirror } from '~/model/lyricRenderQualityStorage';
import {
    CONTROL_CARD_BG,
    FONT_SCALE_OPTIONS,
    FONT_WEIGHT_OPTIONS,
    IS_DAYLIGHT,
    PREVIEW_THEME,
    RANGE_INPUT_CLASS,
} from '~/model/theme';
import {
    bridgeOn,
    forceEmitSettings,
    getBridge,
    registerSettingsUiController,
    reportHitRegions,
    setSettingsUiOpenState,
    subscribeSettingsRoundTrip,
    type HitRegion,
} from '~/bridge';
import PlayerBackgroundControl from '~/chrome/PlayerBackgroundControl';
/* v0.4.17 (issue #18 item 4): the picture itself answers to clicks — middle third toggles playback,
 * left/right thirds step through the queue. */
import PlaybackClickZones from '~/chrome/PlaybackClickZones';
/* v0.4.11: 配置 page 「显示问题反馈按钮」 switch (plugin-owned injected member; default off). */
import { useShowProblemButton } from '~/model/useInjectedSwitch';
/* issue #12 增加日志功能: 「出现问题」 environment self-check + pre-filled feedback panel. */
import ProblemReportPanel from '~/chrome/ProblemReportPanel';
/* issue #23: 「模组市场（Beta）」—— 设置岛里的**平级模态**（不是第 5 个 tab：上游
 * `VisPlaygroundEditSection` 是闭集，且 SETTINGS_SURGERY 正在裁那个面板的 tab 集合）。 */
import ModMarketPanel from '~/chrome/mods/ModMarketPanel';
/* v0.3.0: bottom-centre playback HUD (progress bar; hover expands the control bar). */
import PlaybackBar from '~/chrome/playback/PlaybackBar';
import { useConfigPublisher } from '~/useConfigPublisher';
/* 0.7.22 随机歌词样式: one style drawn per song from the random pool. */
import { useRandomSongMode } from '~/model/useRandomSongMode';
/* v0.4.0 自定义字体: picker modal + IndexedDB-backed font packs + 当前播放歌词预览. */
import FontPickerModal, { type FontPickerChoice } from '~/model/FontPickerModal';
import { restoreUploadedFonts } from '~/model/uploadedFonts';
import { useCurrentLyricText } from '~/model/currentLyric';

interface AppProps {
    injected: boolean;
}

/**
 * 播放页 chrome（右上角设置齿轮 / 左上角关闭 / 右下角播放页设置 + 模组市场入口）的空闲隐藏时间。
 * 鼠标移动、按下、滚轮或任意按键都会重新计时；超过 5 秒没有输入时整组按钮淡出、不可点击。
 */
const CHROME_IDLE_MS = 5000;

const App: React.FC<AppProps> = ({ injected }) => {
    const { t } = useTranslation();
    const state = useSettingsStore();
    const [open, setOpen] = useState(() => !injected);
    /** protocol §7.5 v1 chrome: 顶栏 / 底栏按钮在 5 s 无鼠标或键盘输入后淡出。 */
    const [chromeVisible, setChromeVisible] = useState(true);
    /** v0.1.7: bottom-right panel holding the player-page transparent-background switch. */
    const [playerPanelOpen, setPlayerPanelOpen] = useState(false);
    /** v0.4.0: 自定义字体 picker, opened from the 字体 tile / 当前字体 row. */
    const [fontPickerOpen, setFontPickerOpen] = useState(false);
    /** issue #12: 「出现问题」 environment self-check + feedback panel. */
    const [problemPanelOpen, setProblemPanelOpen] = useState(false);
    /** issue #23: 「模组市场（Beta）」—— 平级模态，入口在右下角菜单里。 */
    const [modMarketOpen, setModMarketOpen] = useState(false);
    /* v0.4.11: off by default — the 救生圈 button sits over the artwork and is rarely needed twice.
     * The same self-check stays reachable from SPW 配置 → 支持与反馈 → 出现问题, which also works
     * when the player window itself fails to open. */
    const showProblemButton = useShowProblemButton();
    /** v0.1.7: with the player background transparent the page is click-through on its keyed pixels,
     *  so the chrome buttons must stay pinned on screen — otherwise they could never be clicked again. */
    const chromeAlwaysOn = state.transparentPlayerBackground === true;
    /* v0.4.17 (issue #18 item 2): 「显示播放条」 is page-owned now. Read through narrow selectors (not
     * the whole store object) so toggling it re-renders only what depends on it.
     * The value gates `PlaybackBar` alone: the menu button that flips it must stay mounted, otherwise
     * switching the bar off would take away the only way to switch it back on.
     * `DEFAULT_SHOW_PLAYBACK_BAR` is the fallback for a store that has not been hydrated by an
     * `applySnapshot` yet — a non-boolean there must not read as "off". */
    const storedShowPlaybackBar = useSettingsStore(s => s.showPlaybackBar);
    const showPlaybackBar = typeof storedShowPlaybackBar === 'boolean'
        ? storedShowPlaybackBar
        : DEFAULT_SHOW_PLAYBACK_BAR;
    const setShowPlaybackBar = useSettingsStore(s => s.setShowPlaybackBar);
    /** v0.4.17 (issue #18 item 4): the picture-level click zones are inert while the settings overlay
     *  owns the stage and while the host is in mouse passthrough (clicks belong to the desktop then).
     *  They also stand down while the bottom-right settings menu or the diagnostics/modal is open: the
     *  click that dismisses such a card must not also pause the song.
     *  issue #23: the mod market is a full-screen modal on the very same picture, so it joins this list
     *  for exactly the same reason (its backdrop click must not pause playback). */
    const clickZonesEnabled = !open
        && state.mousePassthrough !== true
        && !playerPanelOpen
        && !problemPanelOpen
        && !fontPickerOpen
        && !modMarketOpen;

    /**
     * issue #23: 打开市场页。先把右下角那张小面板收起来 —— 市场是整屏模态，它盖上去以后那张面板
     * 描述的还是「播放页设置」，两层面板同时活着会让 ESC 与热区的归属变得说不清。
     *
     * **不动 `open`（设置浮层）**：市场是并列模态，不是设置浮层里的一个页面（`ModMarketPanel` 与
     * 浮层那个 div 是同级的两个节点）。把浮层一起打开会让两个各自抢 ESC 的 window-capture 监听同时
     * 活着 —— `stopPropagation()` 拦得住别的节点，拦不住**挂在同一节点上的后注册监听**，一次 ESC
     * 就会同时关掉市场和浮层，破坏「一次 ESC 只关一层」的契约（`docs/protocol.md` §8）。
     */
    const openModMarket = useCallback(() => {
        setPlayerPanelOpen(false);
        setModMarketOpen(true);
    }, []);

    /* issue #23 配置页入口: 插件 → 宿主 → 页面 `ui` action `open-mod-market`。
     * 订阅方式与 `bridge.ts` 里那两处 `ui` 监听一致（`bridgeOn`），但方向相反：那两处把 overlay
     * 命令交给 controller，这里只认市场这一个 action —— 两者是**平级**的状态。
     *
     * 为什么不用 `registerSettingsUiController` 扩一个方法：那个对象是「设置浮层的控制面」
     * （protocol §7.5），宿主只调 open/close/toggle；把市场塞进去会让宿主以为它是同一层。 */
    useEffect(() => {
        const off = bridgeOn<{ action?: string }>('ui', payload => {
            if (payload?.action !== 'open-mod-market') return;
            openModMarket();
        });
        return off;
    }, [openModMarket]);

    useConfigPublisher();

    /* v0.1.7: the transparent player background makes the host window click-through, so the host
     * turns it back off with a global hotkey (Ctrl+Alt+B) and calls this hook to keep the switch and
     * the persisted setting in sync.
     * v0.2.0: the store refuses transparency for styles that cannot render it (monet, lumiere on a
     * light theme). The host has already keyed the window by the time this runs, so push the
     * corrected settings back explicitly instead of waiting for a store change that never happens. */
    useEffect(() => {
        const target = window as unknown as {
            __spwFoliaSetTransparent?: (on: boolean) => void;
        };
        target.__spwFoliaSetTransparent = on => {
            const store = useSettingsStore.getState();
            store.setTransparentPlayerBackground(on);
            if (on && !useSettingsStore.getState().transparentPlayerBackground) forceEmitSettings();
        };
        return () => {
            delete target.__spwFoliaSetTransparent;
        };
    }, []);

    /* v0.1.9: "mouse passthrough" only exists inside a transparent session. Leaving transparency
     * always releases the mouse, so the next opaque session starts with every control clickable. */
    useEffect(() => {
        if (!state.transparentPlayerBackground && state.mousePassthrough) {
            state.setMousePassthrough(false);
        }
    }, [state.transparentPlayerBackground, state.mousePassthrough]);

    /* v0.5.4（用户报告：「开启鼠标穿透后应当默认关闭并不显示『显示播放条』」）：
     * 进入穿透时把播放条关掉。
     *
     * 为什么必须落成一次**状态变更**而不是只在 `PlaybackBar` 里早退：那个组件已经有一道
     * `if (… || mousePassthrough || …) return null`，所以「看不见」早就成立；用户的问题是**开关还亮着**
     * —— 退出穿透的瞬间播放条会自己回来，而用户从没要求它回来。把 `showPlaybackBar` 也关掉，退出
     * 穿透后它是关的，用户要就自己再打开。
     *
     * 这里**不**在退出穿透时自动打开：用户自己关掉的东西不该被我们打开（与「切样式不重置随机池」同一条
     * 纪律）。同理也不碰 `showPlaybackBar` 的持久值以外的东西 —— 写进去就随设置树下发，下次开窗一致。 */
    useEffect(() => {
        if (state.mousePassthrough !== true) return;
        const store = useSettingsStore.getState();
        if (store.showPlaybackBar) store.setShowPlaybackBar(false);
    }, [state.mousePassthrough]);

    // Folia's settings window tints all of its text from the global --text-primary the app shell
    // sets from the current theme; the injected bundle owns that variable for the overlay subtree.
    useEffect(() => {
        const root = document.documentElement;
        const previous = root.style.getPropertyValue('--text-primary');
        root.style.setProperty('--text-primary', PREVIEW_THEME.primaryColor);
        return () => {
            if (previous) root.style.setProperty('--text-primary', previous);
            else root.style.removeProperty('--text-primary');
        };
    }, []);

    /* v0.2.0: styles that cannot run under the colour key (see model/transparencyCompat.ts) are
     * patched through CSS instead — the root flag lets app.css drop the one full-screen plate that a
     * style has no tuning switch for (currently only `still`'s vignette). */
    useEffect(() => {
        const root = document.documentElement;
        root.dataset.spwTransparent = state.transparentPlayerBackground ? 'true' : 'false';
        return () => {
            delete root.dataset.spwTransparent;
        };
    }, [state.transparentPlayerBackground]);

    useEffect(() => subscribeSettingsRoundTrip(), []);
    /* issue #22 item 1: 歌词画布的全局挡位除了随 config 物化下发（本次运行生效），还要镜像进 Folia 自己的
     * localStorage 键，播放页下次初始化才会拿到同一个值。挂在 App 上而不是控件里：控件只在设置窗打开时
     * 挂载，而「加载时同步一次」必须在页面加载时就发生。 */
    useEffect(() => installLyricRenderQualityMirror(), []);
    /* 歌词样式的记忆/校验**不在这里**：`installStyleMemory()` 在 `main.tsx` 模块加载时就装好了
     * （缓存写入 + 模组失效校验），与任何组件挂载顺序无关。 */
    useEffect(() => setSettingsUiOpenState(open), [open]);

    // v0.4.11: if the button is switched off while its panel is open, take the panel down with it.
    useEffect(() => {
        if (!showProblemButton && problemPanelOpen) setProblemPanelOpen(false);
    }, [showProblemButton, problemPanelOpen]);

    const close = useCallback(() => {
        setOpen(false);
        // The host owns the tray/toggle; it only observes whether the panel is open through
        // `__SPW_FOLIA_UI__`/F1, so closing stays local (no `ui` echo, which would re-enter the
        // `ui` listener and toggle the panel back open).
    }, []);

    useEffect(() => registerSettingsUiController({ open: () => setOpen(true), close }), [close]);

    // The settings overlay covers the stage; fold the small player-background panel away with it.
    useEffect(() => {
        if (open) setPlayerPanelOpen(false);
    }, [open]);
    /* v0.1.9: the host can put the transparent player window into mouse-passthrough mode, where every
     * click falls through to the desktop except over the chrome. Report those rectangles (CSS px) so the
     * bottom-right round button and the top-right gear stay clickable at all times. */
    useEffect(() => {
        const collect = () => {
            const rects: HitRegion[] = [];
            const push = (el: Element | null) => {
                if (!(el instanceof HTMLElement)) return;
                const rect = el.getBoundingClientRect();
                if (rect.width < 2 || rect.height < 2) return;
                rects.push({ x: rect.left, y: rect.top, w: rect.width, h: rect.height });
            };
            push(document.querySelector('[data-spw-chrome="settings"]'));
            /* v0.5.2 (issue #23, second round): 鼠标穿透 HIDES the bottom-right capsule, so its two
             * halves must NOT be reported as hot regions while passthrough is on. Reporting them would
             * give the OS-level catcher a clickable rectangle where nothing is painted — the user would
             * click through the desktop and hit an invisible button. This is the cost of hiding the
             * capsule: passthrough now has exactly two mouse escapes (the top-right gear, and the
             * 「出现问题」 button when enabled) plus the global hotkeys Ctrl+Alt+B / Ctrl+Alt+Shift+G.
             * `docs/lessons.md` §4 records the trade.
             *
             * Not gated on `visible`: the capsule fades (`opacity:0`) on chrome idle but stays laid
             * out and stays a hit target by design — passthrough is the only thing that removes it. */
            /* 右下角胶囊（含左端的市场入口）**始终**上报热区，穿透模式下也一样。
             *
             * v0.5.2 曾经在穿透时把这两条撤掉，因为那时胶囊被 `display:none` 藏了起来
             * （`app.css` 的 `.spw-player-capsule[data-passthrough='true']`）。用户随后报告
             * 「打开鼠标穿透后，右下角的按钮不见了」—— 那是把逃生通道当成噪音处理掉了。
             *
             * 现在胶囊在穿透模式下照常显示（见 app.css 同处的注释），所以这里必须无条件上报：
             * **隐藏与撤热区必须成对**，反过来「显示与加热区」也一样，少一边就是
             * 「看得见点不到」或「看不见却点到」。 */
            push(document.querySelector('[data-spw-chrome="player-background"]'));
            push(document.querySelector('[data-spw-chrome="mod-market-entry"]'));
            push(document.querySelector('[data-spw-chrome="player-background-panel"][data-open="true"]'));
            /* issue #12: the 「出现问题」 button and its panel must stay clickable too, otherwise the
             *  very control meant to help a broken setup would be unreachable in passthrough mode. */
            push(document.querySelector('[data-spw-chrome="problem-report"]'));
            push(document.querySelector('[data-spw-chrome="problem-report-panel"][data-open="true"]'));
            /* issue #23 配置页入口: 市场页本身。它的**入口行**已经不在右下角菜单里了（用户要求搬去
             *  SPW 配置页），所以这里只剩面板这一条 —— 但这条是必需的：市场是全屏模态，穿透模式下
             *  不上报热区的话，用户打开市场页会点不到任何一张卡片（每一次点击都落到底下的桌面）。 */
            push(document.querySelector('[data-spw-mod-market="true"]'));
            push(document.querySelector('[data-spw-settings-overlay="true"]'));
            reportHitRegions(rects);
        };
        collect();
        const settle = window.setTimeout(collect, 120);
        window.addEventListener('resize', collect);
        return () => {
            window.clearTimeout(settle);
            window.removeEventListener('resize', collect);
        };
    }, [state.transparentPlayerBackground, state.mousePassthrough, playerPanelOpen, problemPanelOpen, open, chromeVisible, modMarketOpen]);

    // v0.1.7: while the player-background panel is open it owns ESC (panel first, window second) —
    // window-capture + stopPropagation keeps both our settings listener and the host's Escape out.
    useEffect(() => {
        if (!playerPanelOpen) return undefined;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            setPlayerPanelOpen(false);
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [playerPanelOpen]);

    /* v0.4.17 (issue #18 item 2): the 「显示播放条」 row lives INSIDE the bottom-right settings menu
     * (`PlayerBackgroundControl`), so the menu already owns ESC — there is no second panel to handle
     * here. See the `playerPanelOpen` ESC effect above. */

    /* issue #23: 市场页是整屏模态，ESC 的归属照 `problemPanelOpen` 的模板（window-capture +
     * preventDefault + stopPropagation），**并且**它排在所有其它监听之前注册（React 的 effect 按
     * 组件树里声明顺序执行，这里把它放在 problem 面板那段之前）。
     *
     * 三种情况下都必须抢到 ESC：设置浮层开着、关着、以及模组格那一刻宿主也在等 ESC。所以这里不
     * 依赖 `open`：唯一判据就是 `modMarketOpen`。一次 ESC 只关面板，第二次才落到宿主
     * （`docs/settings-ui-impl.md:466` / `docs/protocol.md:265-268` 的那条契约）。 */
    useEffect(() => {
        if (!modMarketOpen) return undefined;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            setModMarketOpen(false);
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [modMarketOpen]);

    /* issue #12: same ESC ownership for the diagnostics panel — it is a modal-ish card over the
     * player page, so the first Escape closes it and a second one closes the window. */
    useEffect(() => {
        if (!problemPanelOpen) return undefined;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            setProblemPanelOpen(false);
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [problemPanelOpen]);

    useEffect(() => {
        if (!open) return undefined;
        // protocol §7.5: while the overlay is open the page owns ESC; capture + stopPropagation keeps
        // the host's own Escape (close window) out of the way. When closed this listener is absent, so
        // ESC falls through to the host exactly like a normal Folia player window.
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            close();
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [open, close]);

    /* v0.5.4（用户报告：「开启鼠标穿透后右下角的按钮全部消失了」）：**穿透期间不许淡出**。
     *
     * 这条淡出靠页面自己的 `pointermove` 唤醒（5 s 无操作就 `opacity:0`）。而鼠标穿透的含义正是
     * 「每一次点击都属于桌面」：捕获窗只在已上报的热区里接事件，页面**收不到**外面那些 pointermove。
     * 于是进入穿透 → 等 5 秒 → `chromeVisible=false` → 齿轮淡成 `opacity:0`，
     * 而唯一能把它唤醒的输入恰好到不了页面 —— **右上角齿轮就此永久消失**，用户只能靠
     * `Ctrl+Alt+B` / `Ctrl+Alt+Shift+G` 这两个热键出来，而他多半不知道。
     *
     * 所以穿透期间把「空闲」这条路径整个停掉：`chromeVisible` 恒为 true，齿轮（以及启用时的
     * 「出现问题」按钮）一直画在屏幕上、一直在热区里。透明确实不想要 chrome 时用户仍可用热键退出穿透
     * （`docs/lessons.md` §4：任何限制输入的 UI 状态必须常驻「热键 + 可见控件」双通道）。
     *
     * 依赖里带 `state.mousePassthrough`：进出穿透都要重新起停这个计时器，否则退出后第一次淡出会用
     * 穿透期间残留的旧状态。 */
    useEffect(() => {
        if (state.mousePassthrough === true) {
            // 穿透中：常显，不装任何计时器。
            setChromeVisible(true);
            return undefined;
        }
        let timer = 0;
        const show = () => {
            setChromeVisible(true);
            window.clearTimeout(timer);
            timer = window.setTimeout(() => setChromeVisible(false), CHROME_IDLE_MS);
        };
        show();
        window.addEventListener('pointermove', show, { passive: true });
        window.addEventListener('pointerdown', show, { passive: true });
        window.addEventListener('wheel', show, { passive: true });
        window.addEventListener('keydown', show);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('pointermove', show);
            window.removeEventListener('pointerdown', show);
            window.removeEventListener('wheel', show);
            window.removeEventListener('keydown', show);
        };
    }, [state.mousePassthrough]);

    // 0.7.22 随机歌词样式: one style per song from the pool. Mounted once, at the shell level.
    useRandomSongMode();
    /** v0.4.0: 字体预览用当前播放的那句歌词（没在播放时回落到内置样句）。 */
    const liveLyricText = useCurrentLyricText();

    // A settings file written before v0.4.0 may still select removed options; normalise it once so
    // the reused panel renders sane values (romanization/both -> translation). Custom font choices
    // are kept: v0.4.0 restored the custom font subsystem (uploaded pack / system family), so
    // 'custom' is a real selection again.
    useEffect(() => {
        const current = useSettingsStore.getState();
        const mode = current.subtitle.subtitleContentMode;
        if (mode === 'romanization' || mode === 'both') current.setSubtitle({ subtitleContentMode: 'translation' });
        if ((current.backgroundMode as string) === 'url') current.setBackgroundMode('latent');
        /* v0.6.0 后续：「背景来源」整组已从莫奈 / 漫游两张卡里移除（`vite.config.ts` 的 surgery），
         * 因为注入页没有上传链路，`uploaded-global` 那一档永远选不到图。树里还存着它的旧值要归一化
         * 回封面 —— 否则渲染器仍会按「用户上传的图」去取，而那张图根本不存在。
         * 与上面 `url` → `latent` 同一个位置、同一个理由：读入时改一次，之后树里就是干净的值。 */
        for (const mode of ['monet', 'nomand'] as const) {
            const key = mode === 'monet' ? 'backgroundSource' : 'imageSource';
            const tuning = current.backgroundTunings[mode] as Record<string, unknown>;
            if (tuning[key] === 'uploaded-global') current.setBackgroundTuning(mode, { [key]: 'cover-derived' });
        }
    }, []);

    /* 设置面板跟随**真正在画的那个**样式。
     *
     * 旧实现里「选的」与「画的」是两个字段（`visualizerMode` + `modVisualizerMode`），面板读的是
     * 内置那份，于是切模组时面板不动。现在 `visualizerMode` 就是画面上的那一个（内置 id 或
     * `mod:` 串），面板、舞台、发布器读同一个值，不可能再分叉。 */
    const effectiveStyleId = state.visualizerMode;
    const activeModStyle = isModStyleMode(effectiveStyleId) ? effectiveStyleId : null;
    /* 模组样式清单：`settings`（schema）与 `settingsAccess` 就在这些条目上。
     * 两段式是这两个 hook 的既有形状（`useInjectedMods` 给清单，`useModStyles` 从清单 + 注册表
     * 算格子），货架与 Stage 也是这么用的。 */
    const injectedModsForSettings = useInjectedMods();
    const modStyleEntries = useModStyles(injectedModsForSettings);
    const activeModStyleEntry = activeModStyle === null
        ? null
        : modStyleEntries.find(entry => entry.mode === activeModStyle) ?? null;
    /* 内置样式面板读的是各自 tuning 的草稿。模组样式没有内置 tuning，用回落样式的草稿占位 ——
     * 那个面板不会渲染（下面传的是 `ModSettingsForm`），但 `VisPlaygroundSettingsPanel` 的
     * props 需要一个合法对象。 */
    const tuningMode: StyleMode = activeModStyle === null
        ? effectiveStyleId as StyleMode
        : FALLBACK_VISUALIZER_MODE;
    /* 显式标成 `StyleEntry`：`getStyleEntry` 的返回类型是具体的，直接三元会把它窄化成一个
     * 「一定带 renderSettingsPanel」的联合，于是下面传 `undefined` 时类型对不上（tsc 报
     * 「missing properties …」）。标成接口本身，可选字段就真的是可选的。 */
    const styleEntry: StyleEntry = activeModStyle === null
        ? getStyleEntry(effectiveStyleId as StyleMode)
        : {
            mode: tuningMode,
            order: 0,
            labelKey: '',
            labelFallback: activeModStyleEntry?.label || activeModStyle,
            thumb: '',
            /* 模组样式的面板：**按 schema 数据自绘**。
             *
             * 上游那条 `renderSettingsPanel` 是一条 React 组件函数，它属于**播放页的 bundle**；
             * 设置岛是另一个 bundle（同一份 document，但模块实例不共享），把播放页的组件拿到岛上
             * 渲染会撞上「同一个 React 树里有两份 React」。所以岛上按数据自绘控件。
             *
             * **值/写入不经过插件、也不再造一份存储**：`ModStyleEntry.settingsAccess` 是播放页
             * 上游 `createFoliumParamAccess` 的那个对象（由 `ModHostActivator` 挂到条目上），
             * 模组 `ctx.getSettings()` 读的就是它。岛上直接 get/set/onChange，改了立刻作用到
             * 渲染，持久化仍由上游参数 store 写 `folia_folium_params_v1` —— 只有一份值。 */
            renderSettingsPanel: () => (
                <ModSettingsForm
                    modName={activeModStyleEntry?.label || activeModStyle}
                    specs={activeModStyleEntry?.settings ?? []}
                    access={activeModStyleEntry?.settingsAccess ?? null}
                    hasCustomPanel={activeModStyleEntry?.hasCustomPanel === true}
                />
            ),
        };
    /** v0.2.0: does the selected style survive the transparent window, and does it need a downgrade? */
    const styleCompat = getStyleTransparencyCompat(effectiveStyleId, { isDaylight: state.isDaylightTheme });
    const styleLabel = t(styleEntry.labelKey) || styleEntry.labelFallback;
    const compatNote = styleCompat === 'unsupported'
        ? `当前样式「${styleLabel}」无法在透明窗口下显示（会留下大片键色区域），已自动关闭透明背景。切换其他样式后可重新开启。`
        : styleCompat === 'hazy' && state.transparentPlayerBackground
            /* 模组样式自己画满视口时保留透明，画面会带一层品红雾（用户的选择：宁可要雾也要透明）。
             * 提示必须说明「这是这个样式自己画的背景，不是插件坏了」，否则用户会把它当 bug 上报。 */
            ? `「${styleLabel}」自己绘制整幅画面，透明模式下会带一层品红色雾。这是该模组的渲染方式，不是显示错误；关掉透明背景即可恢复。`
            : styleCompat === 'tuned' && state.transparentPlayerBackground
                ? `透明模式下已简化「${styleLabel}」的大面积装饰，关闭透明背景后自动恢复。`
                : null;
    /* 面板顶部的「重置」按当前样式分派：
     *  - 内置样式重置它自己的 tuning（原行为）；
     *  - 模组样式重置**模组自己的参数**（`settingsAccess.reset`）—— 否则那个按钮会去重置
     *    回落样式的 tuning，用户看到的却是「模组的设置被清了」，是一种静默的错配。 */
    const modReset = activeModStyleEntry?.settingsAccess?.reset;
    const styleDraft: StyleDraft = useMemo(() => ({
        tuning: state.styleTunings[tuningMode],
        change: (patch: Record<string, unknown>) => state.setStyleTuning(tuningMode, patch),
        reset: activeModStyle === null
            ? () => state.resetStyleTuning(tuningMode)
            : () => modReset?.(),
    }), [state, tuningMode, activeModStyle, modReset]);

    const tuningSettings = useMemo(() => selectTuningSettings(state), [state]);
    const backgroundConfig = useMemo(() => selectBackgroundConfig(state), [state]);
    const backgroundActions = useMemo(() => selectBackgroundActions(state), [state]);

    // v0.4.0: 自定义字体 is a real choice again — the user imports a font pack or picks an installed
    // system family, and the settings tree carries only the chosen family/label (the font binary
    // stays in IndexedDB). The tile opens the picker through `onFontStyleChange('custom')`.
    const fontStyleOptions = useMemo(() => ([
        { label: t('options.fontSans'), value: 'sans' as FontChoice },
        { label: t('options.fontSerif'), value: 'serif' as FontChoice },
        { label: t('options.fontMono'), value: 'mono' as FontChoice },
        { label: t('options.customFont'), value: 'custom' as FontChoice },
    ]), [t]);

    // v0.4.1: the 预览文本 choice is gone — the stage always previews the song that is playing.

    /* v0.4.0 自定义字体: the picker writes the appearance fields in one go, so the theme and the
     * pushed config always agree. A system face needs no extra record; an imported pack is already
     * in `state.uploadedFonts` (the picker registered it), so nothing is written here but the choice.
     * The label shown next to the current font is the pack's file name when the choice is imported,
     * the family name otherwise — `addUploadedFont` is never called from this path. */
    const currentFontLabel = useMemo(() => {
        const { customFontFamily, fontStyle } = state.appearance;
        if (fontStyle !== 'custom' || !customFontFamily) return t('options.customFont');
        const uploaded = state.uploadedFonts.find(font => font.family === customFontFamily);
        return uploaded?.label ?? customFontFamily;
    }, [state.appearance, state.uploadedFonts, t]);

    const onPickFont = useCallback((choice: FontPickerChoice) => {
        setFontPickerOpen(false);
        useSettingsStore.getState().setAppearance({
            fontStyle: 'custom',
            customFontFamily: choice.family,
            customFontSource: choice.source,
            customFontStack: choice.stack && choice.stack.length > 0 ? choice.stack.join(', ') : null,
        });
    }, []);

    /** 恢复默认: back to the built-in sans stack, custom fields cleared. */
    const onClearFont = useCallback(() => {
        setFontPickerOpen(false);
        useSettingsStore.getState().setAppearance({
            fontStyle: 'sans',
            customFontFamily: null,
            customFontSource: null,
            customFontStack: null,
        });
    }, []);

    /* v0.4.0: imported font packs live in IndexedDB; registering them again on every load is what
     * makes a persisted choice survive a page reload (the font binary is not in the settings tree). */
    const uploadedFonts = state.uploadedFonts;
    useEffect(() => {
        if (uploadedFonts.length === 0) return;
        void restoreUploadedFonts(uploadedFonts).catch(() => undefined);
    }, [uploadedFonts]);

    return (
        <>
            {/* v0.4.17 (issue #18 item 4): the picture answers to clicks — middle third toggles
             *  playback, left/right thirds step the queue. It renders FIRST (and paints at a lower
             *  z-index than every control) so the playback bar, the chrome buttons and their panels
             *  always get a click they cover; it is disabled outright while the settings overlay is
             *  open or the host forwards clicks to the desktop. It does NOT depend on
             *  「显示播放条」: pausing the picture is a picture-level feature. */}
            <PlaybackClickZones enabled={clickZonesEnabled} />
            {/* v0.1.7: Folia's own player-chrome row, reachable from the player's bottom-right corner.
             *  v0.4.17 (issue #18 item 2): the panel now also holds 「显示播放条」 (`playerPanelOpen`).
             *  The button is mounted unconditionally — switching the playback bar off unmounts
             *  `PlaybackBar`, never this menu, because this menu is the only way back. */}
            <PlayerBackgroundControl
                visible={chromeAlwaysOn || ((chromeVisible || playerPanelOpen) && !open)}
                open={playerPanelOpen}
                onOpenChange={setPlayerPanelOpen}
                enabled={state.transparentPlayerBackground}
                onToggle={value => state.setTransparentPlayerBackground(value)}
                label={t('options.transparentPlayerBackground')}
                passthrough={state.mousePassthrough}
                onTogglePassthrough={value => state.setMousePassthrough(value)}
                passthroughLabel="鼠标穿透（操作桌面）"
                compat={styleCompat}
                compatNote={compatNote}
                showPlaybackBar={showPlaybackBar}
                onToggleShowPlaybackBar={setShowPlaybackBar}
                showPlaybackBarLabel={t('options.showPlaybackBar')}
                panelLabel={t('options.playerPageSettings')}
                /* v0.5.2 (issue #23, second round): the capsule's light left half. It opens the SAME
                 * market modal the plugin's 配置 page opens (`openModMarket` above), so there is one
                 * market screen with two entrances — not two markets.
                 * `t('options.modMarketTitle')` is the label the market panel itself already uses, so
                 * screen readers announce the button and the panel it opens with one name. */
                modMarketLabel={t('options.modMarketTitle')}
                onOpenModMarket={openModMarket}
            />
            {/* v0.4.0: with the player page opaque the chrome otherwise offers no way out of the
             *  fullscreen window (ESC / the host hotkey work, but they are not discoverable), so the
             *  close button mirrors the gear at the top-left. It is only rendered while the player
             *  page is NOT transparent: with transparency on the chrome stays pinned for
             *  click-through pages and the transparent session has its own exit affordances. */}
            {!state.transparentPlayerBackground && (
                <button
                    type="button"
                    className="spw-chrome-btn spw-chrome-btn--exit"
                    data-spw-chrome="exit"
                    data-visible={chromeVisible && !open ? 'true' : 'false'}
                    aria-label={t('options.closePlayer')}
                    title={t('options.closePlayer')}
                    onClick={() => getBridge().requestClose?.()}
                >
                    <X size={20} strokeWidth={1.75} />
                </button>
            )}
            <button
                type="button"
                className="spw-chrome-btn"
                data-spw-chrome="settings"
                data-visible={chromeAlwaysOn || (chromeVisible && !open) ? 'true' : 'false'}
                /* v0.1.7: backdrop-filter layers are dropped by the colour-key host window, so the
                 * chrome falls back to a flat background while the player page is transparent. */
                data-flat={chromeAlwaysOn ? 'true' : 'false'}
                aria-label={t('options.lyricsStyleSettings')}
                title={t('options.lyricsStyleSettings')}
                onClick={() => setOpen(true)}
            >
                <Settings size={20} strokeWidth={1.75} />
            </button>
            {/* issue #12: 「出现问题」 entry point next to the gear. The SPW 配置 page carries the same
             *  action (`preference_config.json` button → FoliaPlugin.onReportProblem), which is the path
             *  that still works when the player window itself fails to open. */}
            {/* v0.4.11: the switch decides whether this exists at all — a CSS-hidden button would
             *  still report a hit region and would still own ESC through ProblemReportPanel. */}
            {showProblemButton ? (
                <button
                    type="button"
                    className="spw-chrome-btn spw-chrome-btn--problem"
                    data-spw-chrome="problem-report"
                    data-visible={chromeAlwaysOn || (chromeVisible && !open) ? 'true' : 'false'}
                    data-flat={chromeAlwaysOn ? 'true' : 'false'}
                    aria-label="出现问题"
                    title="出现问题"
                    onClick={() => setProblemPanelOpen(value => !value)}
                >
                    <LifeBuoy size={20} strokeWidth={1.75} />
                </button>
            ) : null}
            {/* v0.4.11: the panel stays mounted whatever the switch says.
             *  Wrapping the button AND the panel in one conditional fragment shifted every following
             *  sibling's position in the child list, and React's reconciler then threw
             *  `insertBefore/removeChild NotFoundError` against the upstream Folia tree (visible in
             *  the host log as `[spw-folia] uncaught: NotFoundError…`). It also destabilised the
             *  settings overlay: abandoning a reconciliation pass left `open` state stale, so the
             *  panel closed itself right after --open-settings opened it. Mounting the panel
             *  unconditionally keeps sibling positions fixed; it renders nothing while closed. */}
            <ProblemReportPanel open={problemPanelOpen} onClose={() => setProblemPanelOpen(false)} />
            {/* v0.3.0: bottom-centre playback HUD (progress bar; hover expands the control bar).
             *  Hidden while the settings overlay owns the stage; unmounts itself entirely under
             *  mouse passthrough so no pixels and no hit region remain there.
             *  v0.4.17 (issue #18 item 2): whether it mounts at all is now this page's own
             *  「显示播放条」 setting (bottom-right menu), no longer a plugin-injected member. The menu
             *  button that flips it lives above this line and is never gated by it. */}
            {showPlaybackBar ? <PlaybackBar settingsOpen={open} /> : null}
            {/* issue #23: 「模组市场（Beta）」—— **平级**模态，挂在播放条之后、设置浮层之前。
             *  为什么不是第 5 个 tab：`VisPlaygroundEditSection` 是上游闭集，而现有 SETTINGS_SURGERY
             *  正在裁那个面板的 tab 集合（`vite.config.ts:286-291`），往上面加 tab 会直接踩门禁。
             *  为什么**无条件**挂载（组件内部 `open` 才返回节点）：与 `ProblemReportPanel` 同一条教训
             *  （见上面 :454-461 的注释）——用条件包裹会让后续兄弟节点的位置变化，React 的 reconciler
             *  会在上游 Folia 树上抛 insertBefore/removeChild NotFoundError。 */}
            <ModMarketPanel open={modMarketOpen} onClose={() => setModMarketOpen(false)} />
            <div
                className="font-sans"
                data-spw-settings-overlay={open ? 'true' : 'false'}
                style={{
                    position: 'fixed',
                    inset: 0,
                    pointerEvents: open ? 'auto' : 'none',
                    display: open ? 'block' : 'none',
                    ['--text-primary' as string]: PREVIEW_THEME.primaryColor,
                }}
                data-spw-settings-ui
                data-open={open ? 'true' : 'false'}
            >
            <StudioWindow
                title={t('options.lyricsStyleSettings')}
                onBack={close}
                backLabel={t('ui.back')}
                isDaylight={IS_DAYLIGHT}
                theme={PREVIEW_THEME}
                stage={(
                    <Stage
                        t={t}
                        visualizerMode={effectiveStyleId}
                        onVisualizerModeChange={mode => state.setVisualizerMode(mode)}
                        randomEnabled={state.randomVisualizerModePerSong}
                        onRandomChange={enabled => state.setRandomVisualizerModePerSong(enabled)}
                        active={open}
                    />
                )}
            >
                <VisPlaygroundSettingsPanel
                    activeSection={state.activeSection as VisPlaygroundEditSection}
                    onSectionChange={(section: VisPlaygroundEditSection) => state.setActiveSection(section as SettingsSection)}
                    t={t}
                    isDaylight={IS_DAYLIGHT}
                    theme={PREVIEW_THEME}
                    /* 传「真正在画的」那个 mode：上游用它当 `key` 包住样式面板，key 不变就会
                     * 复用同一个子树（切模组时面板停在第一个上）。现在这个值本身就是画面上的
                     * 那一个（内置 id 或 `mod:` 串），key 一定跟着变。 */
                    visualizerMode={effectiveStyleId as VisualizerMode}
                    visualizerEntry={styleEntry as never}
                    styleDraft={styleDraft}
                    settings={tuningSettings as never}
                    controlCardBg={CONTROL_CARD_BG}
                    rangeInputClass={RANGE_INPUT_CLASS}
                    visualizerOpacity={state.appearance.visualizerOpacity}
                    onVisualizerOpacityChange={opacity => state.setAppearance({ visualizerOpacity: opacity })}
                    backgroundConfig={backgroundConfig as never}
                    backgroundActions={backgroundActions as never}
                    /* 0.8.6: 这三项 prop 在源码类型里仍是必填，但构建期手术会把预览文本控件连同
                     * props / 调用一起摘掉（真实预览只画正在播放的歌）。给占位值只为让 tsc 通过；
                     * 注入后的组件不接收它们，也不会渲染任何预览占位选择。 */
                    previewPlaceholderId="default"
                    previewPlaceholderOptions={[]}
                    onPreviewPlaceholderChange={() => undefined}
                    fontStyleValue={state.appearance.fontStyle as FontChoice}
                    fontStyleOptions={fontStyleOptions}
                    subtitleFontStyleOptions={fontStyleOptions}
                    onFontStyleChange={fontStyle => {
                        // v0.4.0: picking 自定义 opens the picker instead of relying on a tile that
                        // has no font to show yet; the family is written once a face is chosen.
                        if (fontStyle === 'custom') {
                            setFontPickerOpen(true);
                            return;
                        }
                        state.setAppearance({ fontStyle });
                    }}
                    customFontFamily={state.appearance.customFontFamily}
                    currentFontLabel={currentFontLabel}
                    fontScale={state.appearance.fontScale}
                    fontScaleOptions={FONT_SCALE_OPTIONS}
                    onFontScaleChange={fontScale => state.setAppearance({ fontScale })}
                    subtitleFontScale={state.subtitle.subtitleFontScale}
                    onSubtitleFontScaleChange={subtitleFontScale => state.setSubtitle({ subtitleFontScale })}
                    fontWeight={state.appearance.fontWeight}
                    fontWeightOptions={FONT_WEIGHT_OPTIONS}
                    onFontWeightChange={fontWeight => state.setAppearance({ fontWeight })}
                    onFontWeightFollowChange={follow => state.setAppearance({ fontWeight: follow ? null : 400 })}
                    onResetCommonSettings={() => {
                        state.resetAppearance();
                    }}
                    hideTranslationSubtitle={state.subtitle.hideTranslationSubtitle}
                    onToggleHideTranslationSubtitle={hideTranslationSubtitle => state.setSubtitle({ hideTranslationSubtitle })}
                    onToggleShowSubtitleTranslation={shown => state.setSubtitle({ subtitleContentMode: shown ? 'translation' : 'none' })}
                    subtitleContentMode={state.subtitle.subtitleContentMode as SubtitleContentMode}
                    onSubtitleContentModeChange={subtitleContentMode => state.setSubtitle({ subtitleContentMode })}
                    /* 0.7.25 副字幕行数/内容: a REQUIRED prop of the reused panel. Its rows setting
                     * calls `getSubtitleOverlayRows(layout)` → `layout.split('+')` with no default, so
                     * this must always be a parsed layout — `resolveSubtitleOverlayLayout` (the store's
                     * hydrator) is what guarantees that, and `DEFAULT_SUBTITLE_OVERLAY_LAYOUT` is the
                     * fallback should the store ever be read before `applySnapshot` has run. */
                    subtitleOverlayLayout={state.subtitle.subtitleOverlayLayout ?? DEFAULT_SUBTITLE_OVERLAY_LAYOUT}
                    onSubtitleOverlayLayoutChange={subtitleOverlayLayout => state.setSubtitle({ subtitleOverlayLayout })}
                    subtitleOverlayOpacity={state.subtitle.subtitleOverlayOpacity}
                    onSubtitleOverlayOpacityChange={subtitleOverlayOpacity => state.setSubtitle({ subtitleOverlayOpacity })}
                    subtitleOverlayBackground={state.subtitle.subtitleOverlayBackground}
                    onToggleSubtitleOverlayBackground={subtitleOverlayBackground => state.setSubtitle({ subtitleOverlayBackground })}
                    subtitleUpcomingLyricsBlur={state.subtitle.subtitleUpcomingLyricsBlur}
                    onToggleSubtitleUpcomingLyricsBlur={subtitleUpcomingLyricsBlur => state.setSubtitle({ subtitleUpcomingLyricsBlur })}
                    showHarmonySubtitle={state.subtitle.showHarmonySubtitle}
                    onToggleShowHarmonySubtitle={showHarmonySubtitle => state.setSubtitle({ showHarmonySubtitle })}
                    harmonySubtitleBackground={state.subtitle.harmonySubtitleBackground}
                    onToggleHarmonySubtitleBackground={harmonySubtitleBackground => state.setSubtitle({ harmonySubtitleBackground })}
                    subtitleFontInheritsLyrics={state.subtitle.subtitleFontInheritsLyrics}
                    onSubtitleFontInheritsLyricsChange={subtitleFontInheritsLyrics => state.setSubtitle({ subtitleFontInheritsLyrics })}
                    subtitleFontStyle={state.subtitle.subtitleFontStyle as Theme['fontStyle']}
                    subtitleFontWeight={state.subtitle.subtitleFontWeight}
                    onSubtitleFontStyleChange={subtitleFontStyle => state.setSubtitle({ subtitleFontStyle })}
                    onSubtitleFontWeightChange={subtitleFontWeight => state.setSubtitle({ subtitleFontWeight })}
                    onSubtitleFontWeightFollowChange={follow => state.setSubtitle({ subtitleFontWeight: follow ? null : 400 })}
                    subtitleFontFamily={null}
                    onSubtitleFontFamilyChange={() => undefined}
                    onOpenSubtitleFontPicker={() => undefined}
                    onResetSubtitleSettings={() => state.resetSubtitle()}
                />
            </StudioWindow>
            </div>
            {/* v0.4.0 自定义字体: 导入字体包 / 系统字体，预览用当前播放的那句歌词。 */}
            <FontPickerModal
                open={fontPickerOpen}
                onClose={() => setFontPickerOpen(false)}
                currentFamily={state.appearance.fontStyle === 'custom' ? state.appearance.customFontFamily : null}
                onPick={onPickFont}
                onClear={onClearFont}
                previewText={liveLyricText ?? undefined}
            />
        </>
    );
};

export default App;
