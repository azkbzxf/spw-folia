/* issue #23 续 · 随机池要能抽到模组样式。
 *
 * 上游的 `RandomPoolGroup` 用 `BUILTIN_MODES.has(entry.mode)` 把模组样式**挡在池外**
 * （`src/components/visualizer/random/useRandomPool.ts:16,28`），所以「随机歌词样式」永远只在内置的
 * 18 个里挑。用户要的是「随机也要适配模组」，于是这里用一个同形的替换件：同一个 `Group` / `Row` /
 * `PictureChecks` / `drawRandomPoolChoice`，只是池子的成员从「全部内置」变成「内置 + 已装且启用的
 * 模组样式」。
 *
 * ## 为什么是替换整个组，而不是给上游打补丁
 *
 * `RandomPoolGroup` 的池子、全选、计数、canReroll 四处都写死了 `BUILTIN_VISUALIZER_MODES`
 * （见上面那个文件），改一处不够；而 `work/` 是只读的上游检出，定制只能落在本仓库
 * （`docs/upstream-sync.md` §1）。`vite.config.ts` 的 SETTINGS_SURGERY 本来就有一个替换
 * `RandomPoolGroup` 的插件位，这里顺着它换成本组件。
 *
 * ## 模组样式怎么进来
 *
 * `useInjectedMods()` 给出**已装且启用**的模组样式（`normalizeModStyles` 已经滤掉禁用的模组）。
 * 它们的 mode 形如 `mod:<modId>:<vizId>`，直接当 `PictureChecks` 的 value 用 —— 那个组件对 value
 * 只要求是字符串。字形走上游的 `VisualizerModeGlyph`，它对未登记的模式回落到通用字形，不会崩。
 *
 * ## 池子里的模组项失效了怎么办
 *
 * 模组被卸载/禁用后，`randomVisualizerModes` 里可能还留着它的 mode。**不在这里自动剔除**：
 * 归一化是纯函数（`normalizeRandomModes`），而设置树是异步注入的；在清单到达前剔除会把用户
 * 勾选的模组项永久清掉。真正抽到它时 `pickRandomMode` 会挑到它，页面渲染时上游 registry 认不得
 * 会回落 —— 那是既有的「选了但用不了」处理路径（`readMissingFoliumSelections`），不是这里新增的问题。
 */
import React, { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Group, PictureChecks, Row, Value, type SettingsGroupDef } from '@/components/modal/settings/kit';
import { drawRandomPoolChoice } from '@/components/visualizer/random/lyricStyleChoices';
import { getVisualizerModeLabel, VISUALIZER_REGISTRY } from '@/components/visualizer/registry';
import { BUILTIN_VISUALIZER_MODES } from '@/types/visualizerModes';
import type { VisualizerMode } from '@/types';
import { setStatusMessage } from '@/stores/useStatusMessageStore';
import { useInjectedMods, useModStyles } from '~/model/useInjectedMods';
import { isModStyleMode } from '~/model/modStyles';
import { ALL_UNCHECKED_MARKER, pickRandomMode, useSettingsStore, type StyleMode } from '~/model/settings';

/** 组定义与上游同名（`random-visualizer-modes`），这样它接替上游那一组时 id 不变。 */
const GROUP: SettingsGroupDef = { id: 'random-visualizer-modes', titleKey: 'options.randomPool' };

/** 池子里的一项：内置样式或 `mod:<modId>:<vizId>`。`PictureChecks` 只要求是字符串。 */
type PoolValue = StyleMode | string;

const BUILTIN_SET: ReadonlySet<string> = new Set<string>(BUILTIN_VISUALIZER_MODES);

const SpwRandomPoolGroup: React.FC = () => {
    const { t } = useTranslation();
    const gridRef = useRef<HTMLDivElement>(null);

    const modes = useSettingsStore(state => state.randomVisualizerModes);
    const setModes = useSettingsStore(state => state.handleSetRandomVisualizerModes);
    /* 当前这首歌画的是哪一样式：就是 store 的 `visualizerMode`（内置 id 或 `mod:` 串）。
     * 它同时是发布出去的 `styleId`，所以这一行永远与画面同步。 */
    const current = useSettingsStore(state => state.visualizerMode);
    const setMode = useSettingsStore(state => state.handleSetVisualizerMode);

    /* 已装且启用的模组样式（`useModStyles` 内部走 `normalizeModStyles`，已滤掉禁用的模组）。
     * 两段式调用是这个小 hook 的既有形状：`useInjectedMods` 给清单，`useModStyles` 从清单+注册表
     * 算出格子。不要为了「一步到位」把它们合成一个 —— 货架也依赖同一个拆分（`useModStyles` 被
     * 货架与这里共用，合成会多算一次）。 */
    const mods = useInjectedMods();
    const modStyles = useModStyles(mods);

    const options = useMemo(() => {
        const builtin = VISUALIZER_REGISTRY
            .filter(entry => BUILTIN_SET.has(entry.mode))
            .map(entry => ({ value: entry.mode as PoolValue, label: getVisualizerModeLabel(entry.mode as VisualizerMode, t) }));
        /* 模组样式排在后面：内置是用户最熟的部分，模组是「额外可抽的」，混在一起会让池子每次
         * 装/卸模组都变一次形状。 */
        const mods = modStyles.map(entry => ({ value: entry.mode as unknown as PoolValue, label: entry.label }));
        return [...builtin, ...mods];
    }, [t, modStyles]);

    const everyValue = useMemo(() => options.map(option => option.value), [options]);
    const allOn = everyValue.length > 0 && everyValue.every(value => modes.includes(value as StyleMode));
    /* `normalizeRandomModes` 把「一项都没勾」归一化成「全部内置」（与上游语义一致），所以
     * store 里的 `modes` 永远不会是空数组。全不选写的是哨兵值 `ALL_UNCHECKED_MARKER`（见
     * `model/settings.ts`），按钮是否灰掉要按这个标记判，不能看 `modes.length`。 */
    const noneOn = modes.includes(ALL_UNCHECKED_MARKER as StyleMode);
    /** 显示「已选 x/N」时哨兵不算一项（存的是它，但界面上是 0 项被勾）。 */
    const selectedCount = noneOn ? 0 : modes.length;

    /** 池子里除当前样式外还有别的（才有得换）。
     *  全不选后没有显式勾选项，自然也没有可换的（画面停在最后一次抽到的样式上）。 */
    const canReroll = !noneOn && modes.some(entry => (entry as string) !== (current as string));

    /* 「当前样式」这一行的名字：模组样式不能走上游 `getVisualizerModeLabel` —— 那个函数在这个
     * bundle 的 registry 里查不到模组 entry，会回落到 classic 的名字（显示成「古典」）。 */
    const currentLabel = isModStyleMode(current)
        ? (modStyles.find(entry => entry.mode === current)?.label ?? current)
        : getVisualizerModeLabel(current as VisualizerMode, t);

    return (
        <div data-spw-random-pool="true">
            <Group
                def={GROUP}
                action={(
                    <span className="flex items-center gap-1.5">
                        <span className="text-xs text-[color:var(--st-t3)]">
                            {t('options.randomPoolCount', { selected: selectedCount, total: everyValue.length })}
                        </span>
                        <Button
                            variant="quiet"
                            disabled={allOn}
                            onClick={() => {
                                gridRef.current?.querySelector<HTMLElement>('[data-value][tabindex="0"]')?.focus();
                                setModes(everyValue as StyleMode[]);
                            }}
                        >
                            {t('options.randomVisualizerSelectAll')}
                        </Button>
                        {/* 全不选 = **清空勾选，但留在随机池界面**。
                         *
                         * 不关随机开关：开关一关，上游 `VisPlaygroundSettingsPanel` 就把随机池
                         * 换成普通样式货架（`activeSection === 'visualizer' && randomEnabled`），
                         * 用户正在看的池子会「跳到别的样式」。全不选只清池子，画面停在最后一次
                         * 抽到的样式上，仍可继续在池里勾选 / 换一个。
                         *
                         * `normalizeRandomModes` 把空池当成「全部内置」（与上游一致），所以这里
                         * 写的是哨兵 `ALL_UNCHECKED_MARKER`，归一化会原样保留它、不展开成全量；
                         * `PictureChecks` 的 `value` 不认识这个值，于是所有格子都不亮。
                         * 想重新抽样式时勾几项即可；勾满则回到全选。
                         *
                         * `least={1}` 会拦住「把最后一项点掉」的操作（逐项取消到 0 时给提示），
                         * 但这个按钮是**显式**要清空，所以直接写状态、绕过 PictureChecks 的守卫。 */}
                        <Button
                            variant="quiet"
                            data-spw-random-select-none="true"
                            disabled={noneOn}
                            onClick={() => setModes([ALL_UNCHECKED_MARKER as StyleMode])}
                        >
                            {t('options.randomVisualizerSelectNone')}
                        </Button>
                    </span>
                )}
                foot={t('options.randomPoolDesc')}
            >
                <Row label={t('options.randomVisualizerCurrentStyle')}>
                    <Value>{currentLabel}</Value>
                </Row>
                <div ref={gridRef} className="pb-3 pt-1">
                    <PictureChecks<PoolValue>
                        value={modes as PoolValue[]}
                        options={options}
                        picture={drawRandomPoolChoice as (value: PoolValue, state: unknown) => React.ReactNode}
                        columns={4}
                        compact
                        onChange={next => setModes(next as StyleMode[])}
                        least={1}
                        onRefuse={() => setStatusMessage({ type: 'info', text: t('options.randomVisualizerAtLeastOne') })}
                        label={t('options.randomPool')}
                    />
                </div>
                {/* 「从池里换一个」只在随机开着时有意义，且池里得有别的样式；上游把它放在播放条上，
                    这里再放一份是因为用户多半正看着这个面板。 */}
                {canReroll ? (
                    <Row label={t('options.randomVisualizerReroll')}>
                        <Button
                            variant="quiet"
                            data-spw-random-reroll="true"
                            onClick={() => {
                                const next = pickRandomMode(modes, current as StyleMode);
                                if ((next as string) === (current as string)) return;
                                /* 内置与模组同一条路：`visualizerMode` 收得下两种值。 */
                                setMode(next, { notify: false, preserveRandom: true });
                            }}
                        >
                            {t('options.randomVisualizerReroll')}
                        </Button>
                    </Row>
                ) : null}
            </Group>
        </div>
    );
};

export default SpwRandomPoolGroup;
