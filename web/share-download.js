// {§web-oidc} {§web-workspace-files} {§web-workspace-settings} {§web-session-commands} Header-authenticated `Blob` download helper (`GET /share` and `GET /acp/:workspaceId/files`).

import { $ } from "on_the_money";
import { withDaemonRead } from "./daemon-read.js";
import { readBodyBounded } from "./deadline.js";
import { shareUrl } from "./endpoints.js";

const SHARE_OPEN_TIMEOUT_MS = 60_000;
const SHARE_BODY_TIMEOUT_MS = 120_000;
export const OBJECT_URL_REVOKE_DELAY_MS = 30_000;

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
 * Materialize an ephemeral `blob:` URL, trigger a hidden `<a download>`, and schedule revocation.
 * @param {Blob} blob
 * @param {string} filename
 * @param {number} [revokeDelayMs]
 */
export function triggerBlobDownload(blob, filename, revokeDelayMs = OBJECT_URL_REVOKE_DELAY_MS) {
    if (typeof document === "undefined" || typeof HTMLElement === "undefined" || !(document.body instanceof HTMLElement)) return;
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
        /** @type {unknown} */
        const timer = setTimeout(() => {
            URL.revokeObjectURL(objectUrl);
        }, revokeDelayMs);
        if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
            timer.unref();
        }
    }
}

/**
 * {§web-oidc} {§web-workspace-files} Fetch a daemon resource on `acpOrigin()` using `Authorization: Bearer`
 * (never `?access_token=`), materialize a `Blob`, and trigger a browser download with object-URL revocation.
 * @param {string} url
 * @param {string} fallbackFilename
 * @param {AbortSignal} signal
 * @param {{
 *   readonly openTimeoutMs?: number,
 *   readonly bodyTimeoutMs?: number,
 *   readonly revokeDelayMs?: number,
 *   readonly fetchImpl?: typeof globalThis.fetch,
 * }} [options]
 * @returns {Promise<{ readonly filename: string, readonly sizeBytes: number }>}
 */
export async function downloadAuthenticatedBlob(url, fallbackFilename, signal, options = {}) {
    const {
        openTimeoutMs = SHARE_OPEN_TIMEOUT_MS,
        bodyTimeoutMs = SHARE_BODY_TIMEOUT_MS,
        revokeDelayMs = OBJECT_URL_REVOKE_DELAY_MS,
        fetchImpl,
    } = options;
    return await withDaemonRead(
        url,
        signal,
        async (response, activeSignal) => {
            const filename = parseShareFilename(response.headers.get("content-disposition"), fallbackFilename);
            const blob = await readBodyBounded(() => response.blob(), {
                timeoutMs: bodyTimeoutMs,
                signals: [activeSignal],
            });
            signal.throwIfAborted();
            triggerBlobDownload(blob, filename, revokeDelayMs);
            return {
                filename,
                sizeBytes: blob.size,
            };
        },
        { openTimeoutMs, ...(fetchImpl ? { fetchImpl } : {}) },
    );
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
    const { filename, sizeBytes } = await downloadAuthenticatedBlob(url, fallbackFilename, signal);
    return {
        filename,
        sizeBytes,
        format: resolvedFormat,
    };
}
