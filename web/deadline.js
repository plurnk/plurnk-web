import { on } from "on_the_money";

export const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
export const DEFAULT_BODY_TIMEOUT_MS = 15_000;
export const DEFAULT_ACCEPTED_BODY_TIMEOUT_MS = 5_000;

/**
 * Yield one macrotask without browser background-tab `setTimeout` throttling.
 * @returns {Promise<void>}
 */
export function nextTask() {
    if (typeof MessageChannel === "function") {
        return new Promise((resolve) => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = () => {
                port1.close();
                port2.close();
                resolve();
            };
            port2.postMessage(null);
        });
    }
    return new Promise((resolve) => setTimeout(resolve));
}

/** @param {string} [message] */
export function createTimeoutError(message = "The operation timed out.") {
    return new DOMException(message, "TimeoutError");
}

/** @param {AbortSignal} signal */
export function abortReasonAsError(signal) {
    return signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError");
}

/**
 * Create a strongly-rooted `AbortController` linked to `signals` and an optional `timeoutMs`.
 * Uses `addEventListener(..., { once: true })` (via `on.target`) rather than `AbortSignal.any`
 * weak signal graphs or `.onabort =` property clobbering.
 *
 * @param {readonly (AbortSignal | null | undefined)[]} [signals]
 * @param {number} [timeoutMs]
 * @param {() => void} [onTimeout]
 */
export function createDeadline(signals = [], timeoutMs, onTimeout) {
    const controller = new AbortController();
    /** @type {(() => void)[]} */
    const offs = [];
    for (const sig of signals) {
        if (!sig) continue;
        if (sig.aborted) {
            controller.abort(abortReasonAsError(sig));
            break;
        }
        offs.push(on.target(sig, "abort", () => controller.abort(abortReasonAsError(sig)), { once: true }));
    }
    let timedOut = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = !controller.signal.aborted && typeof timeoutMs === "number" && timeoutMs > 0
        ? setTimeout(() => {
            timer = null;
            timedOut = true;
            onTimeout?.();
            controller.abort(createTimeoutError());
        }, timeoutMs)
        : null;
    const clearTimer = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };
    return {
        controller,
        signal: controller.signal,
        get timedOut() {
            return timedOut;
        },
        clearTimer,
        cleanup() {
            clearTimer();
            for (const off of offs) off();
            offs.length = 0;
        },
    };
}

/**
 * Race `promise` against `signal` in pure JS (`Promise.race`) so callers settle promptly even when
 * an underlying C++/mock `fetch`, lock, or stream reader fails to reject on `AbortController.abort()`,
 * and without tearing down shared underlying flights.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
export function raceAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) {
        void promise.catch(() => {});
        return Promise.reject(abortReasonAsError(signal));
    }
    return new Promise((resolve, reject) => {
        const offAbort = on.target(signal, "abort", () => {
            reject(abortReasonAsError(signal));
        }, { once: true });
        promise.then(
            (value) => {
                offAbort();
                resolve(value);
            },
            (error) => {
                offAbort();
                reject(error);
            },
        );
    });
}

/**
 * Bound a body consumption promise (`response.json()`, `response.text()`, `response.arrayBuffer()`)
 * with both a pure-JS deadline and optional `signals`.
 *
 * @template T
 * @param {() => Promise<T>} readFn
 * @param {{
 *   timeoutMs?: number,
 *   signals?: readonly (AbortSignal | null | undefined)[],
 *   onAbort?: (reason: Error) => void,
 * }} [options]
 * @returns {Promise<T>}
 */
export async function readBodyBounded(readFn, options = {}) {
    const { timeoutMs = DEFAULT_BODY_TIMEOUT_MS, signals = [], onAbort } = options;
    const deadline = createDeadline(signals, timeoutMs);
    const offForward = onAbort
        ? on.target(deadline.signal, "abort", () => onAbort(abortReasonAsError(deadline.signal)), { once: true })
        : () => {};
    try {
        return await raceAbort(readFn(), deadline.signal);
    } finally {
        offForward();
        deadline.cleanup();
    }
}

/**
 * Execute `fetchImpl` with a strongly-rooted `AbortController` AND a pure-JS `Promise.race` header
 * deadline (`openTimeoutMs`). Once response headers resolve, `openTimeoutMs` is disarmed while
 * upstream `signals` stay linked until `cleanup()` is called.
 *
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 * @param {{
 *   fetchImpl?: typeof globalThis.fetch,
 *   signals?: readonly (AbortSignal | null | undefined)[],
 *   openTimeoutMs?: number,
 *   onTimeout?: () => void,
 * }} [options]
 * @returns {Promise<{ response: Response, cleanup: () => void, signal: AbortSignal }>}
 */
export async function boundedFetch(input, init = {}, options = {}) {
    const {
        fetchImpl = globalThis.fetch,
        signals = [],
        openTimeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
        onTimeout,
    } = options;
    const deadline = createDeadline([init.signal, ...signals], openTimeoutMs, onTimeout);
    const fetchPromise = fetchImpl(input, {
        ...init,
        signal: deadline.signal,
    });
    void fetchPromise.catch(() => {});
    try {
        const response = await raceAbort(fetchPromise, deadline.signal);
        deadline.clearTimer();
        return {
            response,
            signal: deadline.signal,
            cleanup: () => deadline.cleanup(),
        };
    } catch (error) {
        deadline.cleanup();
        throw error;
    }
}

/**
 * Drain bodiless/202 ACP acknowledgements to EOF under a bounded timeout and return a null-body
 * `Response` so `@agentclientprotocol/sdk`'s `response.body?.cancel()` never resets an active
 * WebKit HTTP/1.1 keep-alive socket.
 *
 * @param {Response} response
 * @param {number} [bodyTimeoutMs]
 * @returns {Promise<Response>}
 */
export async function settleAcceptedResponse(response, bodyTimeoutMs = DEFAULT_ACCEPTED_BODY_TIMEOUT_MS) {
    if (response.status !== 202 && response.status !== 204) return response;
    if (typeof response.arrayBuffer === "function") {
        await readBodyBounded(() => response.arrayBuffer(), {
            timeoutMs: bodyTimeoutMs,
            onAbort: (reason) => { void response.body?.cancel(reason).catch(() => {}); },
        }).catch(() => {});
    }
    return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}
