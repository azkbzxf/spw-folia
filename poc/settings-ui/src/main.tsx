/* Injected entry: the host loads this module (settings-ui.js from the mapped virtual host) after
 * Shim.js, then it mounts either the settings island or the market-only window.
 *
 * Two shells, one bundle: `?market=1` means the host opened `mod-market.html` on purpose (issue #23
 * second round: 「商店不再依赖 folia 的主界面」), so only `ModMarketPanel` is rendered. Everything
 * else — the settings window, the player chrome, the hit-region reporting — belongs to the player
 * page and must not exist in that window. See `src/market/mountMarketWindow.tsx` for why this is a
 * branch instead of a second vite entry. */
import './app.css';
import './i18n';
import { installStyleMemory } from './model/styleMemory';
import { mountSettingsUi } from './mount';
import { isMarketWindow, mountMarketWindow } from './market/mountMarketWindow';

/* 「记住上一次使用的歌词样式」：首帧缓存（styleCache）+ 失效校验（reconcile）都在模块加载时
 * 装好，不等任何组件挂载。现在它只有**一个**值（`visualizerMode` == 设置树的 `styleId`），
 * 所以没有「内置/模组两份值谁优先」的合成，也没有异步恢复需要等模组清单。 */
installStyleMemory();

if (isMarketWindow()) mountMarketWindow();
else mountSettingsUi();
