/* Online-music provider registry shim.
 *
 * Folia's `services/onlineMusic/providerRegistry.ts` statically imports every provider adapter
 * (netease / kugou / qq / bodian / ytm / spotify / qishui), and each of those pulls a Node-only SDK
 * plus its own worker plumbing — none of it can live in the injected settings page, which only draws
 * the settings window. The registry is what makes the adapters reachable, so stubbing it keeps the
 * whole adapter graph out of the bundle.
 *
 * With no providers registered every lookup misses and Folia's own call sites fall back to the
 * provider-neutral path (`createProviderSongMetadata`), which is the correct answer here: the host
 * app owns playback and sends finished metadata over the bridge. */
import type { OnlineMusicProvider, OnlineProviderId } from '@/types/onlineMusic';
import type { SongResult } from '@/types';

const providers = new Map<OnlineProviderId, OnlineMusicProvider>();

export const registerOnlineMusicProvider = (provider: OnlineMusicProvider): void => {
    providers.set(provider.id, provider);
};

export const unregisterOnlineMusicProvider = (providerId: OnlineProviderId): void => {
    providers.delete(providerId);
};

export const getOnlineMusicProviderRegistryVersion = (): number => 0;

export const subscribeOnlineMusicProviderRegistry = (_listener: () => void): (() => void) => () => undefined;

export const getOnlineMusicProvider = (_providerId: OnlineProviderId): OnlineMusicProvider | null => null;

export const listOnlineMusicProviders = (): OnlineMusicProvider[] => [];

export const requireOnlineMusicProvider = (providerId: OnlineProviderId): OnlineMusicProvider => {
    throw new Error(`[spw-folia] no online music provider "${providerId}" in the injected page`);
};

export const providerSupports = (): boolean => false;

export const getOnlineMusicProviderForSong = (_song: SongResult): OnlineMusicProvider | null => null;

export const keepsOwnSongAudio = (_song: SongResult): boolean => false;

export const hasProviderKeptSongAudio = async (_song: SongResult, _url: string): Promise<boolean> => false;

export const keepProviderSongAudio = async (_song: SongResult, _url: string): Promise<boolean> => false;

export const canPlayOnlineMusicSong = (_song: SongResult): boolean => false;

/** 0.7.26 (`omni.ts` imports it): the provider would sound the song in a player of its own, so the
 *  app only hands out a link. No provider is registered here, so nothing can. */
export const canPlaySongExternally = (_song: SongResult): boolean => false;

export const requireOnlineMusicProviderForSong = (song: SongResult): OnlineMusicProvider => {
    throw new Error(`[spw-folia] no online music provider for song ${String(song?.id)} in the injected page`);
};

/* ---------------------------------------------------------------------------------------------
 * 0.8.2 新增的两个导出（上游 `omni.ts:8` 与 `itemTraits.ts:2` 都按名 import）。
 *
 * 这个文件是**桩**：它冒充上游 `services/onlineMusic/providerRegistry` 把整条适配器依赖图挡在包外。
 * 上游给那个模块加导出时，桩必须同步补齐 —— 少一个就是构建期的 `MISSING_EXPORT`，而且报错指向
 * 上游文件，看起来像上游坏了。换树（`docs/upstream-sync.md`）后这类「桩与上游不同步」是最常见的
 * 断裂，先看这张 alias 表（`vite.config.ts` 的 `STUBBED`）。
 * ------------------------------------------------------------------------------------------- */

/**
 * 上游：宿主是否把这首歌的音画在**它自己的**表面上播放（`playsSongOnSurface`）。
 *
 * 这里没有任何 provider，也就没有「宿主自己的表面」这回事：返回 false，让上游走 provider 中立分支。
 */
export const playsSongOnSurface = (_song: SongResult): boolean => false;

/**
 * 上游：把一串音源 id 按固定顺序排（内置平台在前，其余按注册顺序）。
 *
 * 桩里没有注册者，**原样返回**而不是返回空数组：调用方拿它排 UI，返回空数组会让音源列表凭空消失
 * （比「顺序不对」严重得多）。类型上只需要保持 `readonly` 语义。
 */
export const sortOnlineMusicSourceIds = (ids: readonly OnlineProviderId[]): OnlineProviderId[] => [...ids];
