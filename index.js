
import { AwsClient } from "aws4fetch";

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

const ALLOWED_ORIGINS = new Set([
    "https://thsconline.github.io",
    "https://www.thsconline.net"
]);

// Browser cache: 1 hour
// Cloudflare edge cache: 24 hours
const PDF_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400";
const COUNT_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400";

const TARGET_FRAGMENT_SIZE = 4 * 1024 * 1024;
const MAX_FRAGMENTS = 10;


/*
 * ============================================================
 * CORS
 * ============================================================
 */

function getCorsHeaders(request) {
    const origin = request.headers.get("Origin");
    const headers = new Headers();

    if (origin && ALLOWED_ORIGINS.has(origin)) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Vary", "Origin");

        headers.set(
            "Access-Control-Expose-Headers",
            "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified"
        );
    }

    return headers;
}


function addCorsHeaders(response, request) {
    const headers = new Headers(response.headers);
    const corsHeaders = getCorsHeaders(request);

    for (const [name, value] of corsHeaders) {
        headers.set(name, value);
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}


function addCacheControl(response, cacheControl) {
    const headers = new Headers(response.headers);

    headers.set("Cache-Control", cacheControl);

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}


/*
 * ============================================================
 * B2 HELPERS
 * ============================================================
 */

function filterHeaders(headers, env) {
    return new Headers(
        Array.from(headers.entries()).filter(([name]) =>
            !(
                UNSIGNABLE_HEADERS.includes(name.toLowerCase()) ||
                name.toLowerCase().startsWith("cf-") ||
                (
                    "ALLOWED_HEADERS" in env &&
                    !env.ALLOWED_HEADERS.includes(name.toLowerCase())
                )
            )
        )
    );
}


function createB2Url(env, filename) {
    const url = new URL(
        `https://${env.B2_ENDPOINT}/${encodeURIComponent(filename)}`
    );

    url.protocol = "https:";
    url.port = "443";
    url.hostname = `${env.BUCKET_NAME}.${env.B2_ENDPOINT}`;

    return url;
}


/*
 * ============================================================
 * GET B2 OBJECT
 * ============================================================
 *
 * Supports:
 * GET  - Complete PDF or browser Range request.
 * HEAD - B2 object metadata.
 */

async function getB2Object(request, env, filename) {

    const url = createB2Url(env, filename);

    const headers = filterHeaders(
        request.headers,
        env
    );

    const client = new AwsClient({
        accessKeyId: env.B2_APPLICATION_KEY_ID,
        secretAccessKey: env.B2_APPLICATION_KEY,
        service: "s3"
    });

    const signedRequest = await client.sign(
        url.toString(),
        {
            method: request.method,
            headers: new Headers(headers)
        }
    );

    return await fetch(signedRequest);
}


/*
 * ============================================================
 * GET PDF SIZE
 * ============================================================
 *
 * Uses HEAD.
 * Downloads zero PDF bytes.
 */

async function getPDFSize(env, filename, request) {

    const sizeRequest = new Request(request.url, {
        method: "HEAD"
    });

    const response = await getB2Object(
        sizeRequest,
        env,
        filename
    );

    if (!response.ok) {
        return {
            error: response
        };
    }

    const totalBytes = Number(
        response.headers.get("Content-Length")
    );

    if (
        !Number.isSafeInteger(totalBytes) ||
        totalBytes <= 0
    ) {
        return {
            error: new Response(
                "Unable to determine PDF size from B2 HEAD response.",
                { status: 502 }
            )
        };
    }

    return {
        totalBytes
    };
}


/*
 * ============================================================
 * STREAM COMPLETE PDF
 * ============================================================
 *
 * Streams directly from B2.
 * Preserves browser Range requests.
 * Does not buffer the PDF.
 */

async function streamB2PDF(request, env, filename) {

    const response = await getB2Object(
        request,
        env,
        filename
    );

    const headers = new Headers(response.headers);

    if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/pdf");
    }

    headers.set("Accept-Ranges", "bytes");

    return new Response(
        response.body,
        {
            status: response.status,
            statusText: response.statusText,
            headers
        }
    );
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

            if (!origin || !ALLOWED_ORIGINS.has(origin)) {
                return new Response(null, {
                    status: 403
                });
            }

            return new Response(null, {
                status: 204,
                headers: {
                    "Access-Control-Allow-Origin": origin,
                    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
                    "Access-Control-Allow-Headers": "Range, Content-Type",
                    "Access-Control-Max-Age": "86400",
                    "Access-Control-Expose-Headers":
                        "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified",
                    "Vary": "Origin"
                }
            });
        }


        /*
         * METHOD VALIDATION
         */
        if (
            request.method !== "GET" &&
            request.method !== "HEAD"
        ) {

            return addCorsHeaders(
                new Response(null, {
                    status: 405,
                    headers: {
                        Allow: "GET, HEAD, OPTIONS"
                    }
                }),
                request
            );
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
         * FILENAME VALIDATION
         */
        const url = new URL(request.url);

        let filename;

        try {

            filename = decodeURIComponent(
                url.pathname.replace(/^\/+/, "")
            );

        } catch {

            return addCorsHeaders(
                new Response("Invalid filename", {
                    status: 400
                }),
                request
            );
        }


        /*
         * PREVENT PATH TRAVERSAL
         */
        if (
            !filename ||
            filename.includes("..") ||
            filename.includes("/") ||
            filename.includes("\\")
        ) {

            return addCorsHeaders(
                new Response(null, {
                    status: 400
                }),
                request
            );
        }


        /*
         * ========================================================
         * IDENTIFY ENDPOINT
         * ========================================================
         *
         * document.pdf
         * document.count
         * document.pdf.count
         */

        const countRequest = filename.endsWith(".count");

        let pdfFilename;

        if (countRequest) {

            pdfFilename = filename.slice(
                0,
                -".count".length
            );

            if (pdfFilename.endsWith(".pdf")) {
                pdfFilename = pdfFilename.slice(
                    0,
                    -".pdf".length
                );
            }

            pdfFilename += ".pdf";

        } else if (filename.endsWith(".pdf")) {

            pdfFilename = filename;

        } else {

            return addCorsHeaders(
                new Response("Invalid PDF endpoint", {
                    status: 400
                }),
                request
            );
        }


        /*
         * ========================================================
         * COUNT ENDPOINT
         * ========================================================
         *
         * GET:
         * Returns JSON filesize and fragment information.
         *
         * HEAD:
         * Returns metadata response.
         */

        if (countRequest) {

            const size = await getPDFSize(
                env,
                pdfFilename,
                request
            );

            if (size.error) {
                return addCorsHeaders(
                    size.error,
                    request
                );
            }

            const fragmentCount = Math.min(
                MAX_FRAGMENTS,
                Math.max(
                    1,
                    Math.ceil(
                        size.totalBytes /
                        TARGET_FRAGMENT_SIZE
                    )
                )
            );

            const fragmentSize = Math.ceil(
                size.totalBytes / fragmentCount
            );

            const response = new Response(
                request.method === "HEAD"
                    ? null
                    : JSON.stringify({
                        fragmentCount,
                        totalBytes: size.totalBytes,
                        fragmentSize
                    }),
                {
                    status: 200,
                    headers: {
                        "Content-Type":
                            "application/json; charset=utf-8",
                        "Content-Length":
                            request.method === "HEAD"
                                ? "0"
                                : undefined
                    }
                }
            );

            return addCorsHeaders(
                addCacheControl(
                    response,
                    COUNT_CACHE_CONTROL
                ),
                request
            );
        }


        /*
         * ========================================================
         * COMPLETE PDF STREAMING
         * ========================================================
         *
         * GET  → Stream complete PDF from B2.
         * HEAD → Return B2 metadata.
         *
         * Browser Range requests are preserved.
         */

        const response = await streamB2PDF(
            request,
            env,
            pdfFilename
        );

        return addCorsHeaders(
            addCacheControl(
                response,
                PDF_CACHE_CONTROL
            ),
            request
        );
    }
};
