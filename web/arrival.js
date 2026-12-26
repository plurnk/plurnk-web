import { $, the } from "on_the_money";
import { DEFAULT_SESSION_NAME, directoryPath, filesPath, settingsPath } from "../src/directory-addresses.js";
import {
    daemonPolicy,
    formatPageTitle,
    hasAnyChatPolicy,
    hasGlobalAcp,
    policyFilesCeiling,
    resolveWorkspaceChatAccess,
    resolveWorkspaceFileAccess,
    resolveWorkspaceScheduleAccess,
    resolveWorkspaceSessionAccess,
} from "./endpoints.js";
import renderInPageError from "./error-view.js";
import describeFailure from "./failure.js";
import managementAction from "./management-action.js";
import { isPageDeparture, visitSignal } from "./page-lifetime.js";
import { orderByReply } from "./session-selection.js";
import { allocateSequentialResource, isRecord, parseWorkspaceList } from "./workspace-records.js";

/**
 * {§web-arrival} {§web-workspace-files} Render the non-chat workspace home surface when the principal holds `files:*` (or `schedule:*`) without Chat authority.
 * Auto-enters `/files/<workspace>` when exactly 1 accessible files workspace exists, enters `/settings/schedule?workspace=<ws>` when schedule-only,
 * renders an honest empty state when 0 exist, and renders cards linking to `/files/<workspace>` when >1 exist.
 *
 * @param {HTMLElement} main
 * @param {readonly import("./workspace-records.js").WorkspaceSummary[]} listedWorkspaces
 */
function renderNonChatArrival(main, listedWorkspaces) {
    const accessibleFiles = listedWorkspaces.filter(
        (ws) => ws.archivedAt === null
            && (ws.projectLabel ?? ws.projectRoot) !== null
            && filesPath(ws.name) !== null
            && resolveWorkspaceFileAccess(ws) !== "none",
    );

    if (accessibleFiles.length === 1) {
        const onlyTarget = filesPath(accessibleFiles[0].name);
        if (onlyTarget !== null) {
            location.replace(onlyTarget);
            return;
        }
    }

    if (accessibleFiles.length === 0) {
        const scheduleWs = listedWorkspaces.find(
            (ws) => ws.archivedAt === null && resolveWorkspaceScheduleAccess(ws) !== "none",
        );
        if (scheduleWs !== undefined) {
            const schedHref = settingsPath("schedule", { workspace: scheduleWs.name });
            if (schedHref !== null) {
                location.replace(schedHref);
                return;
            }
        }
    }

    main.replaceChildren();
    const section = $.clone(main, "#files-only-home");
    if (!(section instanceof HTMLElement)) return;
    const emptyEl = $(section, "[data-files-home-empty]");
    const listEl = $(section, "ul[data-files-workspace-list]");

    if (accessibleFiles.length === 0) {
        the("page-title", formatPageTitle("Files"));
        if (emptyEl instanceof HTMLElement) {
            emptyEl.hidden = false;
            const unavailableByPolicy = policyFilesCeiling() === "none" || daemonPolicy()?.projectRoot === "none";
            the(emptyEl, "files-home-empty", unavailableByPolicy
                ? "No files workspaces are available for your current access."
                : "No accessible workspaces are available.");
        }
        return;
    }

    the("page-title", formatPageTitle("Workspaces"));
    if (emptyEl instanceof HTMLElement) emptyEl.hidden = true;
    if (!(listEl instanceof HTMLUListElement)) return;

    for (const ws of accessibleFiles) {
        const href = filesPath(ws.name);
        if (href === null) continue;
        const card = $.clone(listEl, "#files-only-workspace-card");
        if (!(card instanceof HTMLLIElement)) continue;
        const hasFolder = (ws.projectLabel ?? ws.projectRoot) !== null;
        const access = resolveWorkspaceFileAccess(ws);
        card.dataset.workspaceId = String(ws.id);
        card.dataset.workspaceName = ws.name;
        card.dataset.folder = hasFolder ? "true" : "false";
        card.dataset.fileAccess = access;

        const article = $(card, "article");
        if (article instanceof HTMLElement) {
            article.setAttribute("aria-label", hasFolder ? "Project workspace" : "Folderless workspace");
        }
        const link = $(card, "a[data-files-workspace-link]");
        if (link instanceof HTMLAnchorElement) {
            link.href = href;
        }
        const glyphEl = $(card, "[data-workspace-glyph]");
        if (glyphEl instanceof HTMLElement) {
            glyphEl.textContent = hasFolder ? "🗂️" : "☁️";
        }
        const badge = $(card, "[data-files-access-badge]");
        if (badge instanceof HTMLElement) {
            badge.hidden = false;
        }
        the(card, {
            name: ws.name,
            "access-label": access === "read" ? "Read-only" : "Read & write",
        });
        if (ws.projectLabel !== null && ws.projectLabel !== ws.name && article instanceof HTMLElement) {
            const note = $.clone(article, "#workspace-project-note");
            if (note instanceof HTMLElement) {
                the(note, "project-label", ws.projectLabel);
            }
        }
    }
}

/**
 * {§web-arrival} {§web-workspace-files} Resolve `/` over `/acp`:
 * 1. Query `workspace.list` (`includeArchived: true`) so `/acp` `initialize` policy is known before any session RPC.
 * 2. Under non-chat policy (`files:*` / `schedule:*`), enter `/files/<workspace>` (or `/settings/schedule`) directly.
 * 3. Under Chat authority (`acp`, `acp:<ws>`, `session:<ws>`, `actor:<ws>`), query `session/list` (`archived: "exclude"`) and pick the most recently active unarchived root model session; when zero unarchived model sessions exist, reuse an accessible unarchived workspace (or allocate one via `workspace.create` when global `acp`), allocate a starter session via `session/new` when session creation is authorized, and `location.replace(...)` to it.
 *
 * @param {HTMLElement} main
 */
export default async function resolveArrival(main) {
    const signal = visitSignal();
    try {
        const listedWorkspaces = parseWorkspaceList(
            await managementAction("workspace.list", { includeArchived: true }, "", signal, { returnTo: "/" }),
        );
        if (signal.aborted) return;

        if (!hasAnyChatPolicy()) {
            renderNonChatArrival(main, listedWorkspaces);
            return;
        }

        const overview = await managementAction("session/list", {
            archived: "exclude",
            _meta: { plurnk: { limit: 1000 } },
        }, "", signal, { returnTo: "/" });

        const rawSessions = isRecord(overview) && Array.isArray(overview.sessions) ? overview.sessions : [];
        /**
         * @type {Array<{
         *   id: number,
         *   name: string,
         *   workspaceName: string,
         *   parentSessionId: number | null,
         *   kind: string,
         *   lifecycle: string,
         *   gates: number,
         *   title?: string,
         *   reply: { id: number } | null,
         * }>}
         */
        const candidates = [];
        for (const item of rawSessions) {
            if (!isRecord(item)) continue;
            const meta = isRecord(item._meta) && isRecord(item._meta.plurnk) ? item._meta.plurnk : null;
            if (!meta || typeof meta.id !== "number" || typeof meta.name !== "string" || typeof meta.workspaceName !== "string") continue;
            const reply = isRecord(meta.reply) && typeof meta.reply.id === "number" ? { id: meta.reply.id } : null;
            candidates.push({
                id: meta.id,
                name: meta.name,
                workspaceName: meta.workspaceName,
                parentSessionId: typeof meta.parentSessionId === "number" ? meta.parentSessionId : null,
                kind: typeof meta.kind === "string" ? meta.kind : (typeof meta.parentSessionId === "number" ? "work" : "root"),
                lifecycle: typeof meta.lifecycle === "string" ? meta.lifecycle : "idle",
                gates: typeof meta.gates === "number" ? meta.gates : 0,
                ...(typeof meta.title === "string" ? { title: meta.title } : {}),
                reply,
            });
        }

        if (candidates.length > 0) {
            const roots = candidates.filter(({ parentSessionId }) => parentSessionId === null).toSorted(orderByReply);
            const chosen = roots[0] ?? candidates.toSorted(orderByReply)[0];
            if (chosen !== undefined) {
                const target = directoryPath({ kind: "session", workspace: chosen.workspaceName, session: chosen.name });
                if (target !== null) {
                    location.replace(target);
                    return;
                }
            }
        }

        const chatWorkspaces = listedWorkspaces.filter(
            (ws) => ws.archivedAt === null && resolveWorkspaceChatAccess(ws),
        );
        const existingWs = chatWorkspaces.find(({ projectRoot }) => projectRoot === null)
            ?? chatWorkspaces[0];

        /** @type {string} */
        let wsName;
        /** @type {Set<string>} */
        const seenSessions = new Set();

        if (existingWs !== undefined) {
            wsName = existingWs.name;
            if (!resolveWorkspaceSessionAccess(existingWs)) {
                const wsOnlyLoc = directoryPath({ kind: "workspace", workspace: wsName });
                if (wsOnlyLoc !== null) {
                    location.replace(wsOnlyLoc);
                    return;
                }
            }
            const wsSessionsRes = await managementAction(
                "workspace.sessions",
                { workspaceId: existingWs.id, includeArchived: true },
                "",
                signal,
                { workspaceId: existingWs.id, returnTo: "/" },
            );
            const rawWsSessions = isRecord(wsSessionsRes) && Array.isArray(wsSessionsRes.sessions) ? wsSessionsRes.sessions : [];
            for (const s of rawWsSessions) {
                if (!isRecord(s) || typeof s.name !== "string") continue;
                seenSessions.add(s.name);
                if (s.origin === "model" && (s.archivedAt === null || s.archivedAt === undefined)) {
                    const existingLoc = directoryPath({ kind: "session", workspace: wsName, session: s.name });
                    if (existingLoc !== null) {
                        location.replace(existingLoc);
                        return;
                    }
                }
            }
        } else if (hasGlobalAcp()) {
            const seenWorkspaces = new Set(listedWorkspaces.map(({ name }) => name));
            const allocatedWs = await allocateSequentialResource(
                "workspace",
                seenWorkspaces,
                (candidate) => managementAction("workspace.create", { name: candidate, projectRoot: null }, "", signal, { returnTo: "/" }),
            );
            const createdWs = allocatedWs.result;
            wsName = isRecord(createdWs) && typeof createdWs.workspaceName === "string" && createdWs.workspaceName !== ""
                ? createdWs.workspaceName
                : allocatedWs.name;
        } else {
            renderNonChatArrival(main, listedWorkspaces);
            return;
        }

        const allocatedSession = await allocateSequentialResource(
            "session",
            seenSessions,
            (candidate) => managementAction("session/new", {
                _meta: { plurnk: { workspace: wsName, sessionName: candidate } },
            }, "", signal, { returnTo: "/" }),
            { preferDefaultFirst: true },
        );

        const createdSession = allocatedSession.result;
        const rawSessionId = isRecord(createdSession) && typeof createdSession.sessionId === "string"
            ? createdSession.sessionId
            : "";
        const freshName = rawSessionId.includes("#")
            ? (rawSessionId.split("#")[1] || DEFAULT_SESSION_NAME)
            : allocatedSession.name;
        const loc = directoryPath({ kind: "session", workspace: wsName, session: freshName });
        if (loc === null) throw new Error("Starter session has no representable directory address.");
        location.replace(loc);
    } catch (error) {
        if (
            signal.aborted
            || isPageDeparture(error)
            || Reflect.get(Object(error), "oidcRedirecting") === true
        ) {
            return;
        }
        const { message, recovery, status: problemStatus } = await describeFailure(error);
        const status = problemStatus ?? (typeof Reflect.get(Object(error), "status") === "number"
            ? /** @type {number} */ (Reflect.get(Object(error), "status"))
            : null);
        renderInPageError(main, status, message, recovery);
    }
}
