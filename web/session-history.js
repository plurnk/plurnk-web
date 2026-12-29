import { $, on, the } from "on_the_money";
import conversation from "./conversation.js";
import HistoryPages from "./history-pages.js";

const AUTO_LOAD_MARGIN_PX = 160;

/** {§web-session-history} One renderer for live and archival projections, no SDK writes.
 * @param {HTMLElement} root
 * @param {(address: string) => Promise<string>} readBody
 * @param {(address: string, signal: AbortSignal) => Promise<import("./history-pages.js").Page>} readPage
 * @param {{ readonly scroller?: HTMLElement | null, readonly onLoad?: () => void }} [options]
 */
export default function sessionHistory(root, readBody, readPage, options = {}) {
    const outlet = $(root, "[data-messages]");
    if (!(outlet instanceof HTMLUListElement)) throw new Error("History has no message list.");
    const list = outlet;
    const rawClosestMain = root.closest("main");
    const scroller = options.scroller !== undefined
        ? options.scroller
        : rawClosestMain instanceof HTMLElement
            ? rawClosestMain
            : null;
    const renderMessages = conversation(root, readBody);
    const pages = new HistoryPages();
    /** @type {Map<string, Element>} */
    const controls = new Map();
    /** @type {Map<string, AbortController>} */
    const pending = new Map();
    /** @type {Map<string, string>} */
    const errors = new Map();
    let paused = false;
    /** @type {string | null} */
    let topGapUrl = null;
    let lastScrollTop = scroller ? scroller.scrollTop : 0;
    /** @type {(() => void) | null} */
    let offScroll = null;

    function attachScroll() {
        if (!scroller || offScroll !== null || typeof document !== "object") return;
        lastScrollTop = scroller.scrollTop;
        offScroll = on.target(document, "scroll", (event) => {
            if (event.target !== scroller) return;
            const currentTop = scroller.scrollTop;
            const scrolledUp = currentTop < lastScrollTop;
            lastScrollTop = currentTop;
            if (paused || !scrolledUp || topGapUrl === null) return;
            if (pending.has(topGapUrl) || errors.has(topGapUrl)) return;
            if (currentTop <= AUTO_LOAD_MARGIN_PX) {
                options.onLoad?.();
                void load(topGapUrl);
            }
        }, { capture: true, passive: true });
    }

    function detachScroll() {
        if (offScroll !== null) {
            offScroll();
            offScroll = null;
        }
    }

    function syncScrollBaseline() {
        if (!scroller) return;
        lastScrollTop = scroller.scrollTop;
        if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => {
                if (!paused) lastScrollTop = scroller.scrollTop;
            });
        }
    }

    function render() {
        if (paused) return;
        const { messages, gaps } = pages.view();
        for (const [url] of errors) {
            if (!gaps.some((gap) => gap.url === url) && pages.mutable().includes(url)) gaps.push({ url, before: pages.first(url) });
        }
        const visible = new Set(gaps.map(({ url }) => url));
        const gapStarts = new Set(gaps.flatMap(({ before }) => before ? [before] : []));
        renderMessages(messages, gapStarts);
        for (const [url, control] of controls) if (!visible.has(url)) { control.remove(); controls.delete(url); }
        for (const { url, before } of gaps) {
            let control = controls.get(url);
            if (!control) {
                control = $.clone(list, "#conversation-history");
                controls.set(url, control);
                on(control, "submit", "form", (event) => { event.preventDefault(); options.onLoad?.(); void load(url); });
            }
            the(control, { "history-pending": pending.has(url) ? "true" : null, "history-error": errors.get(url) ?? "" });
            const target = before === null ? null : Array.from(list.children).find((row) =>
                row.getAttribute("data-message-id") === before
                || $(row, `[data-message-id="${CSS.escape(before)}"]`) !== null) ?? null;
            if (control.nextElementSibling !== target) list.insertBefore(control, target);
        }
        const firstGap = gaps[0];
        topGapUrl = firstGap && controls.get(firstGap.url) === list.firstElementChild ? firstGap.url : null;
        the(root, "conversation-empty", messages.length === 0 && gaps.length === 0);
    }

    /** @param {string} url */
    async function load(url) {
        if (pending.has(url) || paused) return;
        const controller = new AbortController();
        pending.set(url, controller);
        errors.delete(url);
        render();
        try {
            const page = await readPage(url, controller.signal);
            controller.signal.throwIfAborted();
            const anchor = scroller && !paused
                ? { top: scroller.scrollTop, height: scroller.scrollHeight }
                : null;
            if (pages.accept(url, page)) {
                render();
                if (anchor && scroller) {
                    const delta = scroller.scrollHeight - anchor.height;
                    if (delta > 0) {
                        scroller.scrollTop = anchor.top + delta;
                        lastScrollTop = scroller.scrollTop;
                    }
                }
            }
        } catch (error) {
            if (!controller.signal.aborted) errors.set(url, error instanceof Error ? error.message : String(error));
        } finally {
            if (pending.get(url) === controller) pending.delete(url);
            render();
        }
    }

    attachScroll();

    return {
        /** @returns {readonly import("./session-agent.js").Message[]} */
        messages() { return pages.view().messages; },
        /** @param {{ messages: readonly import("./session-agent.js").Message[], older: unknown }} event */
        snapshot(event) {
            pages.snapshot(event);
            const retained = new Set([...pages.mutable(), ...pages.view().gaps.map(({ url }) => url)]);
            for (const [url, controller] of pending) if (!retained.has(url)) { controller.abort(); pending.delete(url); }
            for (const [url] of errors) if (!retained.has(url)) errors.delete(url);
            for (const url of pages.mutable()) if (!errors.has(url)) void load(url);
            syncScrollBaseline();
        },
        /** @param {readonly import("./session-agent.js").Message[]} messages */
        present(messages) { pages.live(messages); render(); },
        /**
         * @param {string} cursorId
         * @param {Record<string, unknown> | undefined} [anchor]
         */
        rewind(cursorId, anchor) {
            pages.rewind(cursorId, anchor);
            const retained = new Set([...pages.mutable(), ...pages.view().gaps.map(({ url }) => url)]);
            for (const [url, controller] of pending) if (!retained.has(url)) { controller.abort(); pending.delete(url); }
            for (const [url] of errors) if (!retained.has(url)) errors.delete(url);
            render();
        },
        pause() {
            paused = true;
            detachScroll();
            for (const controller of pending.values()) controller.abort();
            pending.clear();
        },
        resume() {
            paused = false;
            attachScroll();
        },
    };
}
