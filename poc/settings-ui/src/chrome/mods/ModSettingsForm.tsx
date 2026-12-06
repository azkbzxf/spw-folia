/* 模组样式的设置面板（按**数据**自绘，值走播放页自己的参数 store）。
 *
 * ## 为什么不能直接渲染上游的 `FoliumSettingsCard`
 *
 * 上游给每个模组样式挂的 `renderSettingsPanel` 是一个 **React 组件函数**，它属于**播放页的
 * bundle**；设置岛是另一个 bundle（同一份 document，但模块实例、React 副本都不共享）。
 * 把播放页的组件拿到岛上渲染 = 在同一个树里用两份 React，hooks 会直接失效。
 *
 * ## 所以：schema 自绘 + settingsAccess 直连
 *
 * - **schema**（key / type / defaultValue / min / max / step / label / group）是纯数据，
 *   `ModHostActivator` 已经把它发布在 `window.__SPW_FOLIA_MOD_VISUALIZERS__` 的条目上；
 * - **值/写入**走上游自己的 `settingsAccess`（`createFoliumParamAccess` 的返回值），
 *   activator 把它挂在同一个条目上（`ModStyleEntry.settingsAccess`）。模组 `ctx.getSettings()`
 *   读的就是这个对象 —— 所以岛上 `set()` 之后**立刻**作用到渲染，持久化也由上游参数 store
 *   写 `folia_folium_params_v1`，不存在第二份存储、也不需要插件转发。
 *
 * 之前两版都错在这里：一版试图跨 bundle 复用上游组件（面板永远为空），一版把值交给插件另存
 * （显示能改、渲染不生效）。现在没有第三份数据。
 *
 * ## 只覆盖生态里真实出现的类型
 *
 * 实测 43 个 visualizer 模组共 8 种类型：`number` 118、`boolean` 45、`color` 27、`select` 20、
 * `text` 6，以及 `json_object` / `secret` / `font` 各 1。前五种画成原生控件；后三种（以及任何
 * 未来新增的未知类型）**显式说明不支持**，而不是画一个假控件 —— 假控件比没有更糟：用户会以为
 * 自己能调，实际改了不生效。
 */
import React, { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { ModSettingAccess, ModSettingSpec } from '~/model/modStyles';

/** 我们画得出控件的类型。其余类型走「不支持」提示。 */
const RENDERABLE = new Set(['number', 'boolean', 'color', 'select', 'text']);

/** `access` 还没就绪时 `useSyncExternalStore` 的稳定快照（每次渲染必须是同一个引用）。 */
const EMPTY_VALUES: Readonly<Record<string, unknown>> = Object.freeze({});

export interface ModSettingsFormProps {
    /** 模组的显示名（卡片标题）。 */
    modName: string;
    /** 模组声明的设置项（纯数据，来自 activator）。 */
    specs: readonly ModSettingSpec[];
    /** 播放页那份参数 store 的读写句柄；`null` = activator 还没发布这个模组。 */
    access: ModSettingAccess | null;
    /** 模组是否另带自定义面板（只在说明里提一句，不尝试内嵌）。 */
    hasCustomPanel?: boolean;
}

/** 取一个 spec 的当前值：access 里显式的值优先，其次 schema 默认值。 */
const valueOf = (spec: ModSettingSpec, values: Readonly<Record<string, unknown>>): unknown => {
    const explicit = values[spec.key];
    if (explicit !== undefined) return explicit;
    return spec.defaultValue;
};

/** 一个多语言 label（`{ 'zh-CN': …, en: … }` 或纯字符串）→ 当前语言的字符串。 */
const textOf = (label: unknown, language: string, fallback: string): string => {
    if (typeof label === 'string') return label || fallback;
    if (label && typeof label === 'object') {
        const map = label as Record<string, unknown>;
        const zh = map['zh-CN'];
        const en = map.en;
        if (language.startsWith('zh') && typeof zh === 'string' && zh) return zh;
        if (typeof en === 'string' && en) return en;
        if (typeof zh === 'string' && zh) return zh;
    }
    return fallback;
};

/** `select` 的选项：`[{ value, label }]`，label 也可能是多语言对象。 */
const optionsOf = (spec: ModSettingSpec, language: string): Array<{ value: string; label: string }> => {
    if (!Array.isArray(spec.options)) return [];
    return spec.options.flatMap((item): Array<{ value: string; label: string }> => {
        if (!item || typeof item !== 'object') return [];
        const raw = item as Record<string, unknown>;
        const value = typeof raw.value === 'string' ? raw.value : (typeof raw.value === 'number' ? String(raw.value) : '');
        if (value === '') return [];
        return [{ value, label: textOf(raw.label, language, value) }];
    });
};

const ModSettingsForm: React.FC<ModSettingsFormProps> = ({ modName, specs, access, hasCustomPanel = false }) => {
    const { i18n } = useTranslation();
    const language = i18n.language || 'zh-CN';

    /* 值直接订阅播放页的参数 store：模组自己改值、或另一处（Folia 原界面）改值，这里都会跟着变。
     * `access.get()` 在上游是「按存储身份缓存」的稳定对象，所以不会每帧产生新快照。 */
    const subscribe = useCallback(
        (onStoreChange: () => void) => (access ? access.onChange(onStoreChange) : () => undefined),
        [access],
    );
    const getSnapshot = useCallback(() => (access ? access.get() : EMPTY_VALUES), [access]);
    const values = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

    /* 按 `group` 分组：模组的 schema 用 group 把控件分成「歌词 / 画面 / 动效」这类小节。
     * 没有 group 的项归到一个无名组，排在最后。顺序保持 schema 里的原序（那是作者的意图）。 */
    const groups = useMemo(() => {
        const order: string[] = [];
        const byGroup = new Map<string, ModSettingSpec[]>();
        for (const spec of specs) {
            const key = typeof spec.group === 'object' && spec.group !== null
                ? textOf(spec.group, language, '')
                : (typeof spec.group === 'string' ? spec.group : '');
            const name = key || '';
            if (!byGroup.has(name)) {
                byGroup.set(name, []);
                order.push(name);
            }
            byGroup.get(name)!.push(spec);
        }
        return order.map(name => ({ name, specs: byGroup.get(name)! }));
    }, [specs, language]);

    const setValue = useCallback((spec: ModSettingSpec, next: unknown) => {
        access?.set({ [spec.key]: next });
    }, [access]);

    if (specs.length === 0) {
        return (
            <div className="py-10 text-center" data-spw-mod-settings-empty="true">
                <p className="text-[13px] text-[color:var(--st-t3)]">
                    {hasCustomPanel
                        ? '这个模组使用自己的设置面板，本插件无法内嵌；请到 Folia 主界面的设置里调整。'
                        : '这个模组没有声明可调参数。'}
                </p>
            </div>
        );
    }

    const disabled = access === null;

    return (
        <div className="flex flex-col gap-4" data-spw-mod-settings={modName} data-spw-mod-settings-count={specs.length}>
            {disabled ? (
                <p
                    className="rounded-lg border border-[color:var(--st-line2)] bg-[var(--st-fill)] px-2.5 py-2 text-[11.5px] leading-[17px] text-[color:var(--st-t3)]"
                    data-spw-mod-settings-unavailable="true"
                >
                    参数通道还没就绪（模组仍在加载）。这里先显示模组声明的默认值，稍后重开设置页即可调整。
                </p>
            ) : null}
            {groups.map(group => (
                <section key={group.name || '_ungrouped'} className="flex flex-col gap-2">
                    {group.name ? (
                        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-[color:var(--st-t2)]">
                            {group.name}
                        </h4>
                    ) : null}
                    {group.specs.map(spec => {
                        const label = textOf(spec.label, language, spec.key);
                        const description = textOf(spec.description, language, '');
                        const current = valueOf(spec, values);
                        const supported = RENDERABLE.has(spec.type);
                        return (
                            <div
                                key={spec.key}
                                className="flex flex-col gap-1 rounded-lg bg-[var(--st-fill)] px-2.5 py-2"
                                data-spw-mod-setting={spec.key}
                                data-spw-mod-setting-type={spec.type}
                            >
                                <div className="flex items-center gap-2">
                                    <span className="min-w-0 flex-1 truncate text-[12.5px] text-[color:var(--st-t1)]">{label}</span>
                                    {!supported ? (
                                        <span
                                            className="shrink-0 rounded-full border border-[color:var(--st-line2)] px-1.5 py-px text-[10px] text-[color:var(--st-t3)]"
                                            title={`类型 ${spec.type} 暂不支持在本插件里编辑`}
                                        >
                                            {spec.type}
                                        </span>
                                    ) : spec.type === 'boolean' ? (
                                        <input
                                            type="checkbox"
                                            checked={current === true}
                                            disabled={disabled}
                                            onChange={event => setValue(spec, event.target.checked)}
                                            className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--st-accent)]"
                                        />
                                    ) : spec.type === 'color' ? (
                                        <input
                                            type="color"
                                            value={typeof current === 'string' && /^#[0-9a-f]{3,8}$/i.test(current) ? current : '#ffffff'}
                                            disabled={disabled}
                                            onChange={event => setValue(spec, event.target.value)}
                                            className="h-6 w-10 shrink-0 cursor-pointer rounded border border-[color:var(--st-line2)] bg-transparent"
                                        />
                                    ) : spec.type === 'select' ? (
                                        <select
                                            value={typeof current === 'string' ? current : ''}
                                            disabled={disabled}
                                            onChange={event => setValue(spec, event.target.value)}
                                            style={{ colorScheme: 'dark' }}
                                            className="h-6 max-w-[140px] shrink-0 cursor-pointer rounded-md bg-[var(--st-fill2)] px-1 text-[11px] text-[color:var(--st-t1)] outline-none"
                                        >
                                            {optionsOf(spec, language).map(option => (
                                                <option key={option.value} value={option.value} style={{ backgroundColor: '#2b2b30', color: '#f4f4f5' }}>
                                                    {option.label}
                                                </option>
                                            ))}
                                        </select>
                                    ) : spec.type === 'text' ? (
                                        <input
                                            type="text"
                                            value={typeof current === 'string' ? current : ''}
                                            disabled={disabled}
                                            onChange={event => setValue(spec, event.target.value)}
                                            className="h-6 w-[120px] shrink-0 rounded-md bg-[var(--st-fill2)] px-1.5 text-[11px] text-[color:var(--st-t1)] outline-none"
                                        />
                                    ) : null}
                                </div>
                                {spec.type === 'number' ? (
                                    <div className="flex items-center gap-2">
                                        <input
                                            type="range"
                                            min={typeof spec.min === 'number' ? spec.min : 0}
                                            max={typeof spec.max === 'number' ? spec.max : 1}
                                            step={typeof spec.step === 'number' ? spec.step : 0.01}
                                            value={typeof current === 'number' ? current : 0}
                                            disabled={disabled}
                                            onChange={event => setValue(spec, Number(event.target.value))}
                                            className="min-w-0 flex-1 accent-[var(--st-accent)]"
                                        />
                                        <span className="w-10 shrink-0 text-right font-mono text-[11px] text-[color:var(--st-t2)]">
                                            {typeof current === 'number' ? current.toFixed(2) : '—'}
                                        </span>
                                    </div>
                                ) : null}
                                {description ? (
                                    <span className="text-[10.5px] leading-[15px] text-[color:var(--st-t3)]">{description}</span>
                                ) : null}
                            </div>
                        );
                    })}
                </section>
            ))}
            {access?.reset ? (
                <button
                    type="button"
                    onClick={() => access.reset?.()}
                    className="self-start text-[11px] text-[color:var(--st-t3)] underline hover:text-[color:var(--st-t1)]"
                    data-spw-mod-settings-reset="true"
                >
                    恢复默认
                </button>
            ) : null}
        </div>
    );
};

export default ModSettingsForm;
