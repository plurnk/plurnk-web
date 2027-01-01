import managementAction from "./management-action.js";
import { orderByReply } from "./session-selection.js";
import { asSessionKind, asSessionOrigin, isRecord, lifecycleOfLoopStatus } from "./watch-store.js";

export { asSessionKind, isRecord };

/**
 * @typedef {{
 *   readonly id: number,
 *   readonly name: string,
 *   readonly parentSessionId: number | null,
 *   readonly parentName?: string | null,
 *   readonly parentOrigin?: string | null,
 *   readonly kind: "root" | "work" | "fork",
 *   readonly lifecycle: string,
 *   readonly gates: number,
 *   readonly title?: string | null,
 *   readonly replyId: number | null,
 *   readonly archived: boolean,
 * }} WorkbenchSession
 */

/** @type {WeakMap<Map<number, WorkbenchSession>, Map<number, Set<string>>>} */
const openGatesByStore = new WeakMap();

/** @param {Map<number, WorkbenchSession>} sessionsById */
function getOpenGatesMap(sessionsById) {
    let map = openGatesByStore.get(sessionsById);
    if (!map) {
        map = new Map();
        openGatesByStore.set(sessionsById, map);
    }
    return map;
}

/**
 * {§web-workspace-tabs} Order every unarchived (`archived_at IS NULL`) model session by creation (`id ASC`)
 * with child sessions grouped immediately after their parent.
 * @param {ReadonlyMap<number, WorkbenchSession>} sessionsById
 * @returns {WorkbenchSession[]}
 */
export function computeOrderedUnarchived(sessionsById) {
    const unarchived = [...sessionsById.values()]
        .filter((entry) => !entry.archived)
        .toSorted((a, b) => a.id - b.id);
    const unarchivedIds = new Set(unarchived.map(({ id }) => id));
    const childrenByParent = Map.groupBy(
        unarchived,
        (entry) => entry.parentSessionId !== null && unarchivedIds.has(entry.parentSessionId) ? entry.parentSessionId : null,
    );
    /** @type {WorkbenchSession[]} */
    const ordered = [];
    /** @param {number | null} parentId */
    const visit = (parentId) => {
        for (const entry of childrenByParent.get(parentId) ?? []) {
            ordered.push(entry);
            visit(entry.id);
        }
    };
    visit(null);
    return ordered;
}

/**
 * {§web-directory-documents} Select the initial session when no `#<session>` fragment is provided.
 * Prefers the most recently active unarchived root session, else any unarchived session.
 * Returns `undefined` when an unarchived workspace has zero unarchived sessions so `#workspace-empty` renders honestly;
 * for an archived workspace, falls back to the first session so its transcript remains readable.
 * @param {readonly WorkbenchSession[]} allModelSessions
 * @param {boolean} [workspaceArchived]
 * @returns {WorkbenchSession | undefined}
 */
export function selectInitialWorkbenchSession(allModelSessions, workspaceArchived = false) {
    const unarchivedModel = allModelSessions.filter(({ archived }) => !archived);
    const withReplyShape = (/** @type {WorkbenchSession} */ entry) => ({
        ...entry,
        reply: entry.replyId !== null ? { id: entry.replyId } : null,
    });
    const unarchivedRoots = unarchivedModel
        .filter(({ parentSessionId }) => parentSessionId === null)
        .toSorted((a, b) => orderByReply(withReplyShape(a), withReplyShape(b)) || a.id - b.id);
    return unarchivedRoots.find(({ replyId }) => replyId !== null)
        ?? unarchivedRoots.find(({ name }) => name === "session1")
        ?? unarchivedRoots[0]
        ?? unarchivedModel.toSorted((a, b) => orderByReply(withReplyShape(a), withReplyShape(b)) || a.id - b.id)[0]
        ?? (workspaceArchived ? allModelSessions[0] : undefined);
}

/**
 * {§web-directory-documents} Hydrate `sessionsById` from a single `/acp` `session/list` (`archived: "include"`) call for `workspaceName`.
 * @param {string} workspaceName
 * @param {AbortSignal} signal
 * @param {Map<number, WorkbenchSession>} sessionsById
 */
export async function loadWorkbenchSessionsFromAcp(workspaceName, signal, sessionsById) {
    const overviewRes = await managementAction("session/list", {
        archived: "include",
        _meta: { plurnk: { workspaceName, limit: 1000 } },
    }, "", signal);

    const rawOverviewSessions = isRecord(overviewRes) && Array.isArray(overviewRes.sessions) ? overviewRes.sessions : [];
    sessionsById.clear();
    openGatesByStore.delete(sessionsById);
    for (const item of rawOverviewSessions) {
        if (!isRecord(item)) continue;
        const meta = isRecord(item._meta) && isRecord(item._meta.plurnk) ? item._meta.plurnk : null;
        if (!meta || typeof meta.id !== "number" || typeof meta.name !== "string") continue;
        const parentSessionId = typeof meta.parentSessionId === "number" ? meta.parentSessionId : null;
        const resolvedTitle = typeof meta.title === "string" && meta.title.trim() !== ""
            ? meta.title.trim()
            : null;
        const replyId = isRecord(meta.reply) && typeof meta.reply.id === "number" ? meta.reply.id : null;
        sessionsById.set(meta.id, {
            id: meta.id,
            name: meta.name,
            parentSessionId,
            parentName: typeof meta.parentName === "string" ? meta.parentName : null,
            parentOrigin: asSessionOrigin(meta.parentOrigin),
            kind: asSessionKind(meta.kind) ?? (parentSessionId === null ? "root" : "work"),
            lifecycle: typeof meta.lifecycle === "string" ? meta.lifecycle : "idle",
            gates: typeof meta.gates === "number" ? meta.gates : 0,
            title: resolvedTitle,
            replyId,
            archived: item.archived === true || meta.archived === true,
        });
    }
}

/**
 * {§web-workspace-tabs} Apply a live `/notifications` Watch SSE event to `sessionsById` and workspace metadata.
 * @param {unknown} raw
 * @param {{
 *   readonly workspaceId: number,
 *   readonly sessionsById: Map<number, WorkbenchSession>,
 *   readonly onWorkspaceRenamed: (name: string) => void,
 *   readonly onWorkspaceArchived?: (archived: boolean) => void,
 *   readonly onWorkspaceDeleted?: () => void,
 *   readonly onWorkspaceMetaFromSession: (meta: { workspaceName?: string, projectRoot?: string | null, projectLabel?: string | null }) => void,
 *   readonly onSessionArchived?: (id: number, existing: WorkbenchSession | undefined) => void,
 *   readonly onSessionDeleted: (id: number, existing: WorkbenchSession | undefined) => void,
 *   readonly onReconcileTabs: () => void,
 *   readonly onSyncHeaderControls: () => void,
 *   readonly onResync: () => void,
 * }} ctx
 */
export function applyWorkbenchNotification(raw, ctx) {
    if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.data)) return;
    const event = raw.type;
    const { data } = raw;
    const notifWorkspaceId = typeof raw.workspaceid === "number" ? raw.workspaceid : null;
    const notifSessionId = typeof raw.sessionid === "number" ? raw.sessionid : null;
    const { workspaceId, sessionsById } = ctx;
    const gatesBySession = getOpenGatesMap(sessionsById);

    switch (event) {
        case "xyz.plurnk.notifications.snapshot": {
            if (typeof data.reason === "string" && data.reason !== "initial") {
                ctx.onResync();
                return;
            }
            const rawWorkspaces = Array.isArray(data.workspaces) ? data.workspaces : [];
            const wsMeta = rawWorkspaces.find((ws) => isRecord(ws) && ws.id === workspaceId);
            if (isRecord(wsMeta)) {
                ctx.onWorkspaceMetaFromSession({
                    ...(typeof wsMeta.name === "string" ? { workspaceName: wsMeta.name } : {}),
                    ...(typeof wsMeta.projectRoot === "string"
                        ? { projectRoot: wsMeta.projectRoot }
                        : wsMeta.projectRoot === null ? { projectRoot: null } : {}),
                    ...(typeof wsMeta.projectLabel === "string"
                        ? { projectLabel: wsMeta.projectLabel }
                        : wsMeta.projectLabel === null ? { projectLabel: null } : {}),
                });
            }
            const rawSessions = Array.isArray(data.sessions) ? data.sessions : [];
            /** @type {Set<number>} */
            const wsSessionIds = new Set();
            for (const s of rawSessions) {
                if (isRecord(s) && s.workspaceId === workspaceId && typeof s.id === "number") {
                    wsSessionIds.add(s.id);
                    gatesBySession.set(s.id, new Set());
                }
            }
            const rawProposals = Array.isArray(data.proposals) ? data.proposals : [];
            for (const p of rawProposals) {
                if (!isRecord(p) || typeof p.sessionId !== "number" || typeof p.logEntryId !== "number") continue;
                if (isRecord(p.disposition) && p.disposition.decision !== "review") continue;
                if (wsSessionIds.has(p.sessionId) || notifWorkspaceId === workspaceId) {
                    let set = gatesBySession.get(p.sessionId);
                    if (!set) { set = new Set(); gatesBySession.set(p.sessionId, set); }
                    set.add(`p:${p.logEntryId}`);
                }
            }
            const rawInteractions = Array.isArray(data.interactions) ? data.interactions : [];
            for (const i of rawInteractions) {
                if (!isRecord(i) || typeof i.sessionId !== "number" || typeof i.interactionId !== "number") continue;
                if (wsSessionIds.has(i.sessionId) || notifWorkspaceId === workspaceId) {
                    let set = gatesBySession.get(i.sessionId);
                    if (!set) { set = new Set(); gatesBySession.set(i.sessionId, set); }
                    set.add(`i:${i.interactionId}`);
                }
            }
            let changed = false;
            for (const s of rawSessions) {
                if (!isRecord(s) || s.workspaceId !== workspaceId || typeof s.id !== "number" || typeof s.name !== "string") {
                    continue;
                }
                const prev = sessionsById.get(s.id);
                const parentSessionId = typeof s.parentSessionId === "number" ? s.parentSessionId : null;
                const title = typeof s.title === "string" && s.title.trim() !== "" ? s.title.trim() : (prev?.title ?? null);
                const replyId = isRecord(s.reply) && typeof s.reply.id === "number" ? s.reply.id : (prev?.replyId ?? null);
                const lifecycle = typeof s.lifecycle === "string" ? s.lifecycle : (prev?.lifecycle ?? "idle");
                const trackedCount = gatesBySession.get(s.id)?.size ?? 0;
                const reportedGates = typeof s.gates === "number" ? s.gates : (prev?.gates ?? 0);
                sessionsById.set(s.id, {
                    id: s.id,
                    name: s.name,
                    parentSessionId,
                    parentName: typeof s.parentName === "string" ? s.parentName : (prev?.parentName ?? null),
                    parentOrigin: asSessionOrigin(s.parentOrigin) ?? prev?.parentOrigin ?? null,
                    kind: asSessionKind(s.kind) ?? prev?.kind ?? (parentSessionId === null ? "root" : "work"),
                    lifecycle,
                    gates: Math.max(reportedGates, trackedCount),
                    title,
                    replyId,
                    archived: false,
                });
                changed = true;
            }
            for (const [existingId, existing] of sessionsById) {
                if (!wsSessionIds.has(existingId) && !existing.archived) {
                    gatesBySession.delete(existingId);
                    ctx.onSessionArchived?.(existingId, existing);
                    sessionsById.set(existingId, { ...existing, archived: true, gates: 0 });
                    changed = true;
                }
            }
            if (changed) {
                ctx.onReconcileTabs();
                ctx.onSyncHeaderControls();
            }
            return;
        }
        case "xyz.plurnk.notifications.resync": {
            ctx.onResync();
            return;
        }
        case "xyz.plurnk.workspace.renamed": {
            const id = typeof data.id === "number" ? data.id : notifWorkspaceId;
            const name = typeof data.name === "string" ? data.name : null;
            if (id !== workspaceId || name === null) return;
            ctx.onWorkspaceRenamed(name);
            ctx.onReconcileTabs();
            return;
        }
        case "xyz.plurnk.workspace.archived": {
            const id = typeof data.id === "number" ? data.id : notifWorkspaceId;
            if (id !== workspaceId) return;
            const isArchived = data.archivedAt !== null && data.archivedAt !== undefined;
            ctx.onWorkspaceArchived?.(isArchived);
            return;
        }
        case "xyz.plurnk.workspace.deleted": {
            const id = typeof data.id === "number" ? data.id : notifWorkspaceId;
            if (id !== workspaceId) return;
            ctx.onWorkspaceDeleted?.();
            return;
        }
        case "xyz.plurnk.session.created": {
            const id = typeof data.id === "number" ? data.id : notifSessionId;
            const wsId = typeof data.workspaceId === "number" ? data.workspaceId : notifWorkspaceId;
            if (id === null || wsId !== workspaceId || typeof data.name !== "string") return;
            ctx.onWorkspaceMetaFromSession({
                ...(typeof data.workspaceName === "string" ? { workspaceName: data.workspaceName } : {}),
                ...(typeof data.projectRoot === "string"
                    ? { projectRoot: data.projectRoot }
                    : data.projectRoot === null ? { projectRoot: null } : {}),
                ...(typeof data.projectLabel === "string"
                    ? { projectLabel: data.projectLabel }
                    : data.projectLabel === null ? { projectLabel: null } : {}),
            });
            if (data.origin !== "model") return;
            const parentSessionId = typeof data.parentSessionId === "number" ? data.parentSessionId : null;
            const parentEntry = parentSessionId !== null ? sessionsById.get(parentSessionId) : undefined;
            const kind = asSessionKind(data.kind) ?? (parentSessionId === null ? "root" : "work");
            const lifecycle = typeof data.lifecycle === "string" ? data.lifecycle : "idle";
            const title = typeof data.title === "string" && data.title.trim() !== "" ? data.title.trim() : null;
            const prev = sessionsById.get(id);
            const trackedCount = gatesBySession.get(id)?.size ?? 0;
            sessionsById.set(id, {
                id,
                name: data.name,
                parentSessionId,
                parentName: parentSessionId === null ? null : (parentEntry?.name ?? prev?.parentName ?? "_plurnk"),
                parentOrigin: parentSessionId === null ? null : (parentEntry !== undefined ? "model" : (prev?.parentOrigin ?? "_plurnk")),
                kind,
                lifecycle: prev?.lifecycle && prev.lifecycle !== "idle" ? prev.lifecycle : lifecycle,
                gates: Math.max(prev?.gates ?? 0, trackedCount),
                title: title ?? prev?.title ?? null,
                replyId: prev?.replyId ?? null,
                archived: false,
            });
            ctx.onReconcileTabs();
            return;
        }
        case "xyz.plurnk.session.titled": {
            if (notifWorkspaceId !== workspaceId) return;
            const sid = typeof data.id === "number" ? data.id : notifSessionId;
            if (sid === null) return;
            const cur = sessionsById.get(sid);
            if (!cur) return;
            const nextTitle = typeof data.title === "string" && data.title.trim() !== "" ? data.title.trim() : null;
            if ((cur.title ?? null) === nextTitle) return;
            sessionsById.set(sid, { ...cur, title: nextTitle });
            ctx.onReconcileTabs();
            ctx.onSyncHeaderControls();
            return;
        }
        case "xyz.plurnk.session.archived": {
            if (notifWorkspaceId !== workspaceId) return;
            const isArchived = data.archivedAt !== null && data.archivedAt !== undefined;
            const ids = Array.isArray(data.sessionIds) ? data.sessionIds : (typeof data.id === "number" ? [data.id] : []);
            if (!isArchived && ids.some((sid) => typeof sid === "number" && !sessionsById.has(sid))) {
                ctx.onResync();
                return;
            }
            let changed = false;
            for (const sid of ids) {
                if (typeof sid !== "number") continue;
                if (isArchived) gatesBySession.delete(sid);
                const cur = sessionsById.get(sid);
                if (isArchived) ctx.onSessionArchived?.(sid, cur);
                if (cur && cur.archived !== isArchived) {
                    sessionsById.set(sid, { ...cur, archived: isArchived, ...(isArchived ? { gates: 0 } : {}) });
                    changed = true;
                }
            }
            if (changed) ctx.onReconcileTabs();
            return;
        }
        case "xyz.plurnk.session.deleted": {
            if (notifWorkspaceId !== workspaceId) return;
            const ids = Array.isArray(data.sessionIds) ? data.sessionIds : (typeof data.id === "number" ? [data.id] : []);
            let changed = false;
            for (const sid of ids) {
                if (typeof sid !== "number") continue;
                gatesBySession.delete(sid);
                const existing = sessionsById.get(sid);
                ctx.onSessionDeleted(sid, existing);
                if (sessionsById.delete(sid)) {
                    changed = true;
                }
            }
            if (changed) ctx.onReconcileTabs();
            return;
        }
        case "xyz.plurnk.session.replied": {
            if (notifWorkspaceId !== workspaceId) return;
            const sid = typeof data.sessionId === "number" ? data.sessionId : notifSessionId;
            const replyId = isRecord(data.reply) && typeof data.reply.id === "number" ? data.reply.id : null;
            if (sid === null || replyId === null) return;
            const cur = sessionsById.get(sid);
            if (!cur || (cur.replyId !== null && cur.replyId >= replyId)) return;
            sessionsById.set(sid, { ...cur, replyId });
            ctx.onReconcileTabs();
            return;
        }
        case "xyz.plurnk.loop.proposal":
        case "xyz.plurnk.loop.interaction": {
            const sid = typeof data.sessionId === "number" ? data.sessionId : notifSessionId;
            if (notifWorkspaceId !== workspaceId || sid === null) return;
            if (event === "xyz.plurnk.loop.proposal" && isRecord(data.disposition) && data.disposition.decision !== "review") return;
            const gateId = event === "xyz.plurnk.loop.proposal"
                ? (typeof data.logEntryId === "number" ? `p:${data.logEntryId}` : null)
                : (typeof data.interactionId === "number" ? `i:${data.interactionId}` : null);
            let gateSet = gatesBySession.get(sid);
            if (gateId !== null) {
                if (!gateSet) {
                    gateSet = new Set();
                    gatesBySession.set(sid, gateSet);
                }
                gateSet.add(gateId);
            }
            const cur = sessionsById.get(sid);
            if (!cur) return;
            const nextGates = gateSet ? Math.max(gateSet.size, gateId === null ? cur.gates + 1 : gateSet.size) : cur.gates + 1;
            sessionsById.set(sid, { ...cur, lifecycle: "running", gates: nextGates });
            ctx.onReconcileTabs();
            return;
        }
        case "xyz.plurnk.loop.gate-settled": {
            if (notifWorkspaceId !== workspaceId) return;
            const sid = typeof data.sessionId === "number" ? data.sessionId : notifSessionId;
            if (sid === null) return;
            const cur = sessionsById.get(sid);
            const gateId = data.kind === "proposal" && typeof data.logEntryId === "number"
                ? `p:${data.logEntryId}`
                : data.kind === "interaction" && typeof data.interactionId === "number"
                    ? `i:${data.interactionId}`
                    : null;
            const gateSet = gatesBySession.get(sid);
            if (gateSet !== undefined) {
                if (gateId !== null && !gateSet.delete(gateId)) return;
                if (!cur || cur.gates === gateSet.size) return;
                sessionsById.set(sid, { ...cur, gates: gateSet.size });
                ctx.onReconcileTabs();
                return;
            }
            if (!cur || cur.gates <= 0) return;
            sessionsById.set(sid, { ...cur, gates: Math.max(0, cur.gates - 1) });
            ctx.onReconcileTabs();
            return;
        }
        case "xyz.plurnk.loop.started":
        case "xyz.plurnk.loop.parked": {
            if (notifWorkspaceId !== workspaceId) return;
            const sid = typeof data.sessionId === "number" ? data.sessionId : notifSessionId;
            if (sid === null) return;
            const lifecycle = event === "xyz.plurnk.loop.parked" ? "parked" : "running";
            const cur = sessionsById.get(sid);
            if (!cur) {
                if (event === "xyz.plurnk.loop.started" && isRecord(data.session)) {
                    const snap = data.session;
                    if (typeof snap.name !== "string") return;
                    const parentSessionId = typeof snap.parentSessionId === "number" ? snap.parentSessionId : null;
                    const trackedCount = gatesBySession.get(sid)?.size ?? 0;
                    sessionsById.set(sid, {
                        id: sid,
                        name: snap.name,
                        parentSessionId,
                        parentName: typeof snap.parentName === "string" ? snap.parentName : null,
                        parentOrigin: asSessionOrigin(snap.parentOrigin),
                        kind: asSessionKind(snap.kind) ?? (parentSessionId === null ? "root" : "work"),
                        lifecycle: "running",
                        gates: Math.max(typeof snap.gates === "number" ? snap.gates : 0, trackedCount),
                        title: typeof snap.title === "string" && snap.title.trim() !== "" ? snap.title.trim() : null,
                        replyId: isRecord(snap.reply) && typeof snap.reply.id === "number" ? snap.reply.id : null,
                        archived: false,
                    });
                    ctx.onReconcileTabs();
                }
                return;
            }
            if (cur.lifecycle !== lifecycle) {
                sessionsById.set(sid, { ...cur, lifecycle });
                ctx.onReconcileTabs();
            }
            return;
        }
        case "xyz.plurnk.loop.terminated": {
            if (notifWorkspaceId !== workspaceId) return;
            const sid = typeof data.sessionId === "number" ? data.sessionId : notifSessionId;
            if (sid === null) return;
            gatesBySession.delete(sid);
            const cur = sessionsById.get(sid);
            if (!cur) return;
            const status = isRecord(data.result) && typeof data.result.status === "number" ? data.result.status : 200;
            const lifecycle = lifecycleOfLoopStatus(status);
            if (cur.lifecycle !== lifecycle || cur.gates !== 0) {
                sessionsById.set(sid, { ...cur, lifecycle, gates: 0 });
                ctx.onReconcileTabs();
            }
            return;
        }
        default:
            return;
    }
}
