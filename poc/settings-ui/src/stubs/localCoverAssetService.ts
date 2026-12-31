/* Local cover assets: the injected settings page has no local music library, so the cover cache
 * pipeline is inert. Folia's library services link against these names; they simply no-op here. */
export const initLocalCoverAssets = async (): Promise<void> => undefined;

export const cancelLocalCoverAssetMigration = (): void => undefined;

export const resetLocalCoverAssetRuntime = (): void => undefined;

export const migrateLegacyLocalCoverAssetsInBackground = async (): Promise<void> => undefined;

export const deleteUnreferencedLocalCoverAssets = async (): Promise<void> => undefined;

export const getLocalCoverAssetUrl = async (): Promise<null> => null;

export const clearLocalCoverAssets = async (): Promise<void> => undefined;

/* 0.8.6: names reached transitively from local-library panels; the injected page has no local
 * library or cover staging, so songs pass through untouched and staging is rejected. */
export const prepareLocalSongsCoverAssets = async <T>(songs: T): Promise<T> => songs;

export const stageLocalCoverAsset = (): boolean => false;

export const prepareLocalCoverBlob = async (): Promise<null> => null;
