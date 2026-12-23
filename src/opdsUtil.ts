import * as fs from 'fs';
import * as path from 'path';
import { URL } from 'url';
import * as xmldom from 'xmldom';
import { httpRequest } from './httpUtil';

const DOMParser = xmldom.DOMParser;

export interface OpdsSettings {
    url: string;
    username: string;
    password: string;
}

export interface OpdsAcquisition {
    href: string;
    type: string;
    title: string;
    format: 'epub' | 'txt' | 'other';
}

export interface OpdsEntry {
    id: string;
    title: string;
    author: string;
    summary: string;
    navigationUrl?: string;
    acquisitions: OpdsAcquisition[];
}

export interface OpdsFeed {
    title: string;
    url: string;
    entries: OpdsEntry[];
    nextUrl?: string;
}

function childElements(node: any): any[] {
    const result: any[] = [];
    const children = node && node.childNodes;
    if (!children) {
        return result;
    }
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.nodeType === 1) {
            result.push(child);
        }
    }
    return result;
}

function localNameOf(node: any): string {
    const name = node.localName || node.nodeName || '';
    const index = name.indexOf(':');
    return index >= 0 ? name.slice(index + 1) : name;
}

function childByLocalName(node: any, name: string): any | undefined {
    const children = childElements(node);
    for (let i = 0; i < children.length; i++) {
        if (localNameOf(children[i]) === name) {
            return children[i];
        }
    }
    return undefined;
}

function childrenByLocalName(node: any, name: string): any[] {
    return childElements(node).filter((child) => localNameOf(child) === name);
}

function textOfChild(node: any, name: string): string {
    const child = childByLocalName(node, name);
    if (!child) {
        return '';
    }
    return (child.textContent || '').trim();
}

function resolveHref(href: string, baseUrl: string): string | undefined {
    if (!href) {
        return undefined;
    }
    try {
        return new URL(href, baseUrl).toString();
    } catch (error) {
        return undefined;
    }
}

function detectFormat(type: string, href: string): 'epub' | 'txt' | 'other' {
    const lowerType = (type || '').toLowerCase();
    let pathname = href;
    try {
        pathname = new URL(href).pathname;
    } catch (error) {
        // keep original href
    }
    const lowerPath = decodeURIComponent(pathname).toLowerCase();
    if (lowerType.indexOf('application/epub+zip') >= 0 || lowerPath.endsWith('.epub')) {
        return 'epub';
    }
    if (lowerType.indexOf('text/plain') >= 0 || lowerPath.endsWith('.txt')) {
        return 'txt';
    }
    return 'other';
}

export function parseOpdsFeed(xml: string, feedUrl: string): OpdsFeed {
    const doc: any = new DOMParser().parseFromString(xml, 'text/xml');
    const root = doc && doc.documentElement;
    if (!root) {
        throw new Error('OPDS response is not valid XML');
    }
    const parserError = root.getElementsByTagName && root.getElementsByTagName('parsererror');
    if (parserError && parserError.length > 0) {
        throw new Error('Failed to parse OPDS response');
    }

    const feedTitle = textOfChild(root, 'title');
    const entries: OpdsEntry[] = [];
    const entryNodes = childrenByLocalName(root, 'entry');

    for (let i = 0; i < entryNodes.length; i++) {
        const entryNode = entryNodes[i];
        const title = textOfChild(entryNode, 'title') || 'Untitled';
        const id = textOfChild(entryNode, 'id');
        const authorNode = childByLocalName(entryNode, 'author');
        const author = authorNode ? (textOfChild(authorNode, 'name') || (authorNode.textContent || '').trim()) : '';
        const summary = textOfChild(entryNode, 'summary') || textOfChild(entryNode, 'content');

        const acquisitions: OpdsAcquisition[] = [];
        let navigationUrl: string | undefined;
        const linkNodes = childrenByLocalName(entryNode, 'link');

        for (let j = 0; j < linkNodes.length; j++) {
            const linkNode = linkNodes[j];
            const href = resolveHref(linkNode.getAttribute('href') || '', feedUrl);
            if (!href) {
                continue;
            }
            const rel = (linkNode.getAttribute('rel') || '').trim();
            const type = (linkNode.getAttribute('type') || '').trim();
            const titleAttr = (linkNode.getAttribute('title') || '').trim();
            const lowerType = type.toLowerCase();

            if (rel.toLowerCase().indexOf('acquisition') >= 0) {
                acquisitions.push({
                    href,
                    type,
                    title: titleAttr || title,
                    format: detectFormat(type, href),
                });
            } else if (!navigationUrl && (
                rel === 'subsection' ||
                lowerType.indexOf('application/atom+xml') >= 0 ||
                lowerType.indexOf('profile=opds-catalog') >= 0
            )) {
                navigationUrl = href;
            }
        }

        entries.push({
            id,
            title,
            author,
            summary,
            navigationUrl: acquisitions.length > 0 ? undefined : navigationUrl,
            acquisitions,
        });
    }

    let nextUrl: string | undefined;
    const rootLinks = childrenByLocalName(root, 'link');
    for (let i = 0; i < rootLinks.length; i++) {
        const rel = (rootLinks[i].getAttribute('rel') || '').trim().toLowerCase();
        if (rel === 'next') {
            nextUrl = resolveHref(rootLinks[i].getAttribute('href') || '', feedUrl);
            if (nextUrl) {
                break;
            }
        }
    }

    return { title: feedTitle, url: feedUrl, entries, nextUrl };
}

function buildHeaders(settings: OpdsSettings, extra?: { [key: string]: string }): { [key: string]: string } {
    const headers: { [key: string]: string } = {
        'accept': 'application/atom+xml,application/xml,text/xml,*/*',
    };
    if (extra) {
        Object.keys(extra).forEach((key) => {
            headers[key] = extra[key];
        });
    }
    if (settings.username) {
        const token = Buffer.from(`${settings.username}:${settings.password || ''}`).toString('base64');
        headers['authorization'] = `Basic ${token}`;
    }
    return headers;
}

export async function fetchOpdsFeed(settings: OpdsSettings, feedUrl: string): Promise<OpdsFeed> {
    const res = await httpRequest('GET', feedUrl, buildHeaders(settings), undefined, 15000);
    if (res.status === 401 || res.status === 403) {
        throw new Error('OPDS authentication failed. Please check the username and password');
    }
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`OPDS server returned an error (${res.status})`);
    }
    const xml = res.body.toString('utf8');
    return parseOpdsFeed(xml, feedUrl);
}

export function sanitizeFileName(name: string): string {
    const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
    return cleaned || 'book';
}

export function fileNameForAcquisition(entry: OpdsEntry, acquisition: OpdsAcquisition): string {
    let baseName = '';
    try {
        const pathname = new URL(acquisition.href).pathname;
        baseName = decodeURIComponent(pathname.split('/').pop() || '');
    } catch (error) {
        baseName = '';
    }
    if (!baseName) {
        baseName = entry.title;
    }
    baseName = sanitizeFileName(baseName);

    const ext = path.extname(baseName).toLowerCase();
    if (acquisition.format === 'epub' && ext !== '.epub') {
        baseName = baseName + '.epub';
    } else if (acquisition.format === 'txt' && ext !== '.txt') {
        baseName = baseName + '.txt';
    }
    return baseName;
}

function ensureDir(dirPath: string): void {
    if (!dirPath || fs.existsSync(dirPath)) {
        return;
    }
    ensureDir(path.dirname(dirPath));
    fs.mkdirSync(dirPath);
}

export async function downloadOpdsFile(settings: OpdsSettings, url: string, destPath: string): Promise<void> {
    const res = await httpRequest('GET', url, buildHeaders(settings, { 'accept': '*/*' }), undefined, 60000);
    if (res.status === 401 || res.status === 403) {
        throw new Error('OPDS authentication failed. Please check the username and password');
    }
    if (res.status < 200 || res.status >= 300) {
        throw new Error(`Download failed (${res.status})`);
    }
    ensureDir(path.dirname(destPath));
    const tempPath = destPath + '.part';
    fs.writeFileSync(tempPath, res.body);
    if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
    }
    fs.renameSync(tempPath, destPath);
}
