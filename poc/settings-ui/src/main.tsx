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
import { installModStyleRestorer, installModStyleWriter } from './model/modStyleMemory';
import { mountSettingsUi } from './mount';
import { isMarketWindow, mountMarketWindow } from './market/mountMarketWindow';

/* 模组样式的「记住上一次选择」：**写入与恢复都在模块加载时装好**，不等任何组件挂载。
 *
 * 用户是在播放页里点货架选样式的，而设置窗（Stage）那时还没挂载；反过来，「关闭 Folia 再打开」
 * 之后的第一帧也是播放页。两次都发生在 React 组件挂载之前/之外，所以这两件事都不能挂在组件的
 * effect 上 —— 真机验证过：挂在 App 的 effect 里时，恢复代码一次都没跑（记忆键还在，画面仍是
 * 内置样式，诊断日志为空）。 */
installModStyleWriter();
installModStyleRestorer();

if (isMarketWindow()) mountMarketWindow();
else mountSettingsUi();
