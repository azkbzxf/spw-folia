/* 本地图片取色：让用户选一张自己的图片，从它里面取色当主题。
 *
 * ## 界面放在哪、为什么
 *
 * 放在「背景 → 背景来源」下面（通过 `vite.config.ts` 的 SETTINGS_SURGERY 插进上游
 * `CommonBackgroundSettingsCard` 之后）。用户对「背景来源」的预期就是「换个底色」，而取色正是
 * 这件事 —— 放在「背景类型」那一排开关里会让它看起来像第 6 种背景模式，其实它是**色源**。
 *
 * ## 两档作用域用一个切换器
 *
 * 「全局」与「当前样式」两档，不是两个独立开关：用户心里只有一个「我要用这张图」，作用域只是
 * 它的范围。所以一个 Segmented + 一个上传按钮，切换作用域时显示那一档当前的图。
 *
 * ## 为什么上传后要显示取到的色块
 *
 * 「取色」是个看不见的过程 —— 用户选了图，画面变没变、变成什么色，必须当场给反馈。色块就是那个
 * 反馈：它能立刻回答「这张图取出来是什么颜色」，也顺带证明取色**成功了**（没有色块 = 取色失败，
 * 那时不覆盖主题，界面要如实说明）。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Image as ImageIcon, Trash2, Upload } from 'lucide-react';
import { Button, Group, Row, Segmented, type SettingsGroupDef } from '@/components/modal/settings/kit';
import { useSettingsStore } from '~/model/settings';
import {
    applyLocalThemeImage,
    clearLocalThemeImage,
    readImageFileAsDataUrl,
    readLocalThemeColors,
    readLocalThemeImage,
} from '~/model/localTheme';

const GROUP: SettingsGroupDef = { id: 'spw-local-theme', titleKey: 'options.localThemeGroup' };

/** 两档作用域。 */
type Scope = 'global' | 'style';

const SpwLocalThemeGroup: React.FC = () => {
    const { t } = useTranslation();
    const styleId = useSettingsStore(state => state.visualizerMode);
    const [scope, setScope] = useState<Scope>('global');
    const [colors, setColors] = useState<string[] | null>(() => readLocalThemeColors(null));
    const [imageUrl, setImageUrl] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const inputRef = useRef<HTMLInputElement | null>(null);

    /** 切换作用域时把那一档的图与色读回来。 */
    const reload = useCallback((next: Scope) => {
        const target = next === 'global' ? null : styleId;
        setColors(readLocalThemeColors(target));
        setImageUrl(null);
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
        await clearLocalThemeImage(scope === 'global' ? null : styleId);
        setColors(null);
        setImageUrl(null);
        setNotice(null);
    }, [scope, styleId]);

    const scopeOptions: ReadonlyArray<{ value: Scope; label: string }> = [
        { value: 'global', label: t('options.localThemeScopeGlobal') },
        { value: 'style', label: t('options.localThemeScopeStyle') },
    ];

    return (
        <div data-spw-local-theme="true" data-spw-local-theme-scope={scope}>
            <Group def={GROUP} foot={t('options.localThemeDesc')}>
                <Row label={t('options.localThemeScope')} hint={t('options.localThemeScopeHint')}>
                    <Segmented<Scope>
                        value={scope}
                        options={scopeOptions}
                        onChange={next => setScope(next)}
                    />
                </Row>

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

                {notice ? (
                    <Row label="">
                        <span className="text-[12px] text-[color:var(--st-warn)]" data-spw-local-theme-notice="true">
                            {notice}
                        </span>
                    </Row>
                ) : null}

                {imageUrl === null && colors === null ? (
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
