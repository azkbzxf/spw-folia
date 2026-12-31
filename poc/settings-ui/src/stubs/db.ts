/* IndexedDB cache shim: Folia's visualizer image asset store (莫奈's portrait, 凝彩's layers) sits
 * on top of this database. The POC has no upload pipeline, so every cache read misses. */
export const getFromCache = async (): Promise<null> => null;

export const saveToCache = async (): Promise<void> => undefined;

export const removeFromCache = async (): Promise<void> => undefined;

/** 0.7.22: bulk cache eviction helpers that services/db re-exports. */
export const getCacheKeysByPrefix = async (): Promise<string[]> => [];

export const removeCacheEntries = async (_keys: string[]): Promise<void> => undefined;

export const removeCacheEntriesByPrefix = async (_prefixes: string[]): Promise<void> => undefined;

export const applyLocalLibrarySnapshot = async (): Promise<void> => undefined;

export const readSession = async (): Promise<null> => null;

export const clearSessionValues = async (): Promise<void> => undefined;

/* 0.8.6: more of Folia's services/db surface is reached transitively by panels (session restore,
 * Navidrome lyric match, library playback). None of it exists in the injected page: every read
 * misses and every write is a no-op, exactly like the names above. */
export const getFromCacheWithMigration = async <T>(..._args: unknown[]): Promise<T | null> => null;

export const getLocalSong = async (_id: string): Promise<undefined> => undefined;

export const getLocalSongs = async (): Promise<unknown[]> => [];

export const saveLocalSong = async (): Promise<void> => undefined;

export const saveLocalSongs = async (): Promise<void> => undefined;

export const deleteLocalSong = async (): Promise<void> => undefined;

export const deleteLocalSongs = async (): Promise<void> => undefined;

export const getCacheEntriesByPrefix = async (): Promise<unknown[]> => [];

export const getCacheEntriesByKey = async (): Promise<unknown[]> => [];

export const clearCache = async (): Promise<void> => undefined;

export const getCacheUsageByCategory = async (): Promise<Record<string, number>> => ({});

export const clearCacheByCategory = async (): Promise<void> => undefined;

export const clearAllData = async (): Promise<void> => undefined;

export const saveSessionData = async (): Promise<void> => undefined;

export const getSessionData = async (): Promise<Record<string, unknown>> => ({});

export const clearSession = async (): Promise<void> => undefined;

export const getThemeRegistryEntries = async (): Promise<unknown[]> => [];

export const upsertThemeRegistryEntries = async (): Promise<void> => undefined;

export const saveDirHandles = async (): Promise<string[] | null> => null;

export const getDirHandles = async (): Promise<Record<string, unknown>> => ({});

export const deleteDirHandle = async (): Promise<boolean> => false;

export const saveLocalLibrarySnapshot = async (): Promise<void> => undefined;

export const getLocalLibrarySnapshot = async (): Promise<null> => null;

export const deleteLocalLibrarySnapshot = async (): Promise<void> => undefined;
