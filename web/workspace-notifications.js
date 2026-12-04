import { $, on } from "on_the_money";
import { sse } from "on_the_money/live";
import accessHeaders from "./access-headers.js";
import { acpOrigin, notificationsUrl, recordStorageSummary } from "./endpoints.js";
import { hasActiveOidcGrant, onOidcGrantChange, recoverFromUnauthorized } from "./oidc.js";
import { isRetryableObservationFailure } from "./passive-reconnect.js";
import { createWatchState, isRecord, projectWatchOverview, reduceWatchNotification } from "./watch-store.js";

const NOTIFICATION_EVENT_LIST = [
    "notifications/snapshot",
    "notifications/resync",
    "config/changed",
    "workspace/created",
    "workspace/renamed",
    "workspace/archived",
    "workspace/deleted",
    "workspace/file-changed",
    "storage/changed",
    "functionality/changed",
    "session/created",
    "session/archived",
    "session/deleted",
    "session/titled",
    "session/policy",
    "session/replied",
    "loop/started",
    "loop/parked",
    "loop/proposal",
    "loop/interaction",
    "loop/gate-settled",
    "loop/terminated",
    "stream/concluded",
    "notice/event",
];

// {§web-session-directory} Bounded timers for cross-tab follower settlement and plain-HTTP LAN leader leases.
const FOLLOWER_AUTH_SETTLE_MS = 250;
const LEASE_TTL_MS = 8_000;
const LEASE_RENEW_MS = 3_000;
const WATCH_OPEN_TIMEOUT_MS = 10_000;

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
 * Synthesize a live `notifications/snapshot` envelope from the reduced `WatchState` (`_cached: true` marks hub replay).
 * @param {import("./watch-store.js").WatchState} state
 * @returns {Record<string, unknown> | null}
 */
function buildLiveSnapshot(state) {
    if (!state.hydrated) return null;
    const projected = projectWatchOverview(state);
    return {
        id: state.lastEventId,
        event: "notifications/snapshot",
        workspaceId: null,
        sessionId: null,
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
    const event = typeof payload.event === "string" ? payload.event : "";
    if (
        event === "notifications/snapshot"
        || event === "notifications/resync"
        || event === "workspace/created"
        || event === "workspace/renamed"
        || event === "workspace/archived"
        || event === "workspace/deleted"
        || event === "storage/changed"
    ) {
        return true;
    }
    const notifWsId = payload.workspaceId;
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
    let hub = activeHubs.get(origin);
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

        const endpoint = notificationsUrl();
        const channelName = `plurnk:notifications:v1:${origin}`;
        const leaseKey = `plurnk_notif_lease:${origin}`;
        const tabId = createTabId();
        const hasBroadcastChannel = typeof BroadcastChannel === "function";
        const hasWebLocks = hasBroadcastChannel && typeof navigator === "object" && typeof navigator.locks?.request === "function";
        /** @type {BroadcastChannel | null} */
        let channel = null;
        /** @type {(() => void) | null} */
        let offChannelMessage = null;

        /** @type {{ close: () => void } | null} */
        let stream = null;
        /** @type {(() => void) | null} */
        let offWindowLoad = null;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let openWatchdogTimer = null;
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

        const clearWindowLoad = () => {
            offWindowLoad?.();
            offWindowLoad = null;
        };

        const clearOpenWatchdog = () => {
            if (openWatchdogTimer !== null) {
                clearTimeout(openWatchdogTimer);
                openWatchdogTimer = null;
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
         */
        const dispatchPayload = (payload, { broadcast = false } = {}) => {
            const isSnapshot = payload.event === "notifications/snapshot";
            if (hub) {
                hub.watchState = reduceWatchNotification(hub.watchState, payload).state;
            }
            if (payload.event === "storage/changed" && isRecord(payload.data)) {
                recordStorageSummary(payload.data);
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
        };

        const startStream = () => {
            clearWindowLoad();
            clearOpenWatchdog();
            stream?.close();
            stream = null;
            if (disposed || hidden) return;
            if (typeof window === "object" && typeof document === "object" && document.readyState !== "complete") {
                offWindowLoad = on.target(window, "load", () => {
                    offWindowLoad = null;
                    if (!disposed && !hidden && isLeader && stream === null) {
                        startStream();
                    }
                }, { once: true });
                return;
            }
            setState("connecting", { broadcast: true });
            const instance = sse(endpoint, {
                types: NOTIFICATION_EVENT_LIST,
                headers: async (signal) => {
                    try {
                        if ($('#session-status[data-connection="signed-out"], #main[data-connection="signed-out"]')) {
                            throw Object.assign(new Error("Sign-in ended"), { status: 401 });
                        }
                        return await accessHeaders(signal);
                    } finally {
                        resolveInitialAuth();
                    }
                },
                onUp: () => {
                    clearOpenWatchdog();
                    if (!disposed && isLeader) setState("connected", { broadcast: true });
                },
                onMessage: (_type, payload) => {
                    clearOpenWatchdog();
                    if (disposed || !isLeader) return;
                    if (!isRecord(payload) || typeof payload.event !== "string" || !isRecord(payload.data)) {
                        instance.close();
                        setState("disconnected", { broadcast: true });
                        return;
                    }
                    dispatchPayload(payload, { broadcast: true });
                },
                onError: (error) => {
                    clearOpenWatchdog();
                    if (disposed || !isLeader) return;
                    const signedOut = Reflect.get(Object(error), "status") === 401;
                    if (signedOut) {
                        instance.close();
                        void recoverFromUnauthorized({ redirectOnDiscovery: false }).then((recovery) => {
                            if (disposed || !isLeader) return;
                            if (recovery.status === "refreshed") {
                                startStream();
                            } else {
                                setState("signed-out", { broadcast: true });
                            }
                        });
                        return;
                    }
                    if (!isRetryableObservationFailure(error)) {
                        instance.close();
                        setState("disconnected", { broadcast: true });
                        return;
                    }
                    setState("disconnected", { broadcast: true });
                },
                onDown: (error) => {
                    clearOpenWatchdog();
                    if (disposed || !isLeader) return;
                    const signedOut = currentState === "signed-out" || Reflect.get(Object(error), "status") === 401;
                    setState(signedOut ? "signed-out" : "disconnected", { broadcast: true });
                },
            });
            stream = instance;
            openWatchdogTimer = setTimeout(() => {
                openWatchdogTimer = null;
                if (disposed || hidden || !isLeader || stream !== instance || currentState === "connected") return;
                setState("disconnected", { broadcast: true });
                startStream();
            }, WATCH_OPEN_TIMEOUT_MS);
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
            clearOpenWatchdog();
            stream?.close();
            stream = null;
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
                            id: hub.watchState.lastEventId,
                            event: "storage/changed",
                            workspaceId: null,
                            sessionId: null,
                            data: msg.storage,
                        }).state;
                    }
                }
                if (isRecord(msg.snapshot) && typeof msg.snapshot.event === "string" && isRecord(msg.snapshot.data)) {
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
            if (msg.type === "event" && !isLeader && isRecord(msg.payload) && typeof msg.payload.event === "string" && isRecord(msg.payload.data)) {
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
                if (currentState === "signed-out" || stream === null) {
                    startStream();
                }
                return;
            }
            if (msg.type === "sign-out" && isLeader && !hasActiveOidcGrant()) {
                clearOpenWatchdog();
                stream?.close();
                stream = null;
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
                if (isLeader) {
                    stream?.close();
                    stream = null;
                    if (hub) hub.watchState = createWatchState();
                    setState("signed-out", { broadcast: true });
                } else {
                    if (hub) hub.watchState = createWatchState();
                    setState("signed-out");
                    post({ type: "sign-out", from: tabId });
                }
            } else if (isLeader && stream === null) {
                startStream();
            } else if (!isLeader) {
                post({ type: "reconnect", from: tabId });
            }
        });

        const offPageHide = on.target(window, "pagehide", () => {
            if (disposed) return;
            hidden = true;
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
        const offPageShow = on.target(window, "pageshow", (event) => {
            if (disposed) return;
            if (typeof PageTransitionEvent === "function" && event instanceof PageTransitionEvent && event.persisted) {
                hidden = false;
                startCoordination();
            }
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
                closeChannel();
                activeHubs.delete(origin);
                resolveInitialAuth();
            },
        };
        activeHubs.set(origin, hub);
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
