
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

const PDF_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400";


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

        headers.set(
            "Access-Control-Expose-Headers",
            "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified"
        );
    }

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}


/*
 * ============================================================
 * B2 REQUEST
 * ============================================================
 */

async function getB2Object(request, env, filename) {

    const url = new URL(
        `https://${env.BUCKET_NAME}.${env.B2_ENDPOINT}/${encodeURIComponent(filename)}`
    );

    const headers = new Headers();

    for (const [name, value] of request.headers) {

        const key = name.toLowerCase();

        if (
            UNSIGNABLE_HEADERS.includes(key) ||
            key.startsWith("cf-") ||
            (
                "ALLOWED_HEADERS" in env &&
                !env.ALLOWED_HEADERS.includes(key)
            )
        ) {
            continue;
        }

        headers.set(name, value);
    }

    const client = new AwsClient({
        accessKeyId: env.B2_APPLICATION_KEY_ID,
        secretAccessKey: env.B2_APPLICATION_KEY,
        service: "s3"
    });

    const signedRequest = await client.sign(
        url.toString(),
        {
            method: request.method,
            headers
        }
    );

    return fetch(signedRequest);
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

        let filename;

        try {
            filename = decodeURIComponent(
                new URL(request.url).pathname.replace(/^\/+/, "")
            );
        } catch {
            return addCorsHeaders(
                new Response("Invalid filename", {
                    status: 400
                }),
                request
            );
        }

        if (
            !filename ||
            !filename.endsWith(".pdf") ||
            filename.includes("..") ||
            filename.includes("/") ||
            filename.includes("\\")
        ) {
            return addCorsHeaders(
                new Response("Invalid PDF filename", {
                    status: 400
                }),
                request
            );
        }


        /*
         * B2 PROXY
         */

        try {

            const response = await getB2Object(
                request,
                env,
                filename
            );

            const headers = new Headers(response.headers);

            headers.set("Accept-Ranges", "bytes");
            headers.set("Cache-Control", PDF_CACHE_CONTROL);

            if (!headers.has("Content-Type")) {
                headers.set("Content-Type", "application/pdf");
            }

            return addCorsHeaders(
                new Response(response.body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers
                }),
                request
            );

        } catch (error) {

            return addCorsHeaders(
                new Response(
                    error instanceof Error
                        ? error.message
                        : "B2 request failed",
                    {
                        status: 502
                    }
                ),
                request
            );
        }
    }
};
