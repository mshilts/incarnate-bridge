export type LocalTerrainCell = {
    x: number;
    y: number;
    maskAssetKey: string;
};
export type LocalTerrainBatch = {
    attachmentId: string;
    mapId: string;
    viewportRevision: number;
    cells: LocalTerrainCell[];
};
export declare function parseTerrainBatch(value: unknown): LocalTerrainBatch;
export declare function validateTerrainResponse(batch: LocalTerrainBatch, value: unknown): {
    files: unknown[];
};
/** One short-lived, independently authenticated control socket; no image bytes use gameplay socket. */
export declare function fetchLocalTerrain(options: {
    host: string;
    port: number;
    account: string;
    keyLabel: string;
    keyPath: string;
    namespace: string;
}, batch: LocalTerrainBatch): Promise<{
    files: unknown[];
}>;
