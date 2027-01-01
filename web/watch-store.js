// {§web-search} {§web-session-directory} {§web-workspace-tabs}
// Browser Watch Store delegating canonical state transitions and ordering to `@plurnk/plurnk-contracts`.

import {
    createWatchState as createBaseWatchState,
    hydrateWatchState as hydrateBaseWatchState,
    projectWatchOverview,
    reduceWatchNotification as reduceBaseWatchNotification,
    watchSessionKey,
} from "@plurnk/plurnk-client-kit";
import {
    isActiveLoopLifecycle,
    isRecord,
    lifecycleOfLoopStatus,
} from "@plurnk/plurnk-contracts";
import { parseStorageSummary } from "@plurnk/plurnk-client-kit";

export {
    isActiveLoopLifecycle,
    isRecord,
    lifecycleOfLoopStatus,
    projectWatchOverview,
    watchSessionKey,
};

/** @typedef {import("./storage-format.js").StorageSummary} WatchStorageState */
/** @typedef {import("@plurnk/plurnk-client-kit").WatchWorkspace} WatchWorkspace */
/** @typedef {import("@plurnk/plurnk-client-kit").WatchSession} WatchSession */
/** @typedef {import("@plurnk/plurnk-client-kit").WatchProposal} WatchProposalGate */
/** @typedef {import("@plurnk/plurnk-client-kit").WatchInteraction} WatchInteractionGate */

/**
 * @typedef {{
 *   readonly id: number,
 *   readonly coordinate?: string,
 *   readonly completion?: 200 | 499,
 *   readonly at?: number,
 *   readonly excerpt?: string,
 *   readonly continued?: boolean,
 * }} WatchReply
 */

/**
 * @typedef {import("@plurnk/plurnk-client-kit").WatchState & {
 *   readonly storage: WatchStorageState | null,
 * }} WatchState
 */

/**
 * @typedef {{
 *   readonly state: WatchState,
 *   readonly changed: boolean,
 *   readonly resyncRequired: boolean,
 *   readonly snapshotReason: string | null,
 * }} WatchReduceOutcome
 */

/** @param {unknown} value @returns {"root" | "work" | "fork" | null} */
export const asSessionKind = (value) => (value === "root" || value === "work" || value === "fork" ? value : null);

/** @param {unknown} value @returns {"model" | "_plurnk" | null} */
export const asSessionOrigin = (value) => (value === "model" || value === "_plurnk" ? value : null);

/** @param {unknown} raw @returns {WatchReply | null} */
export function parseWatchReply(raw) {
    if (!isRecord(raw) || typeof raw.id !== "number") return null;
    const completion = raw.completion === 200 || raw.completion === 499 ? raw.completion : undefined;
    return {
        id: raw.id,
        ...(typeof raw.coordinate === "string" ? { coordinate: raw.coordinate } : {}),
        ...(completion !== undefined ? { completion } : {}),
        ...(typeof raw.at === "number" ? { at: raw.at } : {}),
        ...(typeof raw.excerpt === "string" ? { excerpt: raw.excerpt } : {}),
        ...(typeof raw.continued === "boolean" ? { continued: raw.continued } : {}),
    };
}

/** @param {Record<string, unknown>} s */
function normalizeRawSession(s) {
    const parentSessionId = typeof s.parentSessionId === "number" ? s.parentSessionId : null;
    const title = typeof s.title === "string" && s.title.trim() !== "" ? s.title.trim() : undefined;
    const opening = typeof s.opening === "string" && s.opening.trim() !== "" ? s.opening.trim() : undefined;
    const persona = typeof s.persona === "string" ? s.persona : undefined;
    return {
        workspaceId: /** @type {number} */ (s.workspaceId),
        id: /** @type {number} */ (s.id),
        name: /** @type {string} */ (s.name),
        parentSessionId,
        parentName: parentSessionId === null ? null : (typeof s.parentName === "string" ? s.parentName : "_plurnk"),
        parentOrigin: parentSessionId === null ? null : (asSessionOrigin(s.parentOrigin) ?? "_plurnk"),
        kind: asSessionKind(s.kind) ?? (parentSessionId === null ? "root" : "work"),
        lifecycle: /** @type {import("@plurnk/plurnk-contracts").LoopLifecycle} */ (typeof s.lifecycle === "string" ? s.lifecycle : "idle"),
        gates: typeof s.gates === "number" ? s.gates : 0,
        ...(opening !== undefined ? { opening } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(persona !== undefined ? { persona } : {}),
        reply: /** @type {NonNullable<WatchSession["reply"]> | null} */ (parseWatchReply(s.reply)),
    };
}

/** @returns {WatchState} */
export function createWatchState() {
    return { ...createBaseWatchState(), storage: null };
}

/**
 * @param {Record<string, unknown>} data
 * @param {number | null} [defaultWorkspaceId]
 * @returns {WatchState}
 */
export function hydrateWatchState(data, defaultWorkspaceId = null) {
    const rawWorkspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
    const workspaces = rawWorkspaces
        .filter((ws) => isRecord(ws) && typeof ws.id === "number" && typeof ws.name === "string")
        .map((ws) => {
            const rec = /** @type {Record<string, unknown>} */ (ws);
            const projectRoot = typeof rec.projectRoot === "string" ? rec.projectRoot : null;
            return {
                id: /** @type {number} */ (rec.id),
                name: /** @type {string} */ (rec.name),
                projectRoot,
                projectLabel: typeof rec.projectLabel === "string" ? rec.projectLabel : projectRoot,
            };
        });
    const rawSessions = Array.isArray(data.sessions) ? data.sessions : [];
    const sessions = rawSessions
        .filter((s) => isRecord(s) && typeof s.id === "number" && typeof s.workspaceId === "number" && typeof s.name === "string")
        .map((s) => normalizeRawSession(/** @type {Record<string, unknown>} */ (s)));
    const rawProposals = Array.isArray(data.proposals) ? data.proposals : [];
    const proposals = rawProposals
        .filter((p) => isRecord(p) && typeof p.logEntryId === "number" && typeof p.sessionId === "number")
        .map((p) => {
            const rec = /** @type {Record<string, unknown>} */ (p);
            const decision = isRecord(rec.disposition) && typeof rec.disposition.decision === "string"
                ? rec.disposition.decision
                : "review";
            return /** @type {import("@plurnk/plurnk-contracts").ProposalProjection} */ (/** @type {unknown} */ ({
                ...rec,
                disposition: { ...(isRecord(rec.disposition) ? rec.disposition : {}), decision },
            }));
        });
    const rawInteractions = Array.isArray(data.interactions) ? data.interactions : [];
    const interactions = rawInteractions
        .filter((i) => isRecord(i) && typeof i.interactionId === "number" && typeof i.sessionId === "number")
        .map((i) => /** @type {import("@plurnk/plurnk-contracts").ClientInteractionProjection} */ (/** @type {unknown} */ (i)));

    const base = hydrateBaseWatchState({
        epoch: typeof data.epoch === "string" ? data.epoch : null,
        latestId: typeof data.latestId === "number" ? data.latestId : 0,
        workspaces,
        sessions,
        proposals,
        interactions,
        omitted: typeof data.omitted === "number" ? data.omitted : 0,
    }, defaultWorkspaceId);

    // Honor explicit workspaceName / projectRoot on session entries when workspace metadata omitted the workspace row.
    /** @type {Map<string, WatchSession> | null} */
    let patchedSessions = null;
    for (const raw of rawSessions) {
        if (!isRecord(raw) || typeof raw.id !== "number" || typeof raw.workspaceId !== "number" || base.workspaces.has(raw.workspaceId)) {
            continue;
        }
        const key = watchSessionKey(raw.workspaceId, raw.id);
        const cur = base.sessions.get(key);
        if (!cur) continue;
        const wsName = typeof raw.workspaceName === "string" ? raw.workspaceName : cur.workspaceName;
        const projRoot = typeof raw.projectRoot === "string" ? raw.projectRoot : cur.projectRoot;
        const projLabel = typeof raw.projectLabel === "string" ? raw.projectLabel : projRoot;
        if (wsName !== cur.workspaceName || projRoot !== cur.projectRoot || projLabel !== cur.projectLabel) {
            patchedSessions ??= new Map(base.sessions);
            patchedSessions.set(key, { ...cur, workspaceName: wsName, projectRoot: projRoot, projectLabel: projLabel });
        }
    }

    return {
        ...base,
        ...(patchedSessions ? { sessions: patchedSessions } : {}),
        storage: null,
    };
}

/**
 * @param {number} workspaceId
 * @param {ReadonlySet<number>} sessionIds
 * @param {ReadonlyMap<string, WatchProposalGate>} proposals
 * @param {ReadonlyMap<string, WatchInteractionGate>} interactions
 */
function removeWorkspaceSessionGates(workspaceId, sessionIds, proposals, interactions) {
    const nextProposals = new Map(proposals);
    for (const [key, item] of proposals) {
        if (item.workspaceId === workspaceId && sessionIds.has(item.sessionId)) nextProposals.delete(key);
    }
    const nextInteractions = new Map(interactions);
    for (const [key, item] of interactions) {
        if (item.workspaceId === workspaceId && sessionIds.has(item.sessionId)) nextInteractions.delete(key);
    }
    return { nextProposals, nextInteractions };
}

/** @typedef {import("@plurnk/plurnk-contracts").DaemonNotificationStreamEnvelope} StreamEnvelope */

/** @param {unknown} rawId @param {number} fallback @returns {number} */
function parseNotificationSeq(rawId, fallback) {
    if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId >= 0) return rawId;
    if (typeof rawId === "string") {
        const colon = rawId.lastIndexOf(":");
        const tail = colon >= 0 ? rawId.slice(colon + 1) : rawId;
        if (/^\d+$/u.test(tail)) {
            const parsed = Number(tail);
            if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
        }
    }
    return fallback;
}

/** @param {unknown} wsId @param {unknown} sessId @returns {string} */
function formatCloudEventSource(wsId, sessId) {
    if (typeof wsId === "number") {
        return typeof sessId === "number"
            ? `plurnk:///workspaces/${wsId}/sessions/${sessId}`
            : `plurnk:///workspaces/${wsId}`;
    }
    return "plurnk:///";
}

/** @param {{ id: number | string, event: string, timestamp?: number, workspaceId: number | null, sessionId: number | null, data: Record<string, unknown> }} raw @returns {StreamEnvelope} */
const asEnvelope = (raw) => /** @type {StreamEnvelope} */ (/** @type {unknown} */ ({
    specversion: "1.0",
    id: String(raw.id),
    source: formatCloudEventSource(raw.workspaceId, raw.sessionId),
    type: raw.event,
    time: "1970-01-01T00:00:00.000Z",
    datacontenttype: "application/json",
    ...(typeof raw.workspaceId === "number" ? { workspaceid: raw.workspaceId } : {}),
    ...(typeof raw.sessionId === "number" ? { sessionid: raw.sessionId } : {}),
    data: raw.data,
}));

/**
 * Normalize an incoming notification envelope before delegating to `@plurnk/plurnk-contracts`.
 * @param {WatchState} state
 * @param {string} event
 * @param {Record<string, unknown>} data
 * @param {number} notifId
 * @param {number | null} wsId
 * @param {number | null} sessId
 * @returns {StreamEnvelope | null}
 */
function toContractEnvelope(state, event, data, notifId, wsId, sessId) {
    const timestamp = 0;
    switch (event) {
        case "xyz.plurnk.notifications.resync":
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: wsId,
                sessionId: sessId,
                data: {
                    epoch: typeof data.epoch === "string" ? data.epoch : (state.epoch ?? ""),
                    latestId: typeof data.latestId === "number" ? data.latestId : notifId,
                },
            });
        case "xyz.plurnk.workspace.created":
        case "xyz.plurnk.workspace.renamed": {
            const id = typeof data.id === "number" ? data.id : wsId;
            if (id === null || typeof data.name !== "string") return null;
            const projRoot = typeof data.projectRoot === "string" ? data.projectRoot : null;
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: id,
                sessionId: sessId,
                data: {
                    id,
                    name: data.name,
                    projectRoot: projRoot,
                    projectLabel: typeof data.projectLabel === "string" ? data.projectLabel : projRoot,
                },
            });
        }
        case "xyz.plurnk.workspace.archived": {
            const id = typeof data.id === "number" ? data.id : wsId;
            if (id === null) return null;
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: id,
                sessionId: sessId,
                data: { id, archivedAt: data.archivedAt ?? null },
            });
        }
        case "xyz.plurnk.session.created": {
            const id = typeof data.id === "number" ? data.id : sessId;
            const targetWsId = typeof data.workspaceId === "number" ? data.workspaceId : wsId;
            if (id === null || targetWsId === null || typeof data.name !== "string") return null;
            const prevWs = state.workspaces.get(targetWsId);
            const projRoot = typeof data.projectRoot === "string"
                ? data.projectRoot
                : data.projectRoot === null ? null : (prevWs?.projectRoot ?? null);
            const projLabel = typeof data.projectLabel === "string"
                ? data.projectLabel
                : data.projectLabel === null ? null : (prevWs?.projectLabel ?? projRoot);
            const parentSessionId = typeof data.parentSessionId === "number" ? data.parentSessionId : null;
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: targetWsId,
                sessionId: id,
                data: {
                    ...data,
                    id,
                    workspaceId: targetWsId,
                    workspaceName: typeof data.workspaceName === "string" ? data.workspaceName : (prevWs?.name ?? String(targetWsId)),
                    projectRoot: projRoot,
                    projectLabel: projLabel,
                    parentSessionId,
                    kind: asSessionKind(data.kind) ?? (parentSessionId === null ? "root" : "work"),
                    lifecycle: typeof data.lifecycle === "string" ? data.lifecycle : "idle",
                },
            });
        }
        case "xyz.plurnk.session.archived":
        case "xyz.plurnk.session.deleted": {
            if (wsId === null) return null;
            const sessionIds = Array.isArray(data.sessionIds)
                ? data.sessionIds.filter((v) => typeof v === "number")
                : (typeof data.id === "number" ? [data.id] : (sessId !== null ? [sessId] : []));
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: wsId,
                sessionId: sessId,
                data: { ...data, sessionIds, archivedAt: data.archivedAt ?? null },
            });
        }
        case "xyz.plurnk.session.titled": {
            const sid = typeof data.id === "number" ? data.id : sessId;
            if (wsId === null || sid === null || typeof data.title !== "string") return null;
            return asEnvelope({ id: notifId, event, timestamp, workspaceId: wsId, sessionId: sid, data: { id: sid, title: data.title } });
        }
        case "xyz.plurnk.session.policy": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            if (wsId === null || sid === null) return null;
            return asEnvelope({ id: notifId, event, timestamp, workspaceId: wsId, sessionId: sid, data: { ...data, sessionId: sid } });
        }
        case "xyz.plurnk.session.replied": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            const reply = parseWatchReply(data.reply);
            if (wsId === null || sid === null || reply === null) return null;
            return asEnvelope({ id: notifId, event, timestamp, workspaceId: wsId, sessionId: sid, data: { sessionId: sid, reply } });
        }
        case "xyz.plurnk.loop.started": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            if (wsId === null || sid === null) return null;
            const snap = isRecord(data.session) && typeof data.session.id === "number" && typeof data.session.name === "string"
                ? normalizeRawSession({ ...data.session, workspaceId: typeof data.session.workspaceId === "number" ? data.session.workspaceId : wsId })
                : undefined;
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: wsId,
                sessionId: sid,
                data: {
                    ...data,
                    sessionId: sid,
                    ...(typeof data.opening === "string" && data.opening.trim() !== "" ? { opening: data.opening.trim() } : { opening: undefined }),
                    ...(snap ? { session: snap } : { session: undefined }),
                },
            });
        }
        case "xyz.plurnk.loop.parked": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            if (wsId === null || sid === null) return null;
            return asEnvelope({ id: notifId, event, timestamp, workspaceId: wsId, sessionId: sid, data: { ...data, sessionId: sid } });
        }
        case "xyz.plurnk.loop.proposal": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            if (wsId === null || sid === null || typeof data.logEntryId !== "number") return null;
            const decision = isRecord(data.disposition) && typeof data.disposition.decision === "string"
                ? data.disposition.decision
                : "review";
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: wsId,
                sessionId: sid,
                data: { ...data, sessionId: sid, logEntryId: data.logEntryId, disposition: { decision } },
            });
        }
        case "xyz.plurnk.loop.interaction": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            if (wsId === null || sid === null || typeof data.interactionId !== "number") return null;
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: wsId,
                sessionId: sid,
                data: { ...data, sessionId: sid, interactionId: data.interactionId },
            });
        }
        case "xyz.plurnk.loop.gate-settled": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            if (wsId === null || sid === null) return null;
            if (data.kind === "proposal" && typeof data.logEntryId === "number") {
                return asEnvelope({ id: notifId, event, timestamp, workspaceId: wsId, sessionId: sid, data: { kind: "proposal", sessionId: sid, logEntryId: data.logEntryId } });
            }
            if (data.kind === "interaction" && typeof data.interactionId === "number") {
                return asEnvelope({ id: notifId, event, timestamp, workspaceId: wsId, sessionId: sid, data: { kind: "interaction", sessionId: sid, interactionId: data.interactionId } });
            }
            return null;
        }
        case "xyz.plurnk.loop.terminated": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : sessId;
            if (wsId === null || sid === null) return null;
            const status = isRecord(data.result) && typeof data.result.status === "number" ? data.result.status : 200;
            return asEnvelope({
                id: notifId,
                event,
                timestamp,
                workspaceId: wsId,
                sessionId: sid,
                data: { ...data, sessionId: sid, result: { status } },
            });
        }
        default:
            return null;
    }
}

/**
 * @param {WatchState} state
 * @param {unknown} raw
 * @returns {WatchReduceOutcome}
 */
export function reduceWatchNotification(state, raw) {
    if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.data)) {
        return { state, changed: false, resyncRequired: false, snapshotReason: null };
    }
    const event = raw.type;
    const { data } = raw;
    const notifId = parseNotificationSeq(raw.id, state.lastEventId);
    const wsId = typeof raw.workspaceid === "number" ? raw.workspaceid : null;
    const sessId = typeof raw.sessionid === "number" ? raw.sessionid : null;
    const nextLastId = Math.max(state.lastEventId, notifId);

    if (event === "xyz.plurnk.notifications.snapshot") {
        const snapshotReason = typeof data.reason === "string" ? data.reason : "initial";
        const hydrated = hydrateWatchState(data, wsId);
        return {
            state: { ...hydrated, storage: state.storage },
            changed: true,
            resyncRequired: false,
            snapshotReason,
        };
    }

    if (event === "xyz.plurnk.workspace.deleted") {
        const id = typeof data.id === "number" ? data.id : wsId;
        if (id === null) {
            return { state: { ...state, lastEventId: nextLastId }, changed: false, resyncRequired: false, snapshotReason: null };
        }
        const hadWorkspace = state.workspaces.has(id);
        const workspaces = hadWorkspace ? new Map(state.workspaces) : state.workspaces;
        if (hadWorkspace) /** @type {Map<number, WatchWorkspace>} */ (workspaces).delete(id);
        let sessions = state.sessions;
        let proposals = state.proposals;
        let interactions = state.interactions;
        const nextSessions = new Map(state.sessions);
        /** @type {Set<number>} */
        const removedIds = new Set();
        for (const [key, sess] of state.sessions) {
            if (sess.workspaceId === id) {
                nextSessions.delete(key);
                removedIds.add(sess.id);
            }
        }
        if (removedIds.size > 0) {
            sessions = nextSessions;
            const cleaned = removeWorkspaceSessionGates(id, removedIds, proposals, interactions);
            proposals = cleaned.nextProposals;
            interactions = cleaned.nextInteractions;
        }
        return {
            state: { ...state, lastEventId: nextLastId, workspaces, sessions, proposals, interactions },
            changed: hadWorkspace || removedIds.size > 0,
            resyncRequired: state.omitted > 0,
            snapshotReason: null,
        };
    }

    if (event === "xyz.plurnk.storage.changed") {
        const nextStorage = parseStorageSummary(data);
        if (nextStorage === null) {
            return { state: { ...state, lastEventId: nextLastId }, changed: false, resyncRequired: false, snapshotReason: null };
        }
        const prev = state.storage;
        const unchanged = prev !== null
            && prev.state === nextStorage.state
            && prev.usedBytes === nextStorage.usedBytes
            && prev.quotaBytes === nextStorage.quotaBytes
            && prev.percent === nextStorage.percent
            && prev.reclaimableBytes === nextStorage.reclaimableBytes
            && prev.workspaceId === nextStorage.workspaceId;
        return {
            state: { ...state, lastEventId: nextLastId, storage: unchanged ? prev : nextStorage },
            changed: !unchanged,
            resyncRequired: false,
            snapshotReason: null,
        };
    }

    const envelope = toContractEnvelope(state, event, data, notifId, wsId, sessId);
    if (envelope === null) {
        return { state: { ...state, lastEventId: nextLastId }, changed: false, resyncRequired: false, snapshotReason: null };
    }
    const baseOutcome = reduceBaseWatchNotification(state, envelope);
    let nextSessions = baseOutcome.state.sessions;
    if (event === "xyz.plurnk.session.created" && data.origin === "model" && typeof data.title === "string" && data.title.trim() !== "") {
        const createdId = typeof data.id === "number" ? data.id : sessId;
        const targetWsId = typeof data.workspaceId === "number" ? data.workspaceId : wsId;
        if (createdId !== null && targetWsId !== null) {
            const sKey = watchSessionKey(targetWsId, createdId);
            const cur = nextSessions.get(sKey);
            if (cur && cur.title !== data.title.trim()) {
                const copy = new Map(nextSessions);
                copy.set(sKey, { ...cur, title: data.title.trim() });
                nextSessions = copy;
            }
        }
    }
    return {
        state: {
            ...baseOutcome.state,
            sessions: nextSessions,
            storage: state.storage,
        },
        changed: baseOutcome.changed,
        resyncRequired: baseOutcome.resyncRequired,
        snapshotReason: null,
    };
}
