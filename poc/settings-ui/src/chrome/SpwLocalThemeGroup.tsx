/* 本地色源：让用户自己决定配色从哪来 —— 一张自己的图片，或直接在调色盘里点一个背景色。
 *
 * ## 界面放在哪、为什么
 *
 * 放在「背景 → 背景来源」下面（通过 `vite.config.ts` 的 SETTINGS_SURGERY 插进上游
 * `CommonBackgroundSettingsCard` 之后）。用户对「背景来源」的预期就是「换个底色」，而取色正是
 * 这件事 —— 放在「背景类型」那一排开关里会让它看起来像第 6 种背景模式，其实它是**色源**。
 *
 * ## 三种色源，两个作用域
 *
 * 色源三选一：**封面**（默认，自动取色）／**图片**／**颜色**。
 * 作用域两档：**全局**（所有样式）／**当前样式**（只覆盖这一个，优先级更高）。
 *
 * 为什么图片与颜色**互斥**：两者都是「这个样式该用什么色」的答案，同时存在就必须再定义一套
 * 优先级，而用户心里只有一个答案 —— 他最后选的那个。互斥让每一档只有一个色源，界面上也不会
 * 出现「图还在但颜色不生效」这种要读文档才懂的状态。数据层见 `model/localTheme.ts`。
 *
 * ## 为什么上传后要显示取到的色块
 *
 * 「取色」是个看不见的过程 —— 用户选了图，画面变没变、变成什么色，必须当场给反馈。色块就是那个
 * 反馈：它能立刻回答「这张图取出来是什么颜色」，也顺带证明取色**成功了**（没有色块 = 取色失败，
 * 那时不覆盖主题，界面要如实说明）。
 *
 * ## 为什么手选色只有一个色块，却能改四个颜色
 *
 * 手选的是**背景色**这一个输入；主色/次色/强调色由它与 `themeFromSample` 按同一套规则派生，
 * 与封面取色、图片取色完全一致。想改派生出来的那几个，用下面的「派生颜色」四行逐个覆盖 ——
 * 那是**显式指定**，优先级高于任何自动派生，与选什么色源无关。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Image as ImageIcon, Trash2, Upload } from 'lucide-react';
import { Button, ColorField, Group, Row, Segmented, type SettingsGroupDef } from '@/components/modal/settings/kit';
import { useSettingsStore } from '~/model/settings';
import {
    applyLocalThemeColor,
    applyLocalThemeImage,
    clearLocalThemeColor,
    clearLocalThemeImage,
    readImageFileAsDataUrl,
    readLocalThemeColor,
    readLocalThemeColors,
    readLocalThemeImage,
    readLocalThemeOverrides,
    themeFromLocalColor,
    themeFromLocalColors,
    writeLocalThemeOverrides,
    type DerivedColorKey,
    type ThemeColorOverrides,
} from '~/model/localTheme';

const GROUP: SettingsGroupDef = { id: 'spw-local-theme', titleKey: 'options.localThemeGroup' };

/** 两档作用域。 */
type Scope = 'global' | 'style';

/** 色源三档：封面（默认）/ 图片 / 颜色。 */
type Source = 'cover' | 'image' | 'color';

/** 调色盘里给的常用色：一行中性色 + 一行偏暖的底色，够点出一个方向，不必每次开取色器。 */
const OFFERED_COLORS = [
    '#1c1b22', '#26242e', '#2f2c38', '#3a3644', '#4a4453', '#6b6478',
    '#7a4b3a', '#8f5a3c', '#a06a45', '#b8825c', '#7d5a6c', '#4e5a6b',
];

/** 可被显式覆盖的三个派生颜色，及其文案键。背景色不在此列（它就是手选色本身）。 */
const DERIVED_ROWS: ReadonlyArray<{ key: DerivedColorKey; labelKey: string }> = [
    { key: 'primaryColor', labelKey: 'options.localThemeDerivedPrimary' },
    { key: 'secondaryColor', labelKey: 'options.localThemeDerivedSecondary' },
    { key: 'accentColor', labelKey: 'options.localThemeDerivedAccent' },
];

const SpwLocalThemeGroup: React.FC = () => {
    const { t } = useTranslation();
    const styleId = useSettingsStore(state => state.visualizerMode);
    const [scope, setScope] = useState<Scope>('global');
    const [colors, setColors] = useState<string[] | null>(() => readLocalThemeColors(null));
    const [pickedColor, setPickedColor] = useState<string | null>(() => readLocalThemeColor(null));
    const [imageUrl, setImageUrl] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const [overrides, setOverrides] = useState<ThemeColorOverrides | null>(() => readLocalThemeOverrides(null));
    const inputRef = useRef<HTMLInputElement | null>(null);

    /** 当前色源派生出来的那几个颜色，用来给覆盖色块一个「还没改」的底色。 */
    const derivedPreview = (() => {
        const name = t('options.localThemeGroup');
        const theme = pickedColor !== null
            ? themeFromLocalColor(pickedColor, name)?.theme
            : colors !== null
                ? themeFromLocalColors(colors, name)?.theme
                : null;
        return theme === undefined || theme === null ? null : {
            primaryColor: theme.primaryColor,
            secondaryColor: theme.secondaryColor,
            accentColor: theme.accentColor,
        };
    })();

    /** 当前生效的色源。图片与颜色互斥，所以「有图」和「有色」不会同时成立。 */
    const source: Source = pickedColor !== null ? 'color' : (imageUrl !== null || colors !== null ? 'image' : 'cover');

    /** 切换作用域时把那一档的色源读回来。 */
    const reload = useCallback((next: Scope) => {
        const target = next === 'global' ? null : styleId;
        setColors(readLocalThemeColors(target));
        setPickedColor(readLocalThemeColor(target));
        setOverrides(readLocalThemeOverrides(target));
        setImageUrl(null);
        setNotice(null);
        void readLocalThemeImage(target).then(url => setImageUrl(url));
    }, [styleId]);

    useEffect(() => {
        reload(scope);
    }, [scope, reload]);

    const onPick = useCallback(async (file: File | null) => {
        if (!file) return;
        setBusy(true);
        setNotice(null);
        try {
            const dataUrl = await readImageFileAsDataUrl(file);
            const next = await applyLocalThemeImage(scope === 'global' ? null : styleId, dataUrl);
            setColors(next.length > 0 ? next : null);
            // 互斥：选了图，同一作用域的手选色退场（数据层已经清掉，这里同步界面）。
            setPickedColor(null);
            setImageUrl(dataUrl);
            /* 取色失败要说出来。静默「什么都没发生」会让用户以为按钮没生效，
             * 而实际原因可能是这张图太小/全透明 —— 那是他能自己处理的。 */
            if (next.length === 0) setNotice(t('options.localThemeNoColors'));
        } catch (error) {
            setNotice(`${t('options.localThemeFailed')}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setBusy(false);
        }
    }, [scope, styleId, t]);

    const onClear = useCallback(async () => {
        const target = scope === 'global' ? null : styleId;
        await clearLocalThemeImage(target);
        clearLocalThemeColor(target);
        setColors(null);
        setPickedColor(null);
        setImageUrl(null);
        setNotice(null);
    }, [scope, styleId]);

    /** 手选一个背景色：写入并把图片清掉（互斥）。 */
    const onChooseColor = useCallback(async (color: string) => {
        setNotice(null);
        await applyLocalThemeColor(scope === 'global' ? null : styleId, color);
        setPickedColor(color.toLowerCase());
        setColors(null);
        setImageUrl(null);
    }, [scope, styleId]);

    const scopeOptions: ReadonlyArray<{ value: Scope; label: string }> = [
        { value: 'global', label: t('options.localThemeScopeGlobal') },
        { value: 'style', label: t('options.localThemeScopeStyle') },
    ];

    /** 改一个派生颜色的显式覆盖。 */
    const onOverride = useCallback((key: DerivedColorKey, color: string) => {
        const target = scope === 'global' ? null : styleId;
        const next: ThemeColorOverrides = { ...(overrides ?? {}), [key]: color.toLowerCase() };
        setOverrides(next);
        writeLocalThemeOverrides(target, next);
    }, [overrides, scope, styleId]);

    /** 清掉派生颜色的覆盖，回到自动派生。 */
    const onClearOverrides = useCallback(() => {
        const target = scope === 'global' ? null : styleId;
        setOverrides(null);
        writeLocalThemeOverrides(target, null);
    }, [scope, styleId]);

    /* 色源切换器：三档里「封面」是「都不用」的意思，选它等于清掉当前作用域的本地色源。 */
    const sourceOptions: ReadonlyArray<{ value: Source; label: string }> = [
        { value: 'cover', label: t('options.localThemeSourceCover') },
        { value: 'image', label: t('options.localThemeSourceImage') },
        { value: 'color', label: t('options.localThemeSourceColor') },
    ];

    const onSourceChange = useCallback((next: Source) => {
        if (next === 'cover') {
            void onClear();
            return;
        }
        if (next === 'image') {
            // 选「图片」就是打开选图框；已有的图（如果有）保持不变。
            if (imageUrl === null) inputRef.current?.click();
            return;
        }
        // 选「颜色」：没有手选色时先给一个当前能取到的默认值，让色块立刻出现、可点。
        if (pickedColor === null) void onChooseColor(colors?.[0] ?? OFFERED_COLORS[0]);
    }, [colors, imageUrl, pickedColor, onChooseColor, onClear]);

    return (
        <div data-spw-local-theme="true" data-spw-local-theme-scope={scope} data-spw-local-theme-source={source}>
            <Group def={GROUP} foot={t('options.localThemeDesc')}>
                <Row label={t('options.localThemeScope')} hint={t('options.localThemeScopeHint')}>
                    <Segmented<Scope>
                        value={scope}
                        options={scopeOptions}
                        onChange={next => setScope(next)}
                    />
                </Row>

                <Row label={t('options.localThemeSource')} hint={t('options.localThemeSourceHint')}>
                    <Segmented<Source>
                        value={source}
                        options={sourceOptions}
                        onChange={onSourceChange}
                    />
                </Row>

                {/* 图片行：只在「图片」这一档下出现，否则它是别的色源的控件。 */}
                {source === 'image' ? (
                    <Row
                        label={t('options.localThemeImage')}
                        hint={t('options.localThemeImageHint')}
                        note={imageUrl === null ? undefined : t('options.localThemeCurrent', { style: styleId })}
                    >
                        <div className="flex items-center gap-1.5">
                            <Button
                                icon={Upload}
                                disabled={busy}
                                onClick={() => inputRef.current?.click()}
                            >
                                {busy ? t('options.localThemeReading') : t('options.localThemeUpload')}
                            </Button>
                            <Button
                                icon={Trash2}
                                variant="quiet"
                                disabled={busy || imageUrl === null}
                                onClick={() => { void onClear(); }}
                            >
                                {t('options.localThemeClear')}
                            </Button>
                        </div>
                    </Row>
                ) : null}

                {/* 颜色行：色块点开就是调色盘（上游 kit 的 ColorField，与别处的手感一致）。 */}
                {source === 'color' && pickedColor !== null ? (
                    <Row label={t('options.localThemeColor')} hint={t('options.localThemeColorHint')}>
                        <div className="flex items-center gap-1.5">
                            <ColorField
                                value={pickedColor}
                                label={t('options.localThemeColor')}
                                swatches={OFFERED_COLORS}
                                swatchesLabel={t('options.localThemeColorSwatches')}
                                onChange={color => { void onChooseColor(color); }}
                            />
                            <span className="font-mono text-[12px] uppercase text-[color:var(--st-t2)]">
                                {pickedColor}
                            </span>
                            <Button
                                icon={Trash2}
                                variant="quiet"
                                onClick={() => { void onClear(); }}
                            >
                                {t('options.localThemeClear')}
                            </Button>
                        </div>
                    </Row>
                ) : null}

                {/* 隐藏的 file input：宿主是 WebView2，`<input type=file>` 会开系统选图框。 */}
                <input
                    ref={inputRef}
                    type="file"
                    accept="image/*"
                    data-spw-local-theme-input="true"
                    className="hidden"
                    onChange={event => {
                        const file = event.target.files?.[0] ?? null;
                        event.target.value = '';
                        void onPick(file);
                    }}
                />

                {/* 取到的颜色：既是反馈也是证明。没有色块 = 这张图取不出颜色。 */}
                {colors !== null ? (
                    <Row label={t('options.localThemeColors')} hint={t('options.localThemeColorsHint')}>
                        <span className="flex items-center gap-1" data-spw-local-theme-colors="true">
                            {colors.map(color => (
                                <span
                                    key={color}
                                    title={color}
                                    className="h-5 w-5 rounded-md ring-1 ring-inset ring-white/20"
                                    style={{ backgroundColor: color }}
                                />
                            ))}
                        </span>
                    </Row>
                ) : null}

                {/* 派生颜色：四个色块各自可改。这是**显式覆盖**，优先级高于任何自动派生，
                 * 与选什么色源无关 —— 于是「手选一个背景色」不会把主色/强调色锁死。 */}
                <Row
                    label={t('options.localThemeDerived')}
                    hint={t('options.localThemeDerivedHint')}
                >
                    <div className="flex items-center gap-2" data-spw-local-theme-derived="true">
                        {DERIVED_ROWS.map(({ key, labelKey }) => (
                            <span key={key} className="flex items-center gap-1">
                                <ColorField
                                    value={overrides?.[key] ?? derivedPreview?.[key] ?? '#888888'}
                                    label={t(labelKey)}
                                    swatches={OFFERED_COLORS}
                                    swatchesLabel={t('options.localThemeColorSwatches')}
                                    onChange={color => onOverride(key, color)}
                                />
                                <span className="text-[11px] text-[color:var(--st-t3)]">{t(labelKey)}</span>
                            </span>
                        ))}
                        <Button
                            icon={Trash2}
                            variant="quiet"
                            disabled={overrides === null}
                            onClick={onClearOverrides}
                        >
                            {t('options.localThemeClear')}
                        </Button>
                    </div>
                </Row>

                {notice ? (
                    <Row label="">
                        <span className="text-[12px] text-[color:var(--st-warn)]" data-spw-local-theme-notice="true">
                            {notice}
                        </span>
                    </Row>
                ) : null}

                {source === 'cover' ? (
                    <Row label="">
                        <span className="flex items-center gap-1.5 text-[12px] text-[color:var(--st-t3)]">
                            <ImageIcon size={12} aria-hidden="true" />
                            {t('options.localThemeEmpty')}
                        </span>
                    </Row>
                ) : null}
            </Group>
        </div>
    );
};

export default SpwLocalThemeGroup;
