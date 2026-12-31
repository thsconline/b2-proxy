
import { AwsClient } from "aws4fetch";

const ALLOWED_ORIGINS = new Set([
    "https://thsconline.github.io",
    "https://www.thsconline.net"
]);

const PDF_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400";

const EXPOSED_HEADERS =
    "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified";

const UNSIGNABLE_HEADERS = [
    "x-forwarded-proto",
    "x-real-ip",
    "accept-encoding",
    "if-match",
    "if-modified-since",
    "if-none-match",
    "if-range",
    "if-unmodified-since"
];


/*
 * ============================================================
 * CORS
 * ============================================================
 */

function addCorsHeaders(response, request) {
    const headers = new Headers(response.headers);
    const origin = request.headers.get("Origin");

    if (origin && ALLOWED_ORIGINS.has(origin)) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Vary", "Origin");
        headers.set("Access-Control-Expose-Headers", EXPOSED_HEADERS);
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}

function corsPreflight(origin) {
    if (!origin || !ALLOWED_ORIGINS.has(origin)) {
        return new Response(null, { status: 403 });
    }

    return new Response(null, {
        status: 204,
        headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Range, Content-Type",
            "Access-Control-Max-Age": "86400",
            "Access-Control-Expose-Headers": EXPOSED_HEADERS,
            "Vary": "Origin"
        }
    });
}


/*
 * ============================================================
 * AWS CLIENT
 * ============================================================
 */

function createB2Client(env) {
    return new AwsClient({
        accessKeyId: env.B2_APPLICATION_KEY_ID,
        secretAccessKey: env.B2_APPLICATION_KEY,
        service: "s3"
    });
}

function getB2BaseUrl(env) {
    return `https://${env.BUCKET_NAME}.${env.B2_ENDPOINT}`;
}


/*
 * ============================================================
 * B2 REQUEST
 * ============================================================
 */

async function b2Request(env, path, params = {}, headers = {}) {
    const url = new URL(`${getB2BaseUrl(env)}/${path}`);

    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
            url.searchParams.set(key, String(value));
        }
    }

    const client = createB2Client(env);

    const signedRequest = await client.sign(
        url.toString(),
        {
            method: "GET",
            headers: new Headers(headers)
        }
    );

    return fetch(signedRequest);
}


/*
 * ============================================================
 * XML HELPERS
 * ============================================================
 */

function decodeXml(value) {
    return value.replace(
        /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
        (match, entity) => {
            const lower = entity.toLowerCase();

            if (lower === "amp") return "&";
            if (lower === "lt") return "<";
            if (lower === "gt") return ">";
            if (lower === "quot") return '"';
            if (lower === "apos") return "'";

            if (lower.startsWith("#x")) {
                return String.fromCodePoint(
                    parseInt(lower.slice(2), 16)
                );
            }

            if (lower.startsWith("#")) {
                return String.fromCodePoint(
                    parseInt(lower.slice(1), 10)
                );
            }

            return match;
        }
    );
}

function xmlValue(block, tag) {
    const match = block.match(
        new RegExp(
            `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`,
            "i"
        )
    );

    return match ? decodeXml(match[1]) : null;
}


/*
 * ============================================================
 * B2 SEARCH
 * ============================================================
 */

async function listB2Files(env, prefix) {
    const files = [];
    let continuationToken = null;

    while (true) {
        const params = {
            "list-type": "2",
            "prefix": prefix,
            "max-keys": "1000",
            "continuation-token": continuationToken
        };

        const response = await b2Request(
            env,
            "",
            params
        );

        if (!response.ok) {
            throw new Error(
                `B2 listing failed (${response.status}): ${await response.text()}`
            );
        }

        const xml = await response.text();

        const contents = [
            ...xml.matchAll(
                /<Contents>([\s\S]*?)<\/Contents>/gi
            )
        ];

        for (const match of contents) {
            const block = match[1];

            const filename = xmlValue(block, "Key");

            if (!filename || !filename.toLowerCase().endsWith(".pdf")) {
                continue;
            }

            files.push({
                filename,
                size: Number(xmlValue(block, "Size")),
                lastModified: xmlValue(block, "LastModified"),
                etag: xmlValue(block, "ETag")
            });
        }

        const truncated =
            xmlValue(xml, "IsTruncated") === "true";

        if (!truncated) break;

        continuationToken =
            xmlValue(xml, "NextContinuationToken");

        if (!continuationToken) {
            throw new Error(
                "B2 returned a truncated listing without a continuation token."
            );
        }
    }

    return files;
}


/*
 * ============================================================
 * SEARCH MATCHING
 * ============================================================
 */

async function handleSearch(query, env) {

    let files;
    let mode;

    /*
     * FORMAT: 5348-2024
     *
     * All PDFs beginning with 5348
     * and ending in -2024.pdf.
     */

    const yearMatch = query.match(
        /^(\d+)-(\d{4})$/
    );

    if (yearMatch) {
        const [, viewNo, year] = yearMatch;

        files = await listB2Files(
            env,
            `${viewNo}-`
        );

        files = files.filter(file =>
            file.filename.endsWith(`-${year}.pdf`)
        );

        mode = "year";

    } else {

        /*
         * First check for an exact PDF.
         */

        const exactFiles = await listB2Files(
            env,
            `${query}.pdf`
        );

        const exact = exactFiles.find(
            file => file.filename === `${query}.pdf`
        );

        if (exact) {
            files = [exact];
            mode = "exact";

        } else {

            /*
             * Otherwise search by prefix.
             */

            files = await listB2Files(
                env,
                query
            );

            mode = "prefix";
        }
    }

    files.sort((a, b) =>
        new Date(b.lastModified).getTime() -
        new Date(a.lastModified).getTime()
    );

    return Response.json({
        query,
        mode,
        count: files.length,
        files
    }, {
        headers: {
            "Cache-Control": "public, max-age=60, s-maxage=300"
        }
    });
}


/*
 * ============================================================
 * PDF DOWNLOAD
 * ============================================================
 */

async function handleDownload(query, request, env) {

    let filename = query;

    if (!filename.toLowerCase().endsWith(".pdf")) {
        filename += ".pdf";
    }

    if (
        filename.includes("..") ||
        filename.includes("/") ||
        filename.includes("\\")
    ) {
        return new Response("Invalid filename", {
            status: 400
        });
    }

    const headers = new Headers();

    // Forward supported conditional and range headers.
    for (const name of [
        "range",
        "if-range",
        "if-match",
        "if-none-match",
        "if-modified-since",
        "if-unmodified-since"
    ]) {
        const value = request.headers.get(name);

        if (value) {
            headers.set(name, value);
        }
    }

    const response = await b2Request(
        env,
        encodeURIComponent(filename),
        {},
        headers
    );

    if (!response.ok && response.status !== 206) {
        return new Response(
            response.status === 404
                ? "PDF not found"
                : "B2 download failed",
            {
                status: response.status,
                headers: {
                    "Cache-Control": "no-store"
                }
            }
        );
    }

    const outputHeaders = new Headers(response.headers);

    outputHeaders.set(
        "Content-Type",
        "application/pdf"
    );

    outputHeaders.set(
        "Content-Disposition",
        `attachment; filename="${filename}"`
    );

    outputHeaders.set(
        "Accept-Ranges",
        "bytes"
    );

    outputHeaders.set(
        "Cache-Control",
        PDF_CACHE_CONTROL
    );

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: outputHeaders
    });
}


/*
 * ============================================================
 * MAIN WORKER
 * ============================================================
 */

export default {

    async fetch(request, env) {

        const origin = request.headers.get("Origin");

        /*
         * CORS PREFLIGHT
         */

        if (request.method === "OPTIONS") {
            return corsPreflight(origin);
        }

        /*
         * ORIGIN VALIDATION
         */

        if (origin && !ALLOWED_ORIGINS.has(origin)) {
            return new Response(null, {
                status: 403
            });
        }

        /*
         * METHOD VALIDATION
         */

        if (
            request.method !== "GET" &&
            request.method !== "POST"
        ) {
            return addCorsHeaders(
                new Response("Method not allowed", {
                    status: 405,
                    headers: {
                        Allow: "GET, POST, OPTIONS"
                    }
                }),
                request
            );
        }

        /*
         * QUERY EXTRACTION
         */

        let query;

        try {
            const pathname = new URL(request.url).pathname;

            query = decodeURIComponent(
                pathname.replace(/^\/+|\/+$/g, "")
            );

        } catch {
            return addCorsHeaders(
                new Response("Invalid query", {
                    status: 400
                }),
                request
            );
        }

        if (
            !query ||
            query.length > 512 ||
            query.includes("/") ||
            query.includes("\\") ||
            query.includes("..")
        ) {
            return addCorsHeaders(
                new Response("Invalid query", {
                    status: 400
                }),
                request
            );
        }

        /*
         * EXECUTE
         */

        try {

            const response = request.method === "GET"
                ? await handleSearch(query, env)
                : await handleDownload(query, request, env);

            return addCorsHeaders(response, request);

        } catch (error) {

            console.error("Worker error:", error);

            return addCorsHeaders(
                new Response(
                    "Internal server error",
                    {
                        status: 502,
                        headers: {
                            "Cache-Control": "no-store"
                        }
                    }
                ),
                request
            );
        }
    }
};
