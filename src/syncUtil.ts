import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { workspace } from 'vscode';
import { httpRequest } from './httpUtil';

export interface SyncSettings {
    serverUrl: string;
    username: string;
    password: string;
    deviceName: string;
}

export interface ProgressRecord {
    document: string;
    progress: string;
    percentage: number;
    device: string;
    device_id: string;
    timestamp?: number;
}

export function getSyncSettings(): SyncSettings | null {
    const cfg = workspace.getConfiguration();
    const serverUrl = (cfg.get<string>('thiefBook.sync.serverUrl', '') || '').trim().replace(/\/+$/, '');
    const username = (cfg.get<string>('thiefBook.sync.username', '') || '').trim();
    const password = cfg.get<string>('thiefBook.sync.password', '') || '';
    const deviceName = (cfg.get<string>('thiefBook.sync.deviceName', '') || '').trim() || 'VSCode';

    if (!serverUrl || !username || !password) {
        return null;
    }
    return { serverUrl, username, password, deviceName };
}

export function isSyncEnabled(): boolean {
    return workspace.getConfiguration().get<boolean>('thiefBook.sync.enabled', false);
}

/**
 * KOReader filename matching: MD5 of the file name
 */
export function fileNameMd5(filePath: string): string {
    return crypto.createHash('md5').update(path.basename(filePath)).digest('hex');
}

/**
 * Matches KOReader's util.partialMD5:
 * hashes 1 KB chunks at offsets 0, 1K, 4K, 16K... to build the document identifier.
 */
export function partialMd5(filePath: string): string {
    const hash = crypto.createHash('md5');
    const fd = fs.openSync(filePath, 'r');
    try {
        const size = 1024;
        for (let i = -1; i <= 10; i++) {
            // LuaJIT shifts truncate to 32 bits and mask the count to 32; i = -1 yields offset 0
            const shift = (2 * i) & 31;
            const offset = (1024 << shift) >>> 0;
            const buffer = Buffer.alloc(size);
            const bytesRead = fs.readSync(fd, buffer, 0, size, offset);
            if (bytesRead <= 0) {
                break;
            }
            hash.update(buffer.slice(0, bytesRead));
        }
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

function request(method: string, urlStr: string, headers: { [key: string]: string }, body?: string) {
    return httpRequest(method, urlStr, headers, body).then((res) => ({
        status: res.status,
        body: res.body.toString('utf8'),
    }));
}

export class KosyncClient {
    private settings: SyncSettings;

    constructor(settings: SyncSettings) {
        this.settings = settings;
    }

    private get authHeaders(): { [key: string]: string } {
        return {
            'accept': 'application/vnd.koreader.v1+json',
            'x-auth-user': this.settings.username,
            'x-auth-key': crypto.createHash('md5').update(this.settings.password).digest('hex'),
        };
    }

    private buildUrl(endpoint: string): string {
        return this.settings.serverUrl + endpoint;
    }

    async getProgress(document: string): Promise<ProgressRecord | null> {
        const res = await request(
            'GET',
            this.buildUrl('/syncs/progress/' + encodeURIComponent(document)),
            this.authHeaders
        );
        if (res.status === 404) {
            return null;
        }
        if (res.status === 401) {
            throw new Error('Sync server authentication failed. Please check the username and password');
        }
        if (res.status < 200 || res.status >= 300) {
            throw new Error(`Sync server returned an error (${res.status})`);
        }
        let data: ProgressRecord;
        try {
            data = JSON.parse(res.body);
        } catch (error) {
            throw new Error('Sync server returned invalid data');
        }
        if (!data || typeof data.percentage !== 'number' || !isFinite(data.percentage)) {
            return null;
        }
        return data;
    }

    async putProgress(record: ProgressRecord): Promise<number | undefined> {
        const headers = this.authHeaders;
        headers['content-type'] = 'application/json';
        const res = await request(
            'PUT',
            this.buildUrl('/syncs/progress'),
            headers,
            JSON.stringify(record)
        );
        if (res.status === 401) {
            throw new Error('Sync server authentication failed. Please check the username and password');
        }
        if (res.status < 200 || res.status >= 300) {
            throw new Error(`Sync server returned an error (${res.status})`);
        }
        try {
            const data = JSON.parse(res.body);
            return typeof data.timestamp === 'number' ? data.timestamp : undefined;
        } catch (error) {
            return undefined;
        }
    }
}
