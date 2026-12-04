import accessHeaders from "./access-headers.js";
import { boundedFetch } from "./deadline.js";
import { acpOrigin } from "./endpoints.js";
import { recoverFromUnauthorized } from "./oidc.js";
import { visitSignal } from "./page-lifetime.js";
import refusal from "./problem-response.js";

const DAEMON_READ_OPEN_TIMEOUT_MS = 10_000;

/**
 * {§web-result-bodies} {§web-session-history} Read opaque daemon URLs on `acpOrigin()` within their credential perimeter,
 * keeping the header/body deadline linked across `consumer` and cleaning up listeners deterministically.
 *
 * @template T
 * @param {string} address
 * @param {AbortSignal} signal
 * @param {(response: Response, activeSignal: AbortSignal) => Promise<T>} consumer
 * @param {{ fetchImpl?: typeof globalThis.fetch, openTimeoutMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withDaemonRead(address, signal, consumer, options = {}) {
    if (!address.trim()) throw new Error("Read address is empty.");
    const daemonOrigin = acpOrigin();
    const url = new URL(address, daemonOrigin);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== daemonOrigin || url.username || url.password) {
        throw new Error("Read address must be on this daemon's origin.");
    }
    const { fetchImpl = globalThis.fetch, openTimeoutMs = DAEMON_READ_OPEN_TIMEOUT_MS } = options;
    const activeVisit = visitSignal();
    let headers = await accessHeaders(signal);
    signal.throwIfAborted();
    activeVisit.throwIfAborted();

    let fetched = await boundedFetch(
        url,
        { headers, credentials: "same-origin", redirect: "error", cache: "no-store" },
        { fetchImpl, signals: [signal, activeVisit], openTimeoutMs },
    );
    try {
        if (fetched.response.status === 401) {
            const recovery = await recoverFromUnauthorized({ signal, redirectOnDiscovery: false, fetchImpl });
            if (recovery.status === "refreshed") {
                fetched.cleanup();
                void fetched.response.body?.cancel().catch(() => {});
                headers = await accessHeaders(signal);
                signal.throwIfAborted();
                activeVisit.throwIfAborted();
                fetched = await boundedFetch(
                    url,
                    { headers, credentials: "same-origin", redirect: "error", cache: "no-store" },
                    { fetchImpl, signals: [signal, activeVisit], openTimeoutMs },
                );
            }
        }
        const refused = await refusal(fetched.response);
        if (refused) throw refused;
        if (!fetched.response.ok) throw new Error(`Read request failed (${fetched.response.status}).`);
        return await consumer(fetched.response, fetched.signal);
    } finally {
        fetched.cleanup();
    }
}

/** {§web-result-bodies} {§web-session-history} Read opaque daemon URLs on `acpOrigin()` within their credential perimeter.
 * @param {string} address @param {AbortSignal} signal
 * @param {{ fetchImpl?: typeof globalThis.fetch, openTimeoutMs?: number }} [options]
 */
export default async function daemonRead(address, signal, options = {}) {
    return await withDaemonRead(address, signal, async (response) => response, options);
}
