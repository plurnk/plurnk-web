// {§web-workspace-settings} Workspace SCIM 2.0 Actors roster and admission policy controller for `/settings/actors`.

import { $, $$, on, the } from "on_the_money";
import {
    formatConfigOrigin,
    listConfigEntries,
    setWorkspaceConfig,
    unsetWorkspaceConfig,
} from "./config-actions.js";
import { daemonPolicy, hasGlobalAcp, resolveWorkspaceAcp } from "./endpoints.js";
import { isRecord } from "./session-translator.js";
import { collapseEnclosingDisclosure } from "./workspace-settings-families-policy.js";

/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */
/** @typedef {import("./workspace-records.js").WorkspaceSummary} WorkspaceSummary */

/**
 * Extract readable role names from a SCIM 2.0 `roles` array.
 * @param {unknown} rawRoles
 * @returns {string[]}
 */
function extractActorRoles(rawRoles) {
    if (!Array.isArray(rawRoles)) return [];
    return rawRoles
        .map((r) => (typeof r === "string" ? r.trim() : isRecord(r) && typeof r.value === "string" ? r.value.trim() : ""))
        .filter(Boolean);
}

/**
 * Extract the primary email address from a SCIM 2.0 `emails` array.
 * @param {unknown} rawEmails
 * @returns {string}
 */
function extractActorEmail(rawEmails) {
    if (!Array.isArray(rawEmails)) return "";
    const primary = rawEmails.find((e) => isRecord(e) && e.primary === true && typeof e.value === "string")
        ?? rawEmails.find((e) => isRecord(e) && typeof e.value === "string");
    return isRecord(primary) && typeof primary.value === "string" ? primary.value.trim() : "";
}

/**
 * Mount the Workspace `Actors` roster and `PLURNK_ACTORS_POLICY` controls inside `#workspace-settings`.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly getWorkspace: () => WorkspaceSummary | null,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly isBusy: () => boolean,
 * }} host
 */
export function mountActorsSection(article, {
    getContext,
    getWorkspace,
    invoke,
    runMutation,
    setFeedback,
    isBusy,
}) {
    /** @type {AbortController | null} */
    let activeLookup = null;
    /** @type {Map<string, Record<string, unknown>>} */
    const actorsById = new Map();
    /** @type {readonly Record<string, unknown>[]} */
    let loadedActors = [];
    let effectivePolicy = "open";
    /** @type {import("./config-actions.js").ConfigEntryView | null} */
    let policyConfigEntry = null;
    let hasConfigList = false;

    /** @returns {boolean} */
    function canManageActors() {
        const policy = daemonPolicy();
        const ws = getWorkspace();
        return ws ? resolveWorkspaceAcp(ws, policy) : hasGlobalAcp(policy);
    }

    function renderActorsView() {
        const panel = $(article, '[data-settings-panel="actors"]');
        if (!(panel instanceof HTMLElement)) return;
        const manageable = canManageActors();

        const policyForm = $(panel, "form[data-actors-policy-form]");
        const policySelect = policyForm ? $(policyForm, 'select[name="policy"]') : null;
        if (policyForm instanceof HTMLFormElement && policySelect instanceof HTMLSelectElement) {
            const policySupported = manageable && (!hasConfigList || policyConfigEntry !== null);
            policyForm.hidden = !policySupported;
            if (policySupported) {
                const configuredVal = policyConfigEntry && (policyConfigEntry.value === "open" || policyConfigEntry.value === "closed")
                    ? policyConfigEntry.value
                    : "";
                policySelect.value = configuredVal;
                const editable = policyConfigEntry ? policyConfigEntry.editable !== false : true;
                policySelect.disabled = !editable;
                const applyBtn = $(policyForm, "[data-actors-policy-apply]");
                if (applyBtn instanceof HTMLButtonElement) applyBtn.hidden = !editable;
                const resetBtn = $(policyForm, "[data-actors-policy-reset]");
                if (resetBtn instanceof HTMLButtonElement) {
                    resetBtn.hidden = !editable || policyConfigEntry?.origin !== "workspace";
                }
                the(policyForm, {
                    "origin-actors-policy": policyConfigEntry
                        ? formatConfigOrigin(policyConfigEntry, "workspace")
                        : `effective: ${effectivePolicy}`,
                });
            }
        }

        const disclosure = $(panel, 'details[data-family-disclosure="actors"]');
        if (disclosure instanceof HTMLDetailsElement) {
            disclosure.hidden = !manageable;
            if (!manageable) disclosure.open = false;
        }

        const inactiveToggleWrap = $(panel, "[data-actors-show-inactive-toggle]");
        if (inactiveToggleWrap instanceof HTMLElement) {
            inactiveToggleWrap.hidden = !manageable;
        }
        const inactiveCheckbox = $(panel, "input[data-actors-show-inactive]");
        const showInactive = manageable && (!(inactiveCheckbox instanceof HTMLInputElement) || inactiveCheckbox.checked);
        const filterInput = $(panel, "input[data-actors-filter]");
        const needle = filterInput instanceof HTMLInputElement ? filterInput.value.trim().toLowerCase() : "";

        const visibleActors = loadedActors.filter((actor) => {
            if (!showInactive && actor.active === false) return false;
            if (!needle) return true;
            const id = typeof actor.id === "string" ? actor.id : "";
            const handle = typeof actor.userName === "string" ? actor.userName : "";
            const name = typeof actor.displayName === "string" ? actor.displayName : "";
            const title = typeof actor.title === "string" ? actor.title : "";
            const tz = typeof actor.timezone === "string" ? actor.timezone : "";
            const email = extractActorEmail(actor.emails);
            const roles = extractActorRoles(actor.roles).join(" ");
            return [id, handle, name, title, tz, email, roles].some((part) => part.toLowerCase().includes(needle));
        });

        const list = $(panel, "ul[data-actors-rows]");
        if (list instanceof HTMLElement) {
            $.cloneEach(list, "#workspace-actor-row", visibleActors, (rowEl, actor) => {
                const id = typeof actor.id === "string" ? actor.id : "";
                const handle = typeof actor.userName === "string" && actor.userName.trim() ? actor.userName.trim() : id;
                const displayName = typeof actor.displayName === "string" && actor.displayName.trim() ? actor.displayName.trim() : "";
                const primaryLabel = displayName || id;
                const handleLabel = handle ? `@${handle}` : id;
                const isActive = actor.active !== false;
                const title = typeof actor.title === "string" && actor.title.trim() ? actor.title.trim() : "";
                const roles = extractActorRoles(actor.roles);
                const email = extractActorEmail(actor.emails);
                const tz = typeof actor.timezone === "string" && actor.timezone.trim() ? actor.timezone.trim() : "";
                const detailParts = [
                    ...(displayName && id !== handle ? [`id: ${id}`] : []),
                    ...(title ? [title] : []),
                    ...(roles.length > 0 ? [`roles: ${roles.join(", ")}`] : []),
                    ...(email ? [email] : []),
                    ...(tz ? [tz] : []),
                ];
                the(rowEl, {
                    "actor-id": id,
                    "actor-primary": primaryLabel,
                    "actor-handle": handleLabel,
                    "actor-details": detailParts.join(" · ") || `id: ${id}`,
                    "actor-badge": isActive ? "ok" : "muted",
                    "actor-status": isActive ? "active" : "inactive",
                    "actor-active": isActive,
                    "actor-manageable": manageable,
                });
            });
            if (isBusy()) the(list, "ws-settings-busy", true);
        }

        const filtered = needle.length > 0 || (manageable && !showInactive && loadedActors.length > 0);
        const emptyCopy = filtered ? "No matching workspace actors." : "No workspace actors registered.";
        panel.dataset.actorsCount = String(visibleActors.length);
        the(panel, {
            "actors-policy-badge": effectivePolicy === "closed" ? "warn" : "ok",
            "actors-policy-pill": `policy: ${effectivePolicy}`,
            "actors-empty": visibleActors.length === 0,
            "actors-empty-message": emptyCopy,
        });
    }

    async function loadActorsSection() {
        const ctx = getContext();
        activeLookup?.abort();
        const req = new AbortController();
        activeLookup = req;
        const manageable = canManageActors();
        try {
            const [res, configEntries] = await Promise.all([
                invoke("workspace.actors.list", manageable ? { includeInactive: true } : {}, { signal: req.signal }),
                manageable
                    ? listConfigEntries(
                        (kind, p = {}) => invoke(kind, p, { signal: req.signal }),
                        "workspace",
                        req.signal,
                    ).catch(() => null)
                    : Promise.resolve(null),
            ]);
            if (req.signal.aborted || ctx.signal.aborted) return;
            effectivePolicy = isRecord(res) && res.policy === "closed" ? "closed" : "open";
            const rawActors = isRecord(res) && Array.isArray(res.actors) ? res.actors.filter(isRecord) : [];
            loadedActors = rawActors;
            actorsById.clear();
            for (const actor of rawActors) {
                if (typeof actor.id === "string" && actor.id) {
                    actorsById.set(actor.id, actor);
                }
            }
            hasConfigList = configEntries !== null;
            policyConfigEntry = configEntries?.get("PLURNK_ACTORS_POLICY") ?? null;
            renderActorsView();
        } catch (error) {
            if (req.signal.aborted && !ctx.signal.aborted) return;
            throw error;
        }
    }

    /** @param {string} id */
    function openActorEditForm(id) {
        const actor = actorsById.get(id);
        if (!actor || !canManageActors()) return;
        const disclosure = $(article, 'details[data-family-disclosure="actors"]');
        const form = $(article, "form[data-actors-save-form]");
        if (!(form instanceof HTMLFormElement)) return;
        if (disclosure instanceof HTMLDetailsElement) {
            disclosure.hidden = false;
            disclosure.open = true;
        }
        form.dataset.editingActorId = id;
        const setField = (/** @type {string} */ selector, /** @type {string} */ val) => {
            const el = $(form, selector);
            if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) el.value = val;
        };
        setField('input[name="id"]', id);
        setField('input[name="userName"]', typeof actor.userName === "string" ? actor.userName : "");
        setField('input[name="displayName"]', typeof actor.displayName === "string" ? actor.displayName : "");
        setField('input[name="email"]', extractActorEmail(actor.emails));
        setField('input[name="roles"]', extractActorRoles(actor.roles).join(", "));
        setField('input[name="timezone"]', typeof actor.timezone === "string" ? actor.timezone : "");
        setField('input[name="title"]', typeof actor.title === "string" ? actor.title : "");
        setField('select[name="active"]', actor.active === false ? "false" : "true");
        form.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
        const focusEl = $(form, 'input[name="displayName"]') ?? $(form, 'input[name="id"]');
        if (focusEl instanceof HTMLElement) focusEl.focus();
    }

    /** @param {HTMLFormElement} form */
    function clearActorForm(form) {
        delete form.dataset.editingActorId;
        for (const input of $$(form, "input")) {
            if (input instanceof HTMLInputElement) input.value = "";
        }
        const activeSelect = $(form, 'select[name="active"]');
        if (activeSelect instanceof HTMLSelectElement) activeSelect.value = "true";
    }

    const offFilter = on(article, "input", "input[data-actors-filter]", () => {
        renderActorsView();
    });

    const offInactive = on(article, "change", "input[data-actors-show-inactive]", () => {
        renderActorsView();
    });

    const offReset = on(article, "reset", "form[data-actors-save-form]", (_event, form) => {
        if (form instanceof HTMLFormElement) delete form.dataset.editingActorId;
    });

    const offPolicySubmit = on(article, "submit", "form[data-actors-policy-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement) || isBusy() || !canManageActors()) return;
        const selected = String(new FormData(form).get("policy") ?? "").trim().toLowerCase();
        if (selected !== "" && selected !== "open" && selected !== "closed") {
            setFeedback(false, "Actor admission policy must be 'open', 'closed', or default.", "", "error");
            return;
        }
        void runMutation(async () => {
            const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            if (selected === "") {
                await unsetWorkspaceConfig(callTarget, "PLURNK_ACTORS_POLICY");
            } else {
                await setWorkspaceConfig(callTarget, "PLURNK_ACTORS_POLICY", selected);
            }
            await loadActorsSection();
            return selected ? `Actor admission policy: ${selected}.` : "Actor admission policy reset to default.";
        });
    });

    const offPolicyReset = on(article, "click", "[data-actors-policy-reset]", () => {
        if (isBusy() || !canManageActors() || policyConfigEntry?.origin !== "workspace") return;
        void runMutation(async () => {
            const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            await unsetWorkspaceConfig(callTarget, "PLURNK_ACTORS_POLICY");
            await loadActorsSection();
            return "Actor admission policy override reset.";
        });
    });

    const offSaveSubmit = on(article, "submit", "form[data-actors-save-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement) || isBusy() || !canManageActors()) return;
        const data = new FormData(form);
        const id = String(data.get("id") ?? "").trim();
        if (!id) {
            setFeedback(false, "Enter an actor ID.", "", "error");
            return;
        }
        const userName = String(data.get("userName") ?? "").trim();
        const displayName = String(data.get("displayName") ?? "").trim();
        const email = String(data.get("email") ?? "").trim();
        const rawRoles = String(data.get("roles") ?? "").trim();
        const roles = rawRoles
            ? rawRoles.split(",").map((s) => s.trim()).filter(Boolean).map((value) => ({ value }))
            : [];
        const timezone = String(data.get("timezone") ?? "").trim();
        const title = String(data.get("title") ?? "").trim();
        const active = String(data.get("active") ?? "true") !== "false";
        const existing = actorsById.get(id);

        /** @type {Record<string, unknown>} */
        const actor = {
            id,
            active,
            ...(userName ? { userName } : {}),
            ...(displayName ? { displayName } : {}),
            ...(email
                ? { emails: [{ value: email, primary: true }] }
                : (existing && extractActorEmail(existing.emails) ? { emails: [] } : {})),
            ...(roles.length > 0
                ? { roles }
                : (existing && extractActorRoles(existing.roles).length > 0 ? { roles: [] } : {})),
            ...(timezone ? { timezone } : {}),
            ...(title ? { title } : {}),
        };

        void runMutation(async () => {
            await invoke("workspace.actors.set", { actor, merge: true });
            clearActorForm(form);
            collapseEnclosingDisclosure(form);
            await loadActorsSection();
            return `${id}  saved`;
        });
    });

    const offRowSubmit = on(article, "submit", "form[data-actor-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement) || isBusy() || !canManageActors()) return;
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "";
        const id = String(new FormData(form).get("id") ?? "").trim();
        if (!id || !["edit", "activate", "deactivate", "remove"].includes(operation)) return;
        if (operation === "edit") {
            openActorEditForm(id);
            return;
        }
        void runMutation(async () => {
            if (operation === "remove") {
                await invoke("workspace.actors.remove", { id });
                await loadActorsSection();
                return `${id}  removed`;
            }
            const nextActive = operation === "activate";
            await invoke("workspace.actors.set", {
                actor: { id, active: nextActive },
                merge: true,
            });
            await loadActorsSection();
            return `${id}  ${nextActive ? "active" : "inactive"}`;
        });
    });

    return {
        loadActorsSection,
        syncPolicy() {
            renderActorsView();
        },
        dispose() {
            activeLookup?.abort();
            offFilter();
            offInactive();
            offReset();
            offPolicySubmit();
            offPolicyReset();
            offSaveSubmit();
            offRowSubmit();
        },
    };
}
