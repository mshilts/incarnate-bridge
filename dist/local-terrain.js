import net from 'node:net';
import { createHash } from 'node:crypto';
import { signPayload } from './openssh.js';
const MASK_KEY = /^terrain-mask\/[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{64}$/;
export function parseTerrainBatch(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid terrain request');
    const v = value;
    if (typeof v.attachmentId !== 'string' || !v.attachmentId || v.attachmentId.length > 128 ||
        typeof v.mapId !== 'string' || !v.mapId || v.mapId.length > 256 ||
        !Number.isSafeInteger(v.viewportRevision) || v.viewportRevision < 0 ||
        !Array.isArray(v.cells) || v.cells.length < 1 || v.cells.length > 64)
        throw new Error('Invalid terrain request');
    const seen = new Set();
    const cells = v.cells.map((raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw new Error('Invalid terrain cell');
        const c = raw;
        if (!Number.isSafeInteger(c.x) || !Number.isSafeInteger(c.y) || Math.abs(c.x) > 1_000_000 || Math.abs(c.y) > 1_000_000 ||
            typeof c.maskAssetKey !== 'string' || !MASK_KEY.test(c.maskAssetKey))
            throw new Error('Invalid terrain cell');
        const cell = { x: c.x, y: c.y, maskAssetKey: c.maskAssetKey };
        const key = `${cell.x},${cell.y},${cell.maskAssetKey}`;
        if (seen.has(key))
            throw new Error('Duplicate terrain cell');
        seen.add(key);
        return cell;
    });
    return { attachmentId: v.attachmentId, mapId: v.mapId, viewportRevision: v.viewportRevision, cells };
}
export function validateTerrainResponse(batch, value) {
    if (!value || typeof value !== 'object')
        throw new Error('Invalid terrain response');
    const v = value;
    if (v.ok !== true || v.attachmentId !== batch.attachmentId || v.mapId !== batch.mapId || v.viewportRevision !== batch.viewportRevision || !Array.isArray(v.files))
        throw new Error('Terrain response scope mismatch');
    const expected = new Set(batch.cells.map(c => c.maskAssetKey));
    if (v.files.length !== expected.size)
        throw new Error('Incomplete terrain response');
    for (const raw of v.files) {
        if (!raw || typeof raw !== 'object')
            throw new Error('Invalid terrain file');
        const f = raw;
        if (typeof f.maskAssetKey !== 'string' || !expected.delete(f.maskAssetKey) || typeof f.sha256 !== 'string' || !SHA.test(f.sha256) || typeof f.data !== 'string' || f.data.length > 350_000)
            throw new Error('Invalid terrain file');
        const bytes = Buffer.from(f.data, 'base64');
        if (bytes.toString('base64') !== f.data || bytes.length > 256 * 1024 || bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP' || createHash('sha256').update(bytes).digest('hex') !== f.sha256)
            throw new Error('Invalid terrain bytes');
    }
    return { files: v.files };
}
/** One short-lived, independently authenticated control socket; no image bytes use gameplay socket. */
export function fetchLocalTerrain(options, batch) {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: options.host, port: options.port });
        let buffer = '', done = false, authenticated = false;
        const finish = (error, result) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            socket.destroy();
            error ? reject(error) : resolve(result);
        };
        const send = (packet) => socket.write(JSON.stringify({ schemaVersion: 1, ...packet }) + '\n');
        const timer = setTimeout(() => finish(new Error('Terrain control timeout')), 10_000);
        socket.setEncoding('utf8');
        socket.on('error', () => finish(new Error('Terrain control unavailable')));
        socket.on('close', () => finish(new Error('Terrain control closed')));
        socket.on('connect', () => send({ type: 'auth_begin', account: options.account, keyLabel: options.keyLabel }));
        socket.on('data', (chunk) => {
            buffer += chunk;
            if (Buffer.byteLength(buffer) > 1024 * 1024)
                return finish(new Error('Terrain control response too large'));
            let end;
            while ((end = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                try {
                    const p = JSON.parse(line);
                    if (p.type === 'auth_challenge') {
                        if (typeof p.signingPayload !== 'string')
                            throw new Error('Invalid challenge');
                        send({ type: 'auth_complete', signature: signPayload(options.keyPath, p.signingPayload, options.namespace) });
                    }
                    else if (p.type === 'auth_result') {
                        if (p.ok !== true && p.accepted !== true)
                            throw new Error('Terrain control authentication failed');
                        authenticated = true;
                        send({ type: 'local_terrain_mask_batch', ...batch });
                    }
                    else if (p.type === 'local_terrain_mask_result' && authenticated) {
                        return finish(undefined, validateTerrainResponse(batch, p));
                    }
                }
                catch {
                    return finish(new Error('Terrain control rejected request'));
                }
            }
        });
    });
}
