import { $, $$, on } from "on_the_money";
import { buildNotificationsUrl, parseSseByteStream } from "@plurnk/plurnk-client-kit";
import accessHeaders from "./access-headers.js";
import { boundedFetch } from "./deadline.js";
import { acpOrigin, acpUrl } from "./endpoints.js";
import { recordStorageSummary } from "./storage-format.js";
import { hasActiveOidcGrant, onOidcGrantChange, recoverFromUnauthorized } from "./oidc.js";
import { onPageResume, onPageSuspend, visitSignal } from "./page-lifetime.js";
import { createPassiveReconnect, isRetryableObservationFailure } from "./passive-reconnect.js";
import { readAssumedScope } from "./role-preview.js";
import { createWatchState, isRecord, projectWatchOverview, reduceWatchNotification } from "./watch-store.js";

const NOTIFICATION_EVENT_SET = new Set([
    "xyz.plurnk.notifications.snapshot",
    "xyz.plurnk.notifications.resync",
    "xyz.plurnk.config.changed",
    "xyz.plurnk.workspace.created",
    "xyz.plurnk.workspace.renamed",
    "xyz.plurnk.workspace.archived",
    "xyz.plurnk.workspace.deleted",
    "xyz.plurnk.workspace.file-changed",
    "xyz.plurnk.workspace.entry-changed",
    "xyz.plurnk.schedule.changed",
    "xyz.plurnk.storage.changed",
    "xyz.plurnk.functionality.changed",
    "xyz.plurnk.session.created",
    "xyz.plurnk.session.archived",
    "xyz.plurnk.session.deleted",
    "xyz.plurnk.session.titled",
    "xyz.plurnk.session.policy",
    "xyz.plurnk.session.replied",
    "xyz.plurnk.loop.started",
    "xyz.plurnk.loop.parked",
    "xyz.plurnk.loop.proposal",
    "xyz.plurnk.loop.interaction",
    "xyz.plurnk.loop.gate-settled",
    "xyz.plurnk.loop.terminated",
    "xyz.plurnk.stream.concluded",
    "xyz.plurnk.notice.event",
    "xyz.plurnk.service.hibernating",
]);

// {§web-session-directory} Bounded timers for cross-tab follower settlement and plain-HTTP LAN leader leases.
const FOLLOWER_AUTH_SETTLE_MS = 250;
const LEASE_TTL_MS = 8_000;
const LEASE_RENEW_MS = 3_000;
const WATCH_OPEN_TIMEOUT_MS = 10_000;

/** @type {Promise<void> | null} */
let themeSyncInFlight = null;
let themeSyncQueued = false;

async function applyLiveBrandThemeOnce() {
    if (typeof window !== "object" || typeof document !== "object") return;
    const protocol = window.location?.protocol ?? "";
    if (protocol !== "http:" && protocol !== "https:") return;
    let fetched;
    try {
        fetched = await boundedFetch(
            "/index.html",
            {
                method: "HEAD",
                credentials: "same-origin",
                cache: "no-store",
            },
            {
                signals: [visitSignal()],
                openTimeoutMs: WATCH_OPEN_TIMEOUT_MS,
            },
        );
    } catch {
        return;
    }
    try {
        if (!fetched.response.ok) return;
        const nextColor = fetched.response.headers.get("x-plurnk-theme-color");
        if (nextColor) {
            const meta = $('meta[name="theme-color"]');
            if (meta && meta.getAttribute("content") !== nextColor) {
                meta.setAttribute("content", nextColor);
            }
        }
        const nextHref = fetched.response.headers.get("x-plurnk-theme-stylesheet");
        const existingLinks = $$('link[rel="stylesheet"][href^="/brand/theme.css"]');
        if (!nextHref) {
            for (const link of existingLinks) link.remove();
            return;
        }
        if (existingLinks.length === 1 && existingLinks[0].getAttribute("href") === nextHref) {
            return;
        }
        const anchor = existingLinks.at(-1) ?? $$('link[rel="stylesheet"]').at(-1) ?? null;
        if (!anchor?.parentNode) return;
        const nextLink = /** @type {HTMLLinkElement} */ (anchor.cloneNode(false));
        nextLink.removeAttribute("crossorigin");
        nextLink.removeAttribute("integrity");
        nextLink.setAttribute("rel", "stylesheet");
        nextLink.setAttribute("href", nextHref);
        const removePrior = () => {
            for (const link of existingLinks) {
                if (link !== nextLink) link.remove();
            }
        };
        nextLink.onload = removePrior;
        nextLink.onerror = () => {
            nextLink.remove();
        };
        anchor.after(nextLink);
    } finally {
        fetched.cleanup();
    }
}

function syncLiveBrandTheme() {
    if (themeSyncInFlight !== null) {
        themeSyncQueued = true;
        return;
    }
    themeSyncInFlight = (async () => {
        do {
            themeSyncQueued = false;
            await applyLiveBrandThemeOnce();
        } while (themeSyncQueued);
    })().finally(() => {
        themeSyncInFlight = null;
    });
}

/** @typedef {"connecting" | "connected" | "disconnected" | "signed-out" | "closed"} NotificationState */

/**
 * @typedef {{
 *   readonly workspaceId?: number,
 *   readonly onNotification?: (payload: Record<string, unknown>) => void,
 *   readonly onStateChange?: (state: NotificationState) => void,
 *   deliveredSnapshot: boolean,
 * }} NotificationListener
 */

/**
 * Synthesize a live `xyz.plurnk.notifications.snapshot` envelope from the reduced `WatchState` (`_cached: true` marks hub replay).
 * @param {import("./watch-store.js").WatchState} state
 * @returns {Record<string, unknown> | null}
 */
function buildLiveSnapshot(state) {
    if (!state.hydrated) return null;
    const projected = projectWatchOverview(state);
    return {
        specversion: "1.0",
        id: state.epoch !== null && state.epoch.length > 0 ? `${state.epoch}:${state.lastEventId}` : String(state.lastEventId),
        source: "plurnk:///",
        type: "xyz.plurnk.notifications.snapshot",
        time: new Date().toISOString(),
        datacontenttype: "application/json",
        _cached: true,
        data: {
            reason: "initial",
            ...(state.epoch !== null ? { epoch: state.epoch } : {}),
            latestId: state.lastEventId,
            ...projected,
        },
    };
}

/**
 * Check whether a daemon-wide `/notifications` envelope applies to a listener scoped to `workspaceId`.
 * @param {Record<string, unknown>} payload
 * @param {number | undefined} workspaceId
 * @returns {boolean}
 */
function matchesListenerWorkspace(payload, workspaceId) {
    if (workspaceId === undefined) return true;
    const event = typeof payload.type === "string" ? payload.type : "";
    if (
        event === "xyz.plurnk.notifications.snapshot"
        || event === "xyz.plurnk.notifications.resync"
        || event === "xyz.plurnk.workspace.created"
        || event === "xyz.plurnk.workspace.renamed"
        || event === "xyz.plurnk.workspace.archived"
        || event === "xyz.plurnk.workspace.deleted"
        || event === "xyz.plurnk.storage.changed"
    ) {
        return true;
    }
    const notifWsId = payload.workspaceid;
    return notifWsId === null || notifWsId === undefined || notifWsId === workspaceId;
}

/** @returns {string} */
function createTabId() {
    if (typeof crypto === "object" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }
    return `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * @typedef {{
 *   state: NotificationState,
 *   watchState: import("./watch-store.js").WatchState,
 *   listeners: Set<NotificationListener>,
 *   initialAuthSettled: Promise<void>,
 *   close: () => void,
 * }} SharedHubEntry
 */

/** @type {Map<string, SharedHubEntry>} */
const activeHubs = new Map();

/**
 * {§web-session-directory} {§web-workspace-tabs} Browser-wide shared `/notifications` Watch SSE subscription per `acpOrigin()`.
 * Coordinates across open tabs via `BroadcastChannel` + Web Locks (or `localStorage` lease on non-secure LAN HTTP)
 * so unlimited open tabs share one `/notifications` SSE socket per origin.
 * @param {{
 *   workspaceId?: number,
 *   onNotification?: (payload: Record<string, unknown>) => void,
 *   onStateChange?: (state: NotificationState) => void,
 * }} options
 */
export function subscribeWorkspaceNotifications({ workspaceId, onNotification, onStateChange }) {
    const origin = acpOrigin();
    const assumedScope = readAssumedScope()?.scope ?? "";
    const hubKey = assumedScope ? `${origin}\n${assumedScope}` : origin;
    let hub = activeHubs.get(hubKey);
    if (!hub) {
        const listeners = /** @type {Set<NotificationListener>} */ (new Set());
        /** @type {NotificationState} */
        let currentState = "connecting";
        let authSettled = false;
        const { promise: initialAuthSettled, resolve: rawResolveInitialAuth } = Promise.withResolvers();
        const resolveInitialAuth = () => {
            if (authSettled) return;
            authSettled = true;
            if (syncFallbackTimer !== null) {
                clearTimeout(syncFallbackTimer);
                syncFallbackTimer = null;
            }
            rawResolveInitialAuth(undefined);
        };

        const endpoint = buildNotificationsUrl(acpUrl());
        const channelName = `plurnk:notifications:v1:${origin}`;
        const leaseKey = `plurnk_notif_lease:${origin}`;
        const tabId = createTabId();
        const hasBroadcastChannel = assumedScope === "" && typeof BroadcastChannel === "function";
        const hasWebLocks = hasBroadcastChannel && typeof navigator === "object" && typeof navigator.locks?.request === "function";
        /** @type {BroadcastChannel | null} */
        let channel = null;
        /** @type {(() => void) | null} */
        let offChannelMessage = null;

        /** @type {AbortController | null} */
        let streamAbort = null;
        let lastEventId = "";
        /** @type {(() => void) | null} */
        let offWindowLoad = null;
        let disposed = false;
        let hidden = false;
        let isLeader = false;
        /** @type {(() => void) | null} */
        let releaseLeaderLock = null;
        /** @type {AbortController | null} */
        let electionController = null;
        /** @type {ReturnType<typeof setInterval> | null} */
        let leaseTimer = null;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let syncFallbackTimer = null;

        const reconnect = createPassiveReconnect(() => {
            if (!disposed && !hidden && isLeader && streamAbort === null) {
                startStream();
            }
        });

        const clearWindowLoad = () => {
            offWindowLoad?.();
            offWindowLoad = null;
        };

        const closeStream = () => {
            reconnect.stop();
            if (streamAbort !== null) {
                const prev = streamAbort;
                streamAbort = null;
                prev.abort();
            }
        };

        const closeChannel = () => {
            offChannelMessage?.();
            offChannelMessage = null;
            try {
                channel?.close();
            } catch {
                // Ignore closed-channel errors.
            }
            channel = null;
        };

        /** @param {Record<string, unknown>} msg */
        const post = (msg) => {
            if (!channel || disposed) return;
            try {
                channel.postMessage(msg);
            } catch {
                // Ignore closed-channel races during teardown.
            }
        };

        /**
         * @param {NotificationState} next
         * @param {{ broadcast?: boolean }} [opts]
         */
        const setState = (next, { broadcast = false } = {}) => {
            if (currentState !== next) {
                currentState = next;
                if (hub) hub.state = next;
                for (const listener of listeners) listener.onStateChange?.(next);
            }
            if (broadcast && isLeader && next !== "closed") {
                post({ type: "state", from: tabId, state: next });
            }
            if (next !== "connecting") {
                resolveInitialAuth();
            }
        };

        /**
         * @param {Record<string, unknown>} payload
         * @param {{ broadcast?: boolean }} [opts]
         * @returns {boolean}
         */
        const dispatchPayload = (payload, { broadcast = false } = {}) => {
            const isSnapshot = payload.type === "xyz.plurnk.notifications.snapshot";
            let resyncRequired = false;
            if (hub) {
                const reduced = reduceWatchNotification(hub.watchState, payload);
                hub.watchState = reduced.state;
                resyncRequired = reduced.resyncRequired;
            }
            if (payload.type === "xyz.plurnk.storage.changed" && isRecord(payload.data)) {
                recordStorageSummary(payload.data);
            }
            if (
                payload.type === "xyz.plurnk.config.changed"
                && payload.workspaceid == null
                && (!isRecord(payload.data) || payload.data.scope !== "workspace")
            ) {
                syncLiveBrandTheme();
            }
            for (const listener of listeners) {
                if (!matchesListenerWorkspace(payload, listener.workspaceId)) continue;
                if (isSnapshot) listener.deliveredSnapshot = true;
                listener.onNotification?.(payload);
            }
            if (broadcast && isLeader) {
                post({ type: "event", from: tabId, payload });
            }
            resolveInitialAuth();
            return resyncRequired;
        };

        const startStream = () => {
            clearWindowLoad();
            closeStream();
            if (disposed || hidden || !isLeader) return;
            if (typeof window === "object" && typeof document === "object" && document.readyState !== "complete") {
                offWindowLoad = on.target(window, "load", () => {
                    offWindowLoad = null;
                    if (!disposed && !hidden && isLeader && streamAbort === null) {
                        startStream();
                    }
                }, { once: true });
                return;
            }
            const controller = new AbortController();
            streamAbort = controller;
            setState("connecting", { broadcast: true });

            void (async () => {
                /** @type {Awaited<ReturnType<typeof boundedFetch>> | undefined} */
                let fetched;
                let forceResync = false;
                try {
                    /** @type {Record<string, string>} */
                    let authHeaders;
                    try {
                        if ($('#session-status[data-connection="signed-out"], #main[data-connection="signed-out"]')) {
                            throw Object.assign(new Error("Sign-in ended"), { status: 401 });
                        }
                        authHeaders = await accessHeaders(controller.signal);
                    } finally {
                        resolveInitialAuth();
                    }
                    if (disposed || hidden || !isLeader || streamAbort !== controller || controller.signal.aborted) {
                        return;
                    }

                    fetched = await boundedFetch(
                        endpoint,
                        {
                            method: "GET",
                            credentials: "same-origin",
                            cache: "no-store",
                            headers: {
                                Accept: "text/event-stream",
                                ...authHeaders,
                                ...(lastEventId !== "" ? { "Last-Event-ID": lastEventId } : {}),
                            },
                        },
                        {
                            signals: [controller.signal, visitSignal()],
                            openTimeoutMs: WATCH_OPEN_TIMEOUT_MS,
                        },
                    );
                    if (disposed || hidden || !isLeader || streamAbort !== controller || controller.signal.aborted) {
                        void fetched.response.body?.cancel().catch(() => {});
                        return;
                    }

                    const { response } = fetched;
                    if (response.status === 401) {
                        void response.body?.cancel().catch(() => {});
                        fetched.cleanup();
                        fetched = undefined;
                        streamAbort = null;
                        const recovery = await recoverFromUnauthorized({ redirectOnDiscovery: false });
                        if (disposed || hidden || !isLeader || streamAbort !== null) return;
                        if (recovery.status === "refreshed") {
                            reconnect.reset();
                            startStream();
                        } else {
                            setState("signed-out", { broadcast: true });
                        }
                        return;
                    }

                    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
                    if (!response.ok || !response.body || !contentType.includes("text/event-stream")) {
                        void response.body?.cancel().catch(() => {});
                        throw Object.assign(new Error(`HTTP ${response.status}`), {
                            status: response.status,
                            protocolFailure: response.ok && !contentType.includes("text/event-stream"),
                        });
                    }

                    reconnect.reset();
                    setState("connected", { broadcast: true });

                    for await (const frame of parseSseByteStream(response.body)) {
                        if (disposed || hidden || !isLeader || streamAbort !== controller || controller.signal.aborted) {
                            return;
                        }
                        if (frame.id !== undefined && frame.id.length > 0) {
                            lastEventId = frame.id;
                        }
                        if (frame.data.length === 0) {
                            continue;
                        }
                        if (frame.event !== "message" && !NOTIFICATION_EVENT_SET.has(frame.event)) {
                            continue;
                        }
                        /** @type {unknown} */
                        let payload;
                        try {
                            payload = JSON.parse(frame.data);
                        } catch {
                            throw Object.assign(new Error("Malformed /notifications JSON frame."), { protocolFailure: true });
                        }
                        if (!isRecord(payload) || typeof payload.type !== "string" || !isRecord(payload.data)) {
                            throw Object.assign(new Error("Malformed /notifications envelope."), { protocolFailure: true });
                        }
                        if (dispatchPayload(payload, { broadcast: true })) {
                            lastEventId = "";
                            forceResync = true;
                            controller.abort();
                            break;
                        }
                    }

                    if (disposed || hidden || !isLeader || streamAbort !== controller) return;
                    streamAbort = null;
                    if (forceResync) {
                        startStream();
                        return;
                    }
                    setState("disconnected", { broadcast: true });
                    reconnect.schedule();
                } catch (error) {
                    if (disposed || hidden || !isLeader || streamAbort !== controller) return;
                    if (forceResync) {
                        streamAbort = null;
                        startStream();
                        return;
                    }
                    if (controller.signal.aborted || visitSignal().aborted) return;
                    streamAbort = null;
                    if (Reflect.get(Object(error), "status") === 401) {
                        const recovery = await recoverFromUnauthorized({ redirectOnDiscovery: false });
                        if (disposed || hidden || !isLeader || streamAbort !== null) return;
                        if (recovery.status === "refreshed") {
                            reconnect.reset();
                            startStream();
                        } else {
                            setState("signed-out", { broadcast: true });
                        }
                        return;
                    }
                    setState("disconnected", { broadcast: true });
                    if (isRetryableObservationFailure(error)) {
                        reconnect.schedule();
                    }
                } finally {
                    fetched?.cleanup();
                }
            })();
        };

        /** @returns {{ owner: string, expiresAt: number } | null} */
        const readLease = () => {
            try {
                const raw = localStorage.getItem(leaseKey);
                if (!raw) return null;
                const parsed = JSON.parse(raw);
                if (isRecord(parsed) && typeof parsed.owner === "string" && typeof parsed.expiresAt === "number") {
                    return { owner: parsed.owner, expiresAt: parsed.expiresAt };
                }
            } catch {
                // Storage unavailable or malformed.
            }
            return null;
        };

        const writeLease = () => {
            try {
                localStorage.setItem(leaseKey, JSON.stringify({ owner: tabId, expiresAt: Date.now() + LEASE_TTL_MS }));
                return true;
            } catch {
                return false;
            }
        };

        const clearOwnLease = () => {
            try {
                const current = readLease();
                if (current?.owner === tabId) localStorage.removeItem(leaseKey);
            } catch {
                // Ignore storage errors.
            }
        };

        const becomeLeader = () => {
            if (disposed || hidden || isLeader) return;
            isLeader = true;
            startStream();
        };

        const stepDown = () => {
            const wasLeader = isLeader;
            isLeader = false;
            clearWindowLoad();
            closeStream();
            if (leaseTimer !== null) {
                clearInterval(leaseTimer);
                leaseTimer = null;
            }
            if (electionController !== null) {
                electionController.abort();
                electionController = null;
            }
            if (releaseLeaderLock !== null) {
                const release = releaseLeaderLock;
                releaseLeaderLock = null;
                release();
            }
            if (wasLeader && !hasWebLocks && hasBroadcastChannel) {
                clearOwnLease();
                post({ type: "bye", from: tabId });
            }
        };

        const tryClaimFallbackLease = () => {
            if (disposed || hidden) return;
            if (isLeader) {
                writeLease();
                return;
            }
            const current = readLease();
            if (current === null || current.expiresAt <= Date.now() || current.owner === tabId) {
                if (writeLease()) {
                    const verify = readLease();
                    if (verify === null || verify.owner === tabId) {
                        becomeLeader();
                    }
                } else {
                    becomeLeader();
                }
            }
        };

        /** @param {MessageEvent} rawEvent */
        const handleChannelMessage = (rawEvent) => {
            if (disposed || hidden || !(rawEvent instanceof MessageEvent) || !isRecord(rawEvent.data)) return;
            const msg = rawEvent.data;
            if (msg.from === tabId) return;
            if (msg.type === "hello") {
                if (isLeader) {
                    post({
                        type: "sync",
                        from: tabId,
                        state: currentState,
                        snapshot: hub ? buildLiveSnapshot(hub.watchState) : null,
                        storage: hub?.watchState.storage ?? null,
                    });
                }
                return;
            }
            if (msg.type === "sync" && !isLeader) {
                const nextState = msg.state === "connecting" || msg.state === "connected" || msg.state === "disconnected" || msg.state === "signed-out"
                    ? msg.state
                    : "connecting";
                setState(nextState);
                if (isRecord(msg.storage)) {
                    recordStorageSummary(msg.storage);
                    if (hub) {
                        hub.watchState = reduceWatchNotification(hub.watchState, {
                            specversion: "1.0",
                            id: String(hub.watchState.lastEventId),
                            source: "plurnk:///",
                            type: "xyz.plurnk.storage.changed",
                            time: new Date().toISOString(),
                            datacontenttype: "application/json",
                            data: msg.storage,
                        }).state;
                    }
                }
                if (isRecord(msg.snapshot) && typeof msg.snapshot.type === "string" && isRecord(msg.snapshot.data)) {
                    const replayed = { ...msg.snapshot, _cached: true };
                    if (hub) {
                        hub.watchState = reduceWatchNotification(hub.watchState, replayed).state;
                    }
                    for (const listener of listeners) {
                        if (listener.deliveredSnapshot || !matchesListenerWorkspace(replayed, listener.workspaceId)) continue;
                        listener.deliveredSnapshot = true;
                        listener.onNotification?.(replayed);
                    }
                    resolveInitialAuth();
                }
                return;
            }
            if (msg.type === "event" && !isLeader && isRecord(msg.payload) && typeof msg.payload.type === "string" && isRecord(msg.payload.data)) {
                dispatchPayload(msg.payload);
                return;
            }
            if (msg.type === "state" && !isLeader) {
                if (msg.state === "connecting" || msg.state === "connected" || msg.state === "disconnected" || msg.state === "signed-out") {
                    setState(msg.state);
                }
                return;
            }
            if (msg.type === "reconnect" && isLeader) {
                if (currentState === "signed-out" || streamAbort === null) {
                    startStream();
                }
                return;
            }
            if (msg.type === "sign-out" && isLeader && !hasActiveOidcGrant()) {
                lastEventId = "";
                closeStream();
                if (hub) hub.watchState = createWatchState();
                setState("signed-out", { broadcast: true });
                return;
            }
            if (msg.type === "bye" && !isLeader && !hasWebLocks) {
                tryClaimFallbackLease();
            }
        };

        const ensureChannel = () => {
            if (!hasBroadcastChannel || disposed || hidden || channel !== null) return;
            try {
                const next = new BroadcastChannel(channelName);
                if ("unref" in next && typeof next.unref === "function") {
                    next.unref();
                }
                offChannelMessage = on.target(next, "message", (ev) => handleChannelMessage(/** @type {MessageEvent} */ (ev)));
                channel = next;
            } catch {
                channel = null;
            }
        };

        const startCoordination = () => {
            if (disposed || hidden) return;
            if (!authSettled && syncFallbackTimer === null) {
                syncFallbackTimer = setTimeout(() => {
                    syncFallbackTimer = null;
                    resolveInitialAuth();
                }, FOLLOWER_AUTH_SETTLE_MS);
            }
            if (!hasBroadcastChannel) {
                becomeLeader();
                return;
            }
            ensureChannel();
            post({ type: "hello", from: tabId });
            if (hasWebLocks) {
                electionController?.abort();
                const controller = new AbortController();
                electionController = controller;
                void navigator.locks.request(channelName, { signal: controller.signal }, () => new Promise((resolve) => {
                    if (disposed || hidden || controller.signal.aborted) {
                        resolve(undefined);
                        return;
                    }
                    releaseLeaderLock = () => resolve(undefined);
                    becomeLeader();
                })).catch(() => {
                    // AbortError when tab hides or unsubscribes before acquiring leadership.
                });
                return;
            }
            tryClaimFallbackLease();
            if (leaseTimer === null) {
                leaseTimer = setInterval(tryClaimFallbackLease, LEASE_RENEW_MS);
            }
        };

        const offGrantChange = onOidcGrantChange(() => {
            if (disposed || hidden) return;
            if (!hasActiveOidcGrant()) {
                lastEventId = "";
                if (isLeader) {
                    closeStream();
                    if (hub) hub.watchState = createWatchState();
                    setState("signed-out", { broadcast: true });
                } else {
                    if (hub) hub.watchState = createWatchState();
                    setState("signed-out");
                    post({ type: "sign-out", from: tabId });
                }
            } else if (isLeader && streamAbort === null) {
                startStream();
            } else if (!isLeader) {
                post({ type: "reconnect", from: tabId });
            }
        });

        const offPageHide = onPageSuspend(() => {
            if (disposed || hidden) return;
            hidden = true;
            lastEventId = "";
            if (syncFallbackTimer !== null) {
                clearTimeout(syncFallbackTimer);
                syncFallbackTimer = null;
            }
            stepDown();
            closeChannel();
            if (hub) hub.watchState = createWatchState();
            for (const item of listeners) {
                item.deliveredSnapshot = false;
            }
            setState("closed");
        });
        const offPageShow = onPageResume(() => {
            if (disposed) return;
            hidden = false;
            startCoordination();
        });

        hub = {
            state: currentState,
            watchState: createWatchState(),
            listeners,
            initialAuthSettled,
            close() {
                if (disposed) return;
                disposed = true;
                if (syncFallbackTimer !== null) {
                    clearTimeout(syncFallbackTimer);
                    syncFallbackTimer = null;
                }
                offGrantChange();
                offPageHide();
                offPageShow();
                stepDown();
                reconnect.dispose();
                closeChannel();
                activeHubs.delete(hubKey);
                resolveInitialAuth();
            },
        };
        activeHubs.set(hubKey, hub);
        startCoordination();
    }

    const hadPriorSnapshot = buildLiveSnapshot(hub.watchState);
    /** @type {NotificationListener} */
    const listener = {
        workspaceId,
        onNotification,
        onStateChange,
        deliveredSnapshot: false,
    };
    hub.listeners.add(listener);
    onStateChange?.(hub.state);
    if (hadPriorSnapshot !== null && matchesListenerWorkspace(hadPriorSnapshot, workspaceId)) {
        listener.deliveredSnapshot = true;
        onNotification?.(hadPriorSnapshot);
    }

    const shared = hub;
    return {
        get state() {
            return shared.state;
        },
        initialAuthSettled: shared.initialAuthSettled,
        unsubscribe() {
            shared.listeners.delete(listener);
            if (shared.listeners.size === 0) {
                shared.close();
            }
        },
    };
}
