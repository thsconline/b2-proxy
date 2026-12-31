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

const HTTPS_PROTOCOL = "https:";
const HTTPS_PORT = "443";

const RANGE_RETRY_ATTEMPTS = 3;

const ALLOWED_ORIGINS = new Set([
    "https://thsconline.github.io",
    "https://www.thsconline.net"
]);

// Browser cache: 1 hour
// Cloudflare edge cache: 24 hours
const PDF_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400";
const COUNT_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400";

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

function filterHeaders(headers, env) {
    return new Headers(
        Array.from(headers.entries()).filter(([name]) =>
            !(
                UNSIGNABLE_HEADERS.includes(name) ||
                name.startsWith("cf-") ||
                ("ALLOWED_HEADERS" in env &&
                    !env.ALLOWED_HEADERS.includes(name))
            )
        )
    );
}

function createB2Url(env, filename) {
    const url = new URL(
        `https://${env.B2_ENDPOINT}/${encodeURIComponent(filename)}`
    );

    url.protocol = HTTPS_PROTOCOL;
    url.port = HTTPS_PORT;
    url.hostname = `${env.BUCKET_NAME}.${env.B2_ENDPOINT}`;

    return url;
}

/**
 * Fetch an actual file from Backblaze B2.
 *
 * IMPORTANT:
 * - Only GET requests reach B2.
 * - HEAD requests are handled locally.
 * - No bucket listing.
 * - No metadata request.
 * - Range requests are passed directly to B2.
 */
 

async function getB2Object(request, env, filename) {

    /*
     * Never make a HEAD request to Backblaze.
     */
    if (request.method === "HEAD") {
        return new Response(null, {
            status: 200,
            headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-store"
            }
        });
    }

    const url = createB2Url(env, filename);

    const headers = filterHeaders(request.headers, env);

    const range = headers.get("Range");
	console.log("B2 REQUEST DEBUG:", {
		filename,
		incomingRange: request.headers.get("Range"),
		filteredRange: range
	});
    const isRangeRequest = !!range;

    const client = new AwsClient({
        accessKeyId: env.B2_APPLICATION_KEY_ID,
        secretAccessKey: env.B2_APPLICATION_KEY,
        service: "s3"
    });

    for (
        let attempt = 1;
        attempt <= RANGE_RETRY_ATTEMPTS;
        attempt++
    ) {

        /*
         * Create a fresh signed request.
         */
        const signedRequest = await client.sign(
            url.toString(),
            {
                method: "GET",
                headers: new Headers(headers)
            }
        );

        /*
         * Fetch from B2.
         */
        const response = await fetch(signedRequest);

        /*
         * B2 returned an error.
         */
        if (!response.ok) {
            const errorBody = await response.text();

            return new Response(
                JSON.stringify({
                    success: false,
                    filename,
                    b2Url: url.toString(),
                    requestedRange: range || null,
                    status: response.status,
                    b2Response: errorBody
                }, null, 2),
                {
                    status: 502,
                    headers: {
                        "Content-Type": "application/json",
                        "Cache-Control": "no-store"
                    }
                }
            );
        }

        /*
         * Validate partial response.
         */
        if (isRangeRequest) {

            if (response.status !== 206) {
                await response.body?.cancel();

                return new Response(
                    JSON.stringify({
                        success: false,
                        error: "B2 did not return Partial Content",
                        filename,
                        requestedRange: range,
                        status: response.status
                    }, null, 2),
                    {
                        status: 502,
                        headers: {
                            "Content-Type": "application/json"
                        }
                    }
                );
            }

            const contentRange =
                response.headers.get("Content-Range");

            const match = contentRange &&
                contentRange.match(
                    /^bytes (\d+)-(\d+)\/(\d+)$/
                );

            const requestedMatch = range.match(
                /^bytes=(\d+)-(\d+)$/
            );

            if (
                !match ||
                !requestedMatch ||
                Number(match[1]) !== Number(requestedMatch[1]) ||
                Number(match[2]) !== Number(requestedMatch[2])
            ) {
                await response.body?.cancel();

                return new Response(
                    JSON.stringify({
                        success: false,
                        error: "Invalid Content-Range",
                        filename,
                        requestedRange: range,
                        actualContentRange: contentRange
                    }, null, 2),
                    {
                        status: 502,
                        headers: {
                            "Content-Type": "application/json"
                        }
                    }
                );
            }
        }

        /*
         * Read actual B2 file bytes.
         */
        const arrayBuffer = await response.arrayBuffer();

        const bytes = new Uint8Array(arrayBuffer);

        /*
         * Convert bytes to Base64.
         */
        let binary = "";

        const CHUNK_SIZE = 32768;

        for (
            let i = 0;
            i < bytes.length;
            i += CHUNK_SIZE
        ) {
            binary += String.fromCharCode(
                ...bytes.subarray(i, i + CHUNK_SIZE)
            );
        }

        const base64 = btoa(binary);

        /*
         * Return diagnostic JSON.
         */
        return new Response(
            JSON.stringify({
                success: true,
                filename,
                b2Url: url.toString(),
                requestedRange: range || null,
                b2Status: response.status,
                contentRange: response.headers.get("Content-Range"),
                contentLength: bytes.length,
                pdfSignature: binary.substring(0, 8),
                base64
            }, null, 2),
            {
                status: 200,
                headers: {
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store"
                }
            }
        );
    }

    return new Response(
        JSON.stringify({
            success: false,
            error: "Unable to retrieve PDF"
        }),
        {
            status: 502,
            headers: {
                "Content-Type": "application/json"
            }
        }
    );
}


export default {
    async fetch(request, env) {
        const origin = request.headers.get("Origin");

        /*
         * CORS preflight.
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
                    "Access-Control-Allow-Methods":
                        "GET, HEAD, OPTIONS",
                    "Access-Control-Allow-Headers":
                        "Range, Content-Type",
                    "Access-Control-Max-Age": "86400",
                    "Access-Control-Expose-Headers":
                        "Accept-Ranges, Content-Length, Content-Range, Content-Type, ETag, Last-Modified",
                    "Vary": "Origin"
                }
            });
        }

        /*
         * Only GET and HEAD are allowed.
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
         * Reject unknown origins.
         */
        if (origin && !ALLOWED_ORIGINS.has(origin)) {
            return new Response(null, {
                status: 403
            });
        }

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
         * Prevent path traversal.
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
         * Identify request type.
         */
        const countRequest = filename.endsWith(".count");

        const fragmentMatch =
            filename.match(/^(.*)\.(\d)$/);

        const isFragmentRequest = !!fragmentMatch;

        /*
         * Convert every endpoint to the actual B2 PDF filename.
         *
         * Example:
         * 5348_base64encodedfilename.count
         * 5348_base64encodedfilename.0
         * 5348_base64encodedfilename.pdf
         *
         * All resolve to:
         * 5348_base64encodedfilename.pdf
         */
        let pdfFilename;

        if (countRequest) {
            pdfFilename =
                filename.slice(0, -".count".length) + ".pdf";
        } else if (isFragmentRequest) {
            pdfFilename =
                fragmentMatch[1] + ".pdf";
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
         * ============================================================
         * GET PDF SIZE
         * ============================================================
         *
         * Retrieve just one byte from B2.
         * Content-Range provides the complete PDF size.
         */
        async function getPDFSize() {
            const sizeRequest = new Request(request.url, {
                method: "GET",
                headers: {
                    Range: "bytes=0-0"
                }
            });

            const response = await getB2Object(
                sizeRequest,
                env,
                pdfFilename
            );

            if (response.status !== 206) {
                return {
                    error: response
                };
            }

            const contentRange =
                response.headers.get("Content-Range");

            const match = contentRange &&
                contentRange.match(/^bytes 0-0\/(\d+)$/);

            if (!match) {
                return {
                    error: new Response(
                        "Unable to determine PDF size",
                        { status: 502 }
                    )
                };
            }

            return {
                totalBytes: Number(match[1])
            };
        }

        /*
         * ============================================================
         * FRAGMENT COUNT
         * ============================================================
         *
         * GET .count
         *
         * Returns:
         * {
         *   fragmentCount: 3,
         *   totalBytes: 12345678,
         *   fragmentSize: 4115226
         * }
         */
        if (countRequest) {
            const size = await getPDFSize();

            if (size.error) {
                return addCorsHeaders(
                    size.error,
                    request
                );
            }

            const TARGET_FRAGMENT_SIZE =
                4 * 1024 * 1024;

            const MAX_FRAGMENTS = 10;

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
                size.totalBytes /
                fragmentCount
            );

            const response = new Response(
                JSON.stringify({
                    fragmentCount,
                    totalBytes: size.totalBytes,
                    fragmentSize
                }),
                {
                    status: 200,
                    headers: {
                        "Content-Type":
                            "application/json; charset=utf-8"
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
		 * ============================================================
		 * FRAGMENT DOWNLOAD
		 * ============================================================
		 *
		 * GET .0 through .8
		 *
		 * Each fragment retrieves a specific byte range
		 * from the original PDF.
		 */
		if (isFragmentRequest) {
			const fragmentIndex = Number(fragmentMatch[2]);

			const size = await getPDFSize();

			if (size.error) {
				return addCorsHeaders(size.error, request);
			}

			const TARGET_FRAGMENT_SIZE = 4 * 1024 * 1024;
			const MAX_FRAGMENTS = 10;

			const fragmentCount = Math.min(
				MAX_FRAGMENTS,
				Math.max(
					1,
					Math.ceil(
						size.totalBytes / TARGET_FRAGMENT_SIZE
					)
				)
			);

			if (fragmentIndex >= fragmentCount) {
				return addCorsHeaders(
					new Response("Fragment does not exist", {
						status: 404
					}),
					request
				);
			}

			const fragmentSize = Math.ceil(
				size.totalBytes / fragmentCount
			);

			const start = fragmentIndex * fragmentSize;

			const end = Math.min(
				start + fragmentSize - 1,
				size.totalBytes - 1
			);

			const rangeRequest = new Request(request.url, {
				method: "GET",
				headers: {
					Range: `bytes=${start}-${end}`
				}
			});

			console.log("FRAGMENT DEBUG:", {
				originalURL: request.url,
				filename,
				pdfFilename,
				fragmentIndex,
				totalBytes: size.totalBytes,
				fragmentCount,
				fragmentSize,
				start,
				end,
				generatedRange: `bytes=${start}-${end}`
			});

			
			const response = await getB2Object(
				rangeRequest,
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

        /*
         * ============================================================
         * COMPLETE PDF
         * ============================================================
         *
         * GET  → B2 GET
         * HEAD → locally handled by getB2Object
         *
         * Normal browser Range requests are preserved.
         */
        const response = await getB2Object(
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