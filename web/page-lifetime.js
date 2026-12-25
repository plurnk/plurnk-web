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
/** @type {Set<() => boolean>} */
const beforeLeaveGuards = new Set();
let leaveConfirmed = false;

/**
 * Register a synchronous guard invoked before in-app or same-origin `<a href>` document departure.
 * Returning `false` cancels navigation without suspending live visit streams.
 * @param {() => boolean} guard
 * @returns {() => void}
 */
export function onBeforePageLeave(guard) {
    beforeLeaveGuards.add(guard);
    return () => { beforeLeaveGuards.delete(guard); };
}

/** @returns {boolean} */
export function isPageLeaveConfirmed() {
    return leaveConfirmed;
}

/** @returns {boolean} */
function confirmPageLeave() {
    if (leaveConfirmed) return true;
    for (const guard of beforeLeaveGuards) {
        if (!guard()) return false;
    }
    if (beforeLeaveGuards.size > 0) {
        leaveConfirmed = true;
    }
    return true;
}

/** @param {boolean} persisted */
function notifySuspend(persisted) {
    unloading = true;
    if (!activeVisit.signal.aborted) {
        activeVisit.abort(createPageDepartureError());
    }
    for (const fn of suspendListeners) {
        try { fn(persisted); } catch { /* isolate listener teardown */ }
    }
}

/** @param {string} url */
function isSameDocumentHashNavigation(url) {
    if (typeof location !== "object" || location === null || typeof location.href !== "string") return false;
    try {
        const parsed = new URL(url, location.href);
        return parsed.origin === location.origin
            && parsed.pathname === location.pathname
            && parsed.search === location.search
            && parsed.hash !== ""
            && parsed.hash !== location.hash;
    } catch {
        return false;
    }
}

/** @param {string} url */
function isExactCurrentUrlWithHash(url) {
    if (typeof location !== "object" || location === null || typeof location.href !== "string") return false;
    try {
        const parsed = new URL(url, location.href);
        return parsed.origin === location.origin
            && parsed.pathname === location.pathname
            && parsed.search === location.search
            && parsed.hash !== ""
            && parsed.hash === location.hash;
    } catch {
        return false;
    }
}

/**
 * Suspend active visit streams (`/acp` pools and `/notifications` Watch SSE) before programmatic
 * document navigation so WebKit never tears down newly-started fetches mid-commit before `pagehide`.
 *
 * @param {string} url
 * @param {{ readonly replace?: boolean }} [options]
 */
export function navigateTo(url, { replace = false } = {}) {
    if (!isSameDocumentHashNavigation(url)) {
        if (!confirmPageLeave()) return;
        notifySuspend(true);
        if (isExactCurrentUrlWithHash(url)) {
            globalThis.location.reload();
            return;
        }
    }
    if (replace) {
        globalThis.location.replace(url);
    } else {
        globalThis.location.assign(url);
    }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    on.target(window, "pagehide", (event) => {
        const persisted = typeof PageTransitionEvent === "function"
            && event instanceof PageTransitionEvent
            && event.persisted;
        notifySuspend(persisted);
    });
    on.target(window, "pageshow", (event) => {
        leaveConfirmed = false;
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
    if (typeof document !== "undefined") {
        on.target(document, "click", (event) => {
            if (event.defaultPrevented || !(event instanceof MouseEvent)) return;
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const target = event.target;
            if (!(target instanceof Element)) return;
            const link = target.closest("a[href]");
            if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download")) return;
            const targetAttr = (link.getAttribute("target") ?? "").trim().toLowerCase();
            if (targetAttr && targetAttr !== "_self") return;
            const rawHref = link.getAttribute("href") ?? "";
            if (!rawHref || rawHref.startsWith("#")) return;
            try {
                const parsed = new URL(link.href, location.href);
                if (parsed.origin === location.origin && !isSameDocumentHashNavigation(parsed.href)) {
                    if (!confirmPageLeave()) {
                        event.preventDefault();
                        return;
                    }
                    notifySuspend(true);
                }
            } catch {
                // Ignore unparseable hrefs.
            }
        });
    }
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
