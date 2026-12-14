import { $, $$, on, the } from "on_the_money";
import { directoryPath } from "../src/directory-addresses.js";
import managementAction from "./management-action.js";
import { navigateTo } from "./page-lifetime.js";
import { orderByReply } from "./session-selection.js";
import { readSessionConfigOptions, sessionConfigOption } from "./session-models.js";
import { isRecord } from "./session-translator.js";
import { mountCollectionBar } from "./workspace-collection.js";
import {
    allocateSequentialResource,
    parseWorkspaceList,
    parseWorkspaceSessions,
} from "./workspace-records.js";
import {
    ARCHIVE_STATE_OPTIONS,
    mountWorkspacesSettingsController,
    paginateLocalCollection,
} from "./workspace-settings-workspaces.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */
/** @typedef {import("./workspace-records.js").SessionDirectoryRow} SessionDirectoryRow */

/**
 * {§web-workspace-settings} {§web-session-creation} {§web-session-archive}
 * Mount the `service`, `workspaces` (`Workspace`), and `sessions` (`Session`) entity panels.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly refreshSessionsSection: () => Promise<void>,
 *   readonly refreshWorkspacesSection: () => Promise<void>,
 *   readonly onWorkspacesLoaded?: (workspaces: readonly WorkspaceSummary[]) => void,
 *   readonly onSessionsLoaded?: (sessions: readonly SessionDirectoryRow[]) => void,
 *   readonly openCreate?: boolean,
 * }} host
 */
export function mountWorkspaceAndSessionSettings(article, {
    getContext,
    invoke,
    runMutation,
    refreshSessionsSection,
    refreshWorkspacesSection,
    onWorkspacesLoaded,
    onSessionsLoaded,
    openCreate = false,
}) {
    const workspacePanel = $(article, '[data-settings-panel="workspaces"]');
    const sessionsPanel = $(article, '[data-settings-panel="sessions"]');

    /** @type {SessionDirectoryRow[]} */
    let cachedSessions = [];
    /** @type {Set<string>} */
    const knownSessionNames = new Set();

    const workspacesController = mountWorkspacesSettingsController(article, {
        getContext,
        invoke,
        runMutation,
        refreshWorkspacesSection,
        onWorkspacesLoaded,
    });

    const sessCollectionBar = workspacePanel instanceof HTMLElement && $(workspacePanel, "[data-collection-bar-outlet]") !== null
        ? mountCollectionBar(workspacePanel, {
            label: "sessions",
            stateOptions: ARCHIVE_STATE_OPTIONS,
            initialState: "active",
            onChange: () => { renderSessionsTable(); },
            signal: getContext().signal,
        })
        : null;

    function focusCreateInputIfRequested() {
        if (!openCreate) return;
        const wsInput = workspacePanel ? $(workspacePanel, 'form#workspace-create input[name="name"]') : null;
        if (wsInput instanceof HTMLInputElement) {
            wsInput.focus();
            return;
        }
        const sessInput = sessionsPanel ? $(sessionsPanel, 'form#session-create input[name="name"]') : null;
        if (sessInput instanceof HTMLInputElement) {
            sessInput.focus();
        }
    }

    /**
     * @param {{ readonly sessions: readonly SessionDirectoryRow[], readonly knownNames?: Iterable<string> }} parsed
     */
    function applyParsedSessions(parsed) {
        knownSessionNames.clear();
        if (parsed.knownNames) {
            for (const name of parsed.knownNames) knownSessionNames.add(name);
        } else {
            for (const row of parsed.sessions) knownSessionNames.add(row.name);
        }
        cachedSessions = [...parsed.sessions];
        onSessionsLoaded?.(cachedSessions);
    }

    function renderSessionsTable() {
        if (!(workspacePanel instanceof HTMLElement) || !sessCollectionBar) return;
        const tbody = $(workspacePanel, "[data-sessions-rows]");
        if (!tbody) return;
        const ctx = getContext();
        const params = sessCollectionBar.getParams();
        const stateFilter = typeof params.state === "string" ? params.state : "active";
        const needle = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";

        const filtered = cachedSessions.filter((row) => {
            if (stateFilter === "active" && row.archived) return false;
            if (stateFilter === "archived" && !row.archived) return false;
            if (!needle) return true;
            const hay = `#${row.name}\n${row.name}\n${row.title ?? ""}\n${row.kind}\n${row.lifecycle}`.toLowerCase();
            return hay.includes(needle);
        });
        const page = paginateLocalCollection(filtered, sessCollectionBar);
        $.cloneEach(tbody, "#session-directory-row", page, (item, row) => {
            const label = row.title ? `${row.title} (${row.name})` : row.name;
            const details = [
                row.kind !== "root" ? row.kind : "",
                row.parentName ? `parent: ${row.parentName}` : "",
            ].filter(Boolean).join(" · ") || "root";
            const sessPath = directoryPath({ kind: "session", workspace: ctx.workspaceName, session: row.name }) ?? "/";
            const badgeTone = row.archived
                ? "muted"
                : row.lifecycle === "failed"
                    ? "danger"
                    : row.lifecycle === "running" || row.lifecycle === "completed"
                        ? "ok"
                        : row.lifecycle === "queued" || row.lifecycle === "parked"
                            ? "warn"
                            : "muted";
            the(item, {
                "sess-row-name": row.name,
                "sess-row-label": label,
                "sess-row-path": sessPath,
                "sess-row-details": details,
                "sess-row-state": row.archived ? "archived" : row.lifecycle,
                "sess-row-badge": badgeTone,
                "sess-row-archived": row.archived,
                "sess-row-current": row.name === ctx.sessionName,
                "session-kind": row.kind,
            });
        });
        the(workspacePanel, {
            "collection-count": page.length,
            "collection-empty": page.length === 0,
        });
    }

    /**
     * @param {{
     *   readonly workspaces?: readonly WorkspaceSummary[],
     *   readonly sessions?: { readonly sessions: readonly SessionDirectoryRow[], readonly knownNames?: Iterable<string> },
     * }} [preloaded]
     */
    async function loadWorkspaceSection(preloaded) {
        if (!(workspacePanel instanceof HTMLElement)) return;
        const ctx = getContext();
        if (workspacePanel.hasAttribute("data-standalone-create")) {
            const workspaces = preloaded?.workspaces !== undefined
                ? [...preloaded.workspaces]
                : parseWorkspaceList(await managementAction("workspace.list", { includeArchived: true }, "", ctx.signal));
            ctx.signal.throwIfAborted();
            workspacesController.setWorkspaces(workspaces);
            return;
        }
        const activeWsCard = $(workspacePanel, "[data-active-workspace-card]");
        const wsSessSection = $(workspacePanel, "[data-workspace-sessions-section]");
        const noWsNote = $(workspacePanel, "[data-no-active-workspace]");
        if (ctx.workspaceId <= 0) {
            if (activeWsCard instanceof HTMLElement) activeWsCard.hidden = true;
            if (wsSessSection instanceof HTMLElement) wsSessSection.hidden = true;
            if (noWsNote instanceof HTMLElement) noWsNote.hidden = false;
            cachedSessions = [];
            renderSessionsTable();
            return;
        }
        if (activeWsCard instanceof HTMLElement) activeWsCard.hidden = false;
        if (wsSessSection instanceof HTMLElement) wsSessSection.hidden = false;
        if (noWsNote instanceof HTMLElement) noWsNote.hidden = true;
        const [workspaces, parsedSessions] = await Promise.all([
            preloaded?.workspaces !== undefined
                ? Promise.resolve([...preloaded.workspaces])
                : managementAction("workspace.list", { includeArchived: true }, "", ctx.signal).then(parseWorkspaceList),
            preloaded?.sessions !== undefined
                ? Promise.resolve(preloaded.sessions)
                : managementAction("workspace.sessions", {
                    workspaceId: ctx.workspaceId,
                    includeArchived: true,
                }, "", ctx.signal, { workspaceId: ctx.workspaceId }).then(parseWorkspaceSessions),
        ]);
        ctx.signal.throwIfAborted();
        workspacesController.setWorkspaces(workspaces);
        workspacesController.renderActiveWorkspaceCard(ctx);
        applyParsedSessions(parsedSessions);
        renderSessionsTable();
    }

    /**
     * @param {{ readonly sessions: readonly SessionDirectoryRow[], readonly knownNames?: Iterable<string> }} [preloaded]
     */
    async function loadSessionSection(preloaded) {
        if (!(sessionsPanel instanceof HTMLElement)) return;
        const ctx = getContext();
        if (ctx.workspaceId <= 0) {
            cachedSessions = [];
            const headingHandle = $(sessionsPanel, "[data-session-heading-handle]");
            const parentLine = $(sessionsPanel, "[data-session-parent-line]");
            const modeForm = $(sessionsPanel, "form#session-mode");
            const titleForm = $(sessionsPanel, "form#session-title");
            const noSessionNote = $(sessionsPanel, "[data-no-active-session]");
            if (headingHandle instanceof HTMLElement) headingHandle.hidden = true;
            if (parentLine instanceof HTMLElement) parentLine.hidden = true;
            if (modeForm instanceof HTMLElement) modeForm.hidden = true;
            if (titleForm instanceof HTMLElement) titleForm.hidden = true;
            if (noSessionNote instanceof HTMLElement) noSessionNote.hidden = false;
            return;
        }
        const parsedSessions = preloaded !== undefined
            ? preloaded
            : parseWorkspaceSessions(await managementAction("workspace.sessions", {
                workspaceId: ctx.workspaceId,
                includeArchived: true,
            }, "", ctx.signal, { workspaceId: ctx.workspaceId }));
        ctx.signal.throwIfAborted();
        applyParsedSessions(parsedSessions);
        if (sessionsPanel.hasAttribute("data-standalone-create")) return;
        const activeRow = ctx.sessionName !== null ? cachedSessions.find(({ name }) => name === ctx.sessionName) ?? null : null;
        const sessionRes = activeRow !== null
            ? await invoke("session/options", {}, { requireSession: true })
            : null;
        ctx.signal.throwIfAborted();
        const headingHandle = $(sessionsPanel, "[data-session-heading-handle]");
        const parentLine = $(sessionsPanel, "[data-session-parent-line]");
        const parentSlot = $(sessionsPanel, "[data-session-parent-slot]");
        const modeForm = $(sessionsPanel, "form#session-mode");
        const modeSelect = $(sessionsPanel, "#session-mode-select");
        const titleForm = $(sessionsPanel, "form#session-title");
        const noSessionNote = $(sessionsPanel, "[data-no-active-session]");
        if (activeRow !== null) {
            if (headingHandle instanceof HTMLElement) {
                headingHandle.hidden = false;
                the(headingHandle, "session-heading-code", activeRow.name);
            }
            if (noSessionNote instanceof HTMLElement) noSessionNote.hidden = true;
            if (modeForm instanceof HTMLFormElement && modeSelect instanceof HTMLSelectElement) {
                const modeOption = isRecord(sessionRes) && Array.isArray(sessionRes.configOptions)
                    ? readSessionConfigOptions(sessionRes.configOptions).mode
                    : null;
                const rawChoices = modeOption?.options ?? [];
                const choices = rawChoices.length > 0
                    ? rawChoices.map((entry) => ({
                        value: entry.value,
                        label: entry.name && entry.name !== entry.value
                            ? `${entry.value} — ${entry.name}`
                            : entry.value,
                    }))
                    : [
                        { value: "review", label: "review" },
                        { value: "accept", label: "accept" },
                        { value: "reject", label: "reject" },
                    ];
                const currentMode = typeof modeOption?.currentValue === "string" && modeOption.currentValue
                    ? modeOption.currentValue
                    : "review";
                if (document.activeElement !== modeSelect) {
                    $.cloneEach(modeSelect, "#setting-option", choices, (optEl, choice) => {
                        the(optEl, { "option-value": choice.value, "option-label": choice.label, "option-disabled": null });
                    });
                    modeSelect.value = choices.some((choice) => choice.value === currentMode) ? currentMode : choices[0].value;
                }
                modeForm.hidden = false;
            }
            if (titleForm instanceof HTMLFormElement) {
                titleForm.hidden = false;
                const titleInput = $(titleForm, 'input[name="title"]');
                if (titleInput instanceof HTMLInputElement && document.activeElement !== titleInput) {
                    titleInput.value = activeRow.title ?? "";
                }
                const sessArchBtn = $(titleForm, "[data-session-archive-btn]");
                const sessUnarchBtn = $(titleForm, "[data-session-unarchive-btn]");
                if (sessArchBtn instanceof HTMLElement) sessArchBtn.hidden = activeRow.archived;
                if (sessUnarchBtn instanceof HTMLElement) sessUnarchBtn.hidden = !activeRow.archived;
            }
            for (const input of $$(sessionsPanel, 'input[name="workspace"]')) {
                if (input instanceof HTMLInputElement && input.type === "hidden") input.value = ctx.workspaceName;
            }
            for (const input of $$(sessionsPanel, 'input[name="session"]')) {
                if (input instanceof HTMLInputElement && input.type === "hidden") input.value = activeRow.name;
            }
            if (parentLine instanceof HTMLElement && parentSlot instanceof HTMLElement && activeRow.parentName !== null) {
                parentLine.hidden = false;
                parentSlot.replaceChildren();
                const parentHref = activeRow.parentOrigin === "model"
                    ? directoryPath({ kind: "session", workspace: ctx.workspaceName, session: activeRow.parentName })
                    : null;
                if (parentHref !== null) {
                    const cloned = $.clone(parentSlot, "#session-parent-link");
                    const link = $(cloned, "a");
                    if (link instanceof HTMLAnchorElement) {
                        link.href = parentHref;
                        link.textContent = activeRow.parentName;
                        parentSlot.replaceChildren(link);
                    }
                } else {
                    parentSlot.textContent = activeRow.parentName;
                }
            } else if (parentLine instanceof HTMLElement) {
                parentLine.hidden = true;
            }
        } else {
            if (headingHandle instanceof HTMLElement) headingHandle.hidden = true;
            if (parentLine instanceof HTMLElement) parentLine.hidden = true;
            if (modeForm instanceof HTMLElement) modeForm.hidden = true;
            if (titleForm instanceof HTMLElement) titleForm.hidden = true;
            if (noSessionNote instanceof HTMLElement) noSessionNote.hidden = false;
        }
    }

    on(article, "submit", "form#session-create", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const data = new FormData(form);
        const rawName = String(data.get("name") ?? "").trim();
        const rawTitle = String(data.get("title") ?? "").trim();
        void runMutation(async (mutSignal) => {
            const ctx = getContext();
            if (!ctx.workspaceName) throw new Error("No workspace selected.");
            /** @type {unknown} */
            let created;
            if (rawName) {
                const existingSessions = await managementAction("workspace.sessions", {
                    workspace: ctx.workspaceName,
                    includeArchived: true,
                }, "", mutSignal, { workspace: ctx.workspaceName });
                const rows = isRecord(existingSessions) && Array.isArray(existingSessions.sessions) ? existingSessions.sessions : [];
                if (rows.some((row) => isRecord(row) && row.name === rawName)) {
                    throw Object.assign(new Error(`Session '${rawName}' is already in use in workspace '${ctx.workspaceName}'.`), { status: 409 });
                }
                created = await managementAction("session/new", {
                    _meta: { plurnk: { workspace: ctx.workspaceName, sessionName: rawName } },
                }, "", mutSignal);
            } else {
                const seen = new Set(knownSessionNames);
                const allocated = await allocateSequentialResource(
                    "session",
                    seen,
                    (candidate) => managementAction("session/new", {
                        _meta: { plurnk: { workspace: ctx.workspaceName, sessionName: candidate } },
                    }, "", mutSignal),
                );
                created = allocated.result;
            }
            const rawSessionId = isRecord(created) && typeof created.sessionId === "string" ? created.sessionId : "";
            const freshName = rawSessionId.includes("#") ? (rawSessionId.split("#")[1] ?? "") : rawName;
            if (freshName && rawTitle && ctx.workspaceId > 0) {
                await managementAction("session/set_title", { title: rawTitle }, `${ctx.workspaceId}#${freshName}`, mutSignal);
            }
            const dest = freshName
                ? directoryPath({ kind: "session", workspace: ctx.workspaceName, session: freshName })
                : directoryPath({ kind: "workspace", workspace: ctx.workspaceName });
            navigateTo(dest ?? "/");
            return freshName ? `Created ${freshName}.` : "Session created.";
        });
    });

    on(article, "submit", "form#session-archive", (event) => {
        event.preventDefault();
        void runMutation(async (mutSignal) => {
            const ctx = getContext();
            if (!ctx.sessionName) throw new Error("No active session selected.");
            await invoke("session/archive", {}, { requireSession: true });
            const [overviewRes, sessionsRes] = await Promise.all([
                managementAction("session/list", {
                    archived: "exclude",
                    _meta: { plurnk: { workspaceId: ctx.workspaceId, limit: 1000 } },
                }, "", mutSignal, { workspaceId: ctx.workspaceId }),
                managementAction("workspace.sessions", {
                    workspaceId: ctx.workspaceId,
                    includeArchived: true,
                }, "", mutSignal, { workspaceId: ctx.workspaceId }),
            ]);
            /** @type {Map<number, { kind?: string, gates: number, title?: string, reply: { id: number } | null }>} */
            const overviewById = new Map();
            const rawOverview = isRecord(overviewRes) && Array.isArray(overviewRes.sessions) ? overviewRes.sessions : [];
            for (const item of rawOverview) {
                if (!isRecord(item)) continue;
                const meta = isRecord(item._meta) && isRecord(item._meta.plurnk) ? item._meta.plurnk : null;
                if (!meta || typeof meta.id !== "number") continue;
                const replyId = isRecord(meta.reply) && typeof meta.reply.id === "number" ? meta.reply.id : null;
                overviewById.set(meta.id, {
                    ...(typeof meta.kind === "string" ? { kind: meta.kind } : {}),
                    gates: typeof meta.gates === "number" ? meta.gates : 0,
                    ...(typeof meta.title === "string" ? { title: meta.title } : {}),
                    reply: replyId !== null ? { id: replyId } : null,
                });
            }
            const rawRows = isRecord(sessionsRes) && Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
            const unarchived = rawRows
                .filter((row) => isRecord(row)
                    && typeof row.id === "number"
                    && typeof row.name === "string"
                    && row.origin === "model"
                    && (row.archivedAt === null || row.archivedAt === undefined))
                .map((row) => {
                    const r = /** @type {Record<string, unknown>} */ (row);
                    const id = /** @type {number} */ (r.id);
                    const info = overviewById.get(id);
                    const parentSessionId = typeof r.parentSessionId === "number" ? r.parentSessionId : null;
                    return {
                        id,
                        name: /** @type {string} */ (r.name),
                        parentSessionId,
                        kind: info?.kind ?? (typeof r.kind === "string" ? r.kind : (parentSessionId === null ? "root" : "work")),
                        reply: info?.reply ?? null,
                    };
                })
                .toSorted((a, b) => orderByReply(a, b) || a.id - b.id);
            const topLevel = unarchived.filter((entry) => entry.parentSessionId === null || entry.kind === "fork");
            const remaining = topLevel.length > 0 ? topLevel : unarchived;
            if (remaining.length > 0) {
                const nextPath = directoryPath({ kind: "session", workspace: ctx.workspaceName, session: remaining[0].name });
                if (nextPath !== null) {
                    navigateTo(nextPath);
                    return "Session archived.";
                }
            }
            navigateTo(directoryPath({ kind: "workspace", workspace: ctx.workspaceName }) ?? "/");
            return "Session archived.";
        });
    });

    on(article, "submit", "form#session-unarchive", (event) => {
        event.preventDefault();
        void runMutation(async () => {
            const ctx = getContext();
            if (!ctx.sessionName) throw new Error("No active session selected.");
            await invoke("session/unarchive", {}, { requireSession: true });
            if (article.dataset.workspaceArchived === "true") {
                await invoke("workspace.archive", { workspaceId: ctx.workspaceId, archived: false });
            }
            navigateTo(directoryPath({ kind: "session", workspace: ctx.workspaceName, session: ctx.sessionName }) ?? "/search");
            return "Session unarchived.";
        });
    });

    on(article, "submit", "form[data-session-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "";
        if (operation !== "archive" && operation !== "unarchive") return;
        const targetSession = String(new FormData(form).get("session") ?? "").trim();
        if (!targetSession) return;
        void runMutation(async (mutSignal) => {
            const ctx = getContext();
            if (ctx.workspaceId <= 0) throw new Error("No workspace selected.");
            if (operation === "unarchive" && article.dataset.workspaceArchived === "true") {
                await managementAction("workspace.archive", { workspaceId: ctx.workspaceId, archived: false }, "", mutSignal, { workspaceId: ctx.workspaceId });
                delete article.dataset.workspaceArchived;
            }
            await managementAction(
                operation === "archive" ? "session/archive" : "session/unarchive",
                {},
                `${ctx.workspaceId}#${targetSession}`,
                mutSignal,
                { workspaceId: ctx.workspaceId },
            );
            await refreshWorkspacesSection();
            return `${targetSession}  ${operation === "archive" ? "archived" : "unarchived"}`;
        });
    });

    on(article, "submit", "form[data-session-mode-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const selectedMode = String(new FormData(form).get("mode") ?? "").trim();
        if (!selectedMode) return;
        void runMutation(async () => {
            const { currentValue } = await sessionConfigOption(
                (kind, params = {}) => invoke(kind, params, { requireSession: true }),
                "mode",
                selectedMode,
            );
            await refreshSessionsSection();
            return `Approval policy: ${currentValue || selectedMode}.`;
        });
    });

    on(article, "submit", "form[data-session-title-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const rawTitle = String(new FormData(form).get("title") ?? "").trim();
        void runMutation(async () => {
            await invoke("session/set_title", { title: rawTitle }, { requireSession: true });
            await refreshSessionsSection();
            return rawTitle ? `Title: ${rawTitle}.` : "Title cleared.";
        });
    });

    on(article, "click", "[data-session-fork]", () => {
        void runMutation(async () => {
            const forked = await invoke("session/fork", {}, { requireSession: true });
            const rawId = isRecord(forked) && typeof forked.sessionId === "string" ? forked.sessionId : "";
            const forkedName = rawId.includes("#") ? (rawId.split("#")[1] ?? "") : "";
            const ctx = getContext();
            if (forkedName) {
                const dest = directoryPath({ kind: "session", workspace: ctx.workspaceName, session: forkedName });
                if (dest !== null) {
                    navigateTo(dest);
                    return `Forked ${forkedName}.`;
                }
            }
            return "Session forked.";
        });
    });

    focusCreateInputIfRequested();

    return {
        loadServiceSection: workspacesController.loadServiceSection,
        loadWorkspaceSection,
        loadSessionSection,
        dispose() {
            workspacesController.dispose();
            sessCollectionBar?.dispose();
        },
    };
}
