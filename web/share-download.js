// {§web-workspace-settings} {§web-session-commands} Authenticated `GET /share` snapshot and digest download helper.

import { $ } from "on_the_money";
import { withDaemonRead } from "./daemon-read.js";
import { readBodyBounded } from "./deadline.js";
import { shareUrl } from "./endpoints.js";

const SHARE_OPEN_TIMEOUT_MS = 60_000;
const SHARE_BODY_TIMEOUT_MS = 120_000;
const SHARE_OBJECT_URL_REVOKE_DELAY_MS = 30_000;

/**
 * Parse `filename` from an HTTP `Content-Disposition` header.
 * @param {string | null} headerValue
 * @param {string} fallback
 * @returns {string}
 */
export function parseShareFilename(headerValue, fallback) {
    if (!headerValue) return fallback;
    const quoted = /filename="([^"]+)"/iu.exec(headerValue);
    const raw = (quoted ? quoted[1] : /filename=([^;\s]+)/iu.exec(headerValue)?.[1]) ?? "";
    const trimmed = raw.trim().replace(/^.*[/\\]/u, "");
    return trimmed !== "" && trimmed !== "." && trimmed !== ".." ? trimmed : fallback;
}

/**
 * Stream an authenticated `GET /share` export (`sqlite` or `digest-tar`) and trigger a browser download.
 * @param {{ readonly format?: "sqlite" | "digest-tar", readonly workspaceId?: number, readonly workspace?: string }} options
 * @param {AbortSignal} signal
 * @returns {Promise<{ readonly filename: string, readonly sizeBytes: number, readonly format: "sqlite" | "digest-tar" }>}
 */
export default async function downloadShareExport(options, signal) {
    /** @type {"sqlite" | "digest-tar"} */
    const resolvedFormat = options.format
        ?? ((typeof options.workspaceId === "number" && options.workspaceId > 0) || Boolean(options.workspace?.trim())
            ? "digest-tar"
            : "sqlite");
    const fallbackFilename = resolvedFormat === "sqlite" ? "plurnk.db" : "plurnk-digest.tar.gz";
    const url = shareUrl({ ...options, format: resolvedFormat });

    return await withDaemonRead(
        url,
        signal,
        async (response, activeSignal) => {
            const filename = parseShareFilename(response.headers.get("content-disposition"), fallbackFilename);
            const blob = await readBodyBounded(() => response.blob(), {
                timeoutMs: SHARE_BODY_TIMEOUT_MS,
                signals: [activeSignal],
            });
            signal.throwIfAborted();
            if (typeof document !== "undefined" && document.body instanceof HTMLElement) {
                const anchor = $.clone(document.body, "#share-download-anchor");
                if (!(anchor instanceof HTMLAnchorElement)) {
                    throw new Error("Share download anchor template is unavailable.");
                }
                const objectUrl = URL.createObjectURL(blob);
                try {
                    anchor.href = objectUrl;
                    anchor.download = filename;
                    anchor.click();
                } finally {
                    anchor.remove();
                    setTimeout(() => {
                        URL.revokeObjectURL(objectUrl);
                    }, SHARE_OBJECT_URL_REVOKE_DELAY_MS);
                }
            }
            return {
                filename,
                sizeBytes: blob.size,
                format: resolvedFormat,
            };
        },
        { openTimeoutMs: SHARE_OPEN_TIMEOUT_MS },
    );
}
