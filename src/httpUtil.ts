import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';

export interface HttpResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

export function httpRequest(
    method: string,
    urlStr: string,
    headers: { [key: string]: string } = {},
    body?: string | Buffer,
    timeoutMs: number = 8000,
    maxRedirects: number = 5
): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
        let url: URL;
        try {
            url = new URL(urlStr);
        } catch (error) {
            reject(new Error(`Invalid URL: ${urlStr}`));
            return;
        }

        const lib = url.protocol === 'https:' ? https : http;
        const req = lib.request({
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            method,
            headers,
        }, (res) => {
            const status = res.statusCode || 0;
            const location = res.headers.location;
            if (location && status >= 300 && status < 400 && maxRedirects > 0) {
                res.resume();
                let nextUrl: string;
                try {
                    nextUrl = new URL(location, urlStr).toString();
                } catch (error) {
                    reject(new Error(`Invalid redirect URL: ${location}`));
                    return;
                }
                const nextMethod = status === 303 ? 'GET' : method;
                const nextBody = status === 303 ? undefined : body;
                httpRequest(nextMethod, nextUrl, headers, nextBody, timeoutMs, maxRedirects - 1)
                    .then(resolve, reject);
                return;
            }

            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
                resolve({
                    status,
                    headers: res.headers,
                    body: Buffer.concat(chunks),
                });
            });
        });

        req.setTimeout(timeoutMs, () => {
            req.abort();
            reject(new Error('Request timed out'));
        });
        req.on('error', (error) => reject(error));

        if (body !== undefined) {
            req.write(body);
        }
        req.end();
    });
}
