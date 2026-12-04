import { on } from "on_the_money";

const DEPARTURE_BRAND = Symbol.for("plurnk.web.pageDeparture");

/**
 * Create a tagged `AbortError` used exclusively when a browser visit suspends/unloads on `pagehide`
 * so views distinguish navigation/BFCache departure from real transport or daemon failures.
 * @returns {DOMException}
 */
export function createPageDepartureError() {
    const err = new DOMException("The page was left before the operation completed.", "AbortError");
    Object.defineProperty(err, DEPARTURE_BRAND, { value: true, enumerable: false });
    return err;
}

/**
 * Check whether `error` came from page suspension / navigation (`pagehide`).
 * @param {unknown} error
 * @returns {boolean}
 */
export function isPageDeparture(error) {
    return typeof error === "object" && error !== null && Reflect.get(error, DEPARTURE_BRAND) === true;
}

/** @type {AbortController} */
let activeVisit = new AbortController();
let unloading = false;

/** @type {Set<(persisted: boolean) => void>} */
const suspendListeners = new Set();
/** @type {Set<() => void>} */
const resumeListeners = new Set();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    on.target(window, "pagehide", (event) => {
        unloading = true;
        const persisted = typeof PageTransitionEvent === "function"
            && event instanceof PageTransitionEvent
            && event.persisted;
        activeVisit.abort(createPageDepartureError());
        for (const fn of suspendListeners) {
            try { fn(persisted); } catch { /* isolate listener teardown */ }
        }
    });
    on.target(window, "pageshow", (event) => {
        const persisted = typeof PageTransitionEvent === "function"
            && event instanceof PageTransitionEvent
            && event.persisted;
        if (!persisted && !unloading) return;
        unloading = false;
        if (activeVisit.signal.aborted) {
            activeVisit = new AbortController();
        }
        if (persisted) {
            for (const fn of resumeListeners) {
                try { fn(); } catch { /* isolate listener resume */ }
            }
        }
    });
}

/**
 * Active visit `AbortSignal`: aborts on every `pagehide` (with `isPageDeparture(reason) === true`)
 * and rotates to a fresh un-aborted signal on BFCache `pageshow` (`event.persisted === true`).
 * @returns {AbortSignal}
 */
export function visitSignal() {
    return activeVisit.signal;
}

/** @returns {boolean} */
export function isPageUnloading() {
    return unloading;
}

/**
 * Subscribe to `pagehide` suspension (`persisted` indicates BFCache entry).
 * @param {(persisted: boolean) => void} listener
 * @returns {() => void}
 */
export function onPageSuspend(listener) {
    suspendListeners.add(listener);
    return () => { suspendListeners.delete(listener); };
}

/**
 * Subscribe to BFCache `pageshow` (`event.persisted === true`) after `visitSignal()` has rotated.
 * @param {() => void} listener
 * @returns {() => void}
 */
export function onPageResume(listener) {
    resumeListeners.add(listener);
    return () => { resumeListeners.delete(listener); };
}
