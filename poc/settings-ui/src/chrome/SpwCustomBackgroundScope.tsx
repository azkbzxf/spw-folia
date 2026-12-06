/* 自定义背景图的「作用范围」行：全局 / 当前样式 / 当前歌曲。
 *
 * ## 为什么是一个单独的组件
 *
 * 它由 `vite.config.ts` 的 surgery 插进上游莫奈 / 漫游「背景来源」组的**内部**，与
 * 「背景来源」「上传背景图」同一张卡 —— 三者回答的是同一个问题（这张图给谁用、从哪来、是哪张），
 * 分成两张卡用户要读两处才知道自己在改哪一档。
 *
 * ## 三档没有开关
 *
 * 某一档存着图就算它生效，清掉图就等于关掉它。用户只有一个动作（放图 / 清图），
 * 不必再理解「图还在但开关关着」这种中间态。
 *
 * ## 与卡片怎么通信
 *
 * 卡片（`stubs/backgrounds.tsx` 的 `CustomBackgroundProvider`）负责图与上传，这里只负责「当前
 * 编辑哪一档」。两者通过 `model/customBackground.ts` 的 localStorage 键 + 自定义事件同步：
 * 这个组件是 surgery 插进去的，拿不到 Provider 的 props，所以不能直接走 React context。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Row, Segmented } from '@/components/modal/settings/kit';
import { useSettingsStore, type StyleMode } from '~/model/settings';
import { getStyleEntry } from '~/model/styles';
import { readActiveScope, subscribeActiveScope, writeActiveScope, type BackgroundScope } from '~/model/customBackground';

const SpwCustomBackgroundScope: React.FC = () => {
    const { t } = useTranslation();
    const [scope, setScope] = useState<BackgroundScope>(() => readActiveScope());
    /* 背景图的「单样式」档按样式 id 存；模组样式没有这个档（key 不会命中），
     * 所以这里按内置样式类型传 —— 行为与「没有单样式图」一致，是安全的回落。 */
    const styleId = useSettingsStore(state => state.visualizerMode) as StyleMode;

    useEffect(() => subscribeActiveScope(setScope), []);

    /* 样式 id 是英文（`classic` / `sonnet`…），界面上要显示中文名。映射在 `model/styles.tsx` 的
     * `labelKey`（与左侧样式货架同一份真源），所以这里按 id 取一次再翻译。 */
    const styleEntry = getStyleEntry(styleId);
    const styleLabel = t(styleEntry.labelKey) || styleEntry.labelFallback;

    const onChange = useCallback((next: BackgroundScope) => {
        setScope(next);
        writeActiveScope(next);
    }, []);

    return (
        <div data-spw-custom-background-scope={scope}>
            <Row
                label={t('options.customBackgroundScope')}
                hint={scope === 'style'
                    ? t('options.customBackgroundScopeStyleHint', { style: styleLabel })
                    : t('options.customBackgroundScopeHint')}
            >
                <Segmented<BackgroundScope>
                    value={scope}
                    options={[
                        { value: 'global', label: t('options.customBackgroundScopeGlobal') },
                        { value: 'style', label: t('options.customBackgroundScopeStyle') },
                        { value: 'song', label: t('options.customBackgroundScopeSong') },
                    ]}
                    onChange={onChange}
                />
            </Row>
        </div>
    );
};

export default SpwCustomBackgroundScope;
