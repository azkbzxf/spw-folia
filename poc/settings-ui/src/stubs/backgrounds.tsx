/* Background registry stand-in for the settings window: the six built-in backgrounds and their real
 * settings cards. Only the panels are reused here — this bundle renders no background itself. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    DEFAULT_LATENT_BACKGROUND_TUNING,
    DEFAULT_MONET_BACKGROUND_TUNING,
    DEFAULT_NOMAND_BACKGROUND_TUNING,
    DEFAULT_SORA_BACKGROUND_TUNING,
} from '@/types';
import CommonBackgroundSettingsCard from '@/components/visualizer/backgrounds/common/CommonBackgroundSettingsCard';
import LatentBackgroundSettingsCard from '@/components/visualizer/backgrounds/latent/LatentBackgroundSettingsCard';
import { MonetBackgroundSettingsCard } from '@/components/visualizer/backgrounds/monet/MonetBackgroundSettingsCard';
import NomandBackgroundSettingsCard from '@/components/visualizer/backgrounds/nomand/NomandBackgroundSettingsCard';
import SoraBackgroundSettingsCard from '@/components/visualizer/backgrounds/sora/SoraBackgroundSettingsCard';
import { clearCustomBackground, readActiveScope, readCustomBackground, saveCustomBackground, subscribeActiveScope, type BackgroundScope } from '~/model/customBackground';
import { useSettingsStore } from '~/model/settings';
import { bridgeOn, getBridge } from '~/bridge';

export type VisualizerBackgroundMode = 'common' | 'monet' | 'nomand' | 'latent' | 'url' | 'sora';

/**
 * 把「自定义背景图」的动作（图 + 上传 + 清空）喂给上游卡片。
 *
 * 范围选择那一行**不在这里**：它由 `vite.config.ts` 的 surgery 插进上游卡片的「背景来源」组内部
 * （见 `chrome/SpwCustomBackgroundScope.tsx`），与「背景来源」「上传背景图」同属一张卡。
 * 两者通过 `model/customBackground.ts` 的 `readActiveScope` / `subscribeActiveScope` 共享
 * 「当前编辑哪一档」—— surgery 插进去的组件拿不到这里的 props，所以走 localStorage + 事件。
 */
const CustomBackgroundProvider: React.FC<{
    children: (actions: ReturnType<typeof useCustomBackgroundActions>) => React.ReactNode;
}> = ({ children }) => {
    const actions = useCustomBackgroundActions();
    return <div data-spw-custom-background-scope={actions.scope}>{children(actions)}</div>;
};

/**
 * 当前播放歌曲的 id（「当前歌曲」那一档按它取图）。
 *
 * 设置岛没有「当前歌曲」这个概念：歌是插件随 `track` 事件下发的，而本岛的 store 只管设置树。
 * 所以这里直接订阅桥接事件，不往 store 里塞一个会被持久化的字段 —— 歌是运行时状态，不该落盘。
 */
const useCurrentSongId = (): string | null => {
    const [songId, setSongId] = useState<string | null>(() => {
        const current = getBridge().inputs?.track as { id?: unknown } | null | undefined;
        return typeof current?.id === 'string' && current.id.length > 0 ? current.id : null;
    });
    useEffect(() => {
        const read = (payload: unknown) => {
            const id = (payload as { id?: unknown } | null)?.id;
            setSongId(typeof id === 'string' && id.length > 0 ? id : null);
        };
        const off = bridgeOn('track', read);
        return off;
    }, []);
    return songId;
};

/**
 * 自定义背景图的动作，喂给莫奈 / 漫游的「背景来源」卡。
 *
 * 上游那两张卡靠 `onUploadMonetBackgroundImage` / `onClearMonetBackgroundImage` 传图，而它们的
 * 默认实现（`monetBackgroundImageActions` + `services/visualizerImageAsset`）在注入页里落在空桩上。
 * 这里换成 `~/model/customBackground`：图存进本岛自己的 IndexedDB，发布器再把它塞进
 * `config.background.customImage`，渲染器就拿到了 —— 与上游 OBS 场景走的是同一条通路。
 *
 * 三档范围（全局 / 当前样式 / 当前歌曲）中，后两档可以同时开启；哪一档生效由
 * `resolveBackgroundScope` 按 **歌曲 > 样式 > 全局** 决定，卡片只负责编辑它们。
 */
const useCustomBackgroundActions = () => {
    const styleId = useSettingsStore(state => state.visualizerMode);
    const songId = useCurrentSongId();
    /* 当前编辑哪一档：与 SpwCustomBackgroundScope（surgery 插进卡片的那一行）共享同一个 localStorage 键。 */
    const [scope, setScope] = useState<BackgroundScope>(() => readActiveScope());
    useEffect(() => subscribeActiveScope(setScope), []);
    const [image, setImage] = useState<{ id: string; name: string; url: string } | null>(null);
    const [loading, setLoading] = useState(true);

    /** 当前这一档绑定的目标 id（全局档是 null）。 */
    const target = scope === 'global' ? null : scope === 'style' ? styleId : songId;

    /* 切档时只认**最后一次**请求的结果。
     *
     * `alive` 标志（cleanup 里置 false）挡不住真正的竞态：切档 A→B 时，A 的 IndexedDB 读可能比 B
     * 晚完成，而 A 的 cleanup 已经跑过、B 的请求已经发出 —— 两次读都在飞，先发后到就会把界面
     * 停在上一档的图上（实测：切到「全局」仍显示「当前歌曲」那张 song.png）。序号单调递增，
     * 回调只认自己的序号，晚到的一律丢弃。 */
    const requestSeq = useRef(0);

    const reload = useCallback((nextScope: BackgroundScope, nextTarget: string | null) => {
        const seq = ++requestSeq.current;
        setLoading(true);
        void readCustomBackground(nextScope, nextTarget).then(stored => {
            if (seq !== requestSeq.current) return;
            setImage(stored === null ? null : { id: 'spw-custom-background', name: stored.name, url: stored.url });
            setLoading(false);
        });
    }, []);

    useEffect(() => {
        reload(scope, target);
        // 卸载时让在飞的读取失效。
        return () => { requestSeq.current += 1; };
    }, [scope, target, reload]);

    const onUpload = useCallback(async (files: File[]) => {
        const file = files[0];
        if (!file) return { ok: false, error: '没有选择文件' };
        setLoading(true);
        const result = await saveCustomBackground(file, scope, target);
        if (result.ok) {
            const stored = await readCustomBackground(scope, target);
            setImage(stored === null ? null : { id: 'spw-custom-background', name: stored.name, url: stored.url });
        }
        setLoading(false);
        return result;
    }, [scope, target]);
    const onClear = useCallback(async () => {
        setLoading(true);
        await clearCustomBackground(scope, target);
        setImage(null);
        setLoading(false);
    }, [scope, target]);

    return { scope, setScope, image, loading, onUpload, onClear };
};

export const DEFAULT_VISUALIZER_BACKGROUND_MODE: VisualizerBackgroundMode = 'latent';

interface BackgroundEntry {
    mode: VisualizerBackgroundMode;
    order: number;
    labelKey: string;
    labelFallback: string;
    /** The mode's 22px line glyph, copied from its entry.tsx; the picture draws it when no live
     * background can be rendered (exactly Folia's PictureFrame fallback). */
    glyph: React.ReactNode;
    renderSettingsPanel?: (props: any) => React.ReactNode;
    resetSettings?: (actions?: any) => void;
}

const glyph = (children: React.ReactNode): React.ReactNode => (
    <svg
        width={22}
        height={22}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        {children}
    </svg>
);

const drag = (props: any) => ({
    onSliderPointerDown: props.onSliderPointerDown,
    onSliderCommit: props.onSliderCommit,
});

const entries: BackgroundEntry[] = [
    {
        mode: 'common',
        order: 10,
        labelKey: 'options.visualizerBackgroundModeCommon',
        labelFallback: '通用',
        glyph: glyph(
            <>
                <path d="M4 17l5-8 5 8z" />
                <circle cx="17.5" cy="8.5" r="3" opacity="0.55" />
            </>
        ),
        renderSettingsPanel: props => <CommonBackgroundSettingsCard {...props} />,
        resetSettings: actions => {
            actions?.common?.onOpacityChange?.(0.75);
            actions?.common?.onCoverColorChange?.(false);
            actions?.common?.onDisableVignetteChange?.(false);
            actions?.common?.onDisableGeometricChange?.(false);
        },
    },
    {
        mode: 'monet',
        order: 20,
        labelKey: 'options.visualizerBackgroundModeMonet',
        labelFallback: '莫奈',
        glyph: glyph(
            <>
                <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
                <path d="M20.5 8.5L8 19.5" opacity="0.55" />
            </>
        ),
        renderSettingsPanel: props => (
            <CustomBackgroundProvider>
                {({ image, loading, onUpload, onClear, scope }) => (
                    <MonetBackgroundSettingsCard
                        /* key 让切档时重挂载：上游卡片把上传文件名存在自己的 eedback state 里，
                         * 不重挂就会一直显示上一档的文件名（实测切到「全局」仍显示「当前歌曲」那张）。 */
                        key={scope}
                        t={props.t}
                        tuning={props.config?.monet?.tuning ?? DEFAULT_MONET_BACKGROUND_TUNING}
                        onTuningChange={props.actions?.monet?.onTuningChange}
                        monetBackgroundImage={image}
                        onUploadMonetBackgroundImage={onUpload}
                        onClearMonetBackgroundImage={onClear}
                        isLoadingMonetBackgroundImage={loading}
                        {...drag(props)}
                    />
                )}
            </CustomBackgroundProvider>
        ),
        resetSettings: actions => actions?.monet?.onResetTuning?.(),
    },
    {
        mode: 'nomand',
        order: 30,
        labelKey: 'options.visualizerBackgroundModeNomand',
        labelFallback: '漫游',
        glyph: glyph(
            <>
                <rect x="4" y="4" width="6.5" height="6.5" rx="0.8" />
                <rect x="13.5" y="4" width="6.5" height="6.5" rx="0.8" opacity="0.45" />
                <rect x="4" y="13.5" width="6.5" height="6.5" rx="0.8" opacity="0.45" />
                <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="0.8" />
            </>
        ),
        renderSettingsPanel: props => (
            <CustomBackgroundProvider>
                {({ image, loading, onUpload, onClear, scope }) => (
                    <NomandBackgroundSettingsCard
                        /* 同莫奈：切档重挂载，清掉卡片自己的 feedback state。 */
                        key={scope}
                        t={props.t}
                        tuning={props.config?.nomand?.tuning ?? DEFAULT_NOMAND_BACKGROUND_TUNING}
                        onTuningChange={props.actions?.nomand?.onTuningChange}
                        monetBackgroundImage={image}
                        onUploadMonetBackgroundImage={onUpload}
                        onClearMonetBackgroundImage={onClear}
                        isLoadingMonetBackgroundImage={loading}
                        {...drag(props)}
                    />
                )}
            </CustomBackgroundProvider>
        ),
        resetSettings: actions => actions?.nomand?.onResetTuning?.(),
    },
    {
        mode: 'latent',
        order: 35,
        labelKey: 'options.visualizerBackgroundModeLatent',
        labelFallback: '隐现',
        glyph: glyph(
            <>
                <path d="M4.5 7.5h.01M9 7.5h.01M13.5 7.5h.01M18 7.5h.01" strokeWidth="2.2" opacity="0.55" />
                <path d="M3 15c3-3.5 6-3.5 9 0s6 3.5 9 0" />
            </>
        ),
        renderSettingsPanel: props => (
            <LatentBackgroundSettingsCard
                t={props.t}
                tuning={props.config?.latent?.tuning ?? DEFAULT_LATENT_BACKGROUND_TUNING}
                onTuningChange={props.actions?.latent?.onTuningChange}
                {...drag(props)}
            />
        ),
        resetSettings: actions => actions?.latent?.onResetTuning?.(),
    },
    {
        mode: 'url',
        order: 40,
        labelKey: 'options.visualizerBackgroundModeUrl',
        labelFallback: '嵌入',
        glyph: glyph(
            <>
                <rect x="3.5" y="5" width="17" height="14" rx="2" />
                <path d="M3.5 9.5h17" opacity="0.55" />
            </>
        ),
    },
    {
        mode: 'sora',
        order: 50,
        labelKey: 'options.visualizerBackgroundModeSora',
        labelFallback: '空',
        glyph: glyph(
            <>
                <path d="M12 5.5l1.2 2.9 2.9 1.2-2.9 1.2L12 13.7l-1.2-2.9-2.9-1.2 2.9-1.2z" />
                <path d="M5.5 16.5h.01M18 15.5h.01M7 7h.01" strokeWidth="2.2" opacity="0.5" />
            </>
        ),
        renderSettingsPanel: props => (
            <SoraBackgroundSettingsCard
                t={props.t}
                tuning={props.config?.sora?.tuning ?? DEFAULT_SORA_BACKGROUND_TUNING}
                onTuningChange={props.actions?.sora?.onTuningChange}
            />
        ),
        resetSettings: actions => actions?.sora?.onResetTuning?.(),
    },
];

export const VISUALIZER_BACKGROUND_REGISTRY = entries;

export const hasVisualizerBackgroundMode = (mode: string): mode is VisualizerBackgroundMode =>
    entries.some(entry => entry.mode === mode);

export const getVisualizerBackgroundRegistryEntry = (mode: string): BackgroundEntry =>
    entries.find(entry => entry.mode === mode) ?? entries[0];

export const getVisualizerBackgroundModeLabel = (mode: string, t: (key: string) => string): string => {
    const entry = entries.find(item => item.mode === mode);
    if (!entry) return mode;
    return t(entry.labelKey) || entry.labelFallback;
};
