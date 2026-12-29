import { $, on, the } from "on_the_money";
import { EFFORTS } from "@plurnk/plurnk-contracts";
import { resolveSettingsScope } from "../src/directory-addresses.js";
import { attachModelCombobox } from "./combobox.js";
import {
    formatConfigOrigin,
    listConfigEntries,
    setServiceConfig,
    setWorkspaceConfig,
    unsetServiceConfig,
    unsetWorkspaceConfig,
} from "./config-actions.js";
import { createModelEffortSync } from "./effort-select.js";
import { canAccessServiceSettings, daemonPolicy } from "./endpoints.js";
import { mountEnvSectionController } from "./env-panel.js";
import { formatProblemRecord } from "./failure.js";
import {
    createModelSearchCache,
    readSessionConfigOptions,
    sessionConfigOption,
} from "./session-models.js";
import { isRecord } from "./session-translator.js";
import {
    MCP_ENV_REF_RE,
    mountMcpSettingsController,
    populateMcpHeaderRows,
    resetMcpSaveFormState,
} from "./settings-mcp.js";
import {
    mountCandidatePager,
    mountCollectionBar,
    mountMembersLivePreview,
} from "./workspace-collection.js";
import {
    COLLECTION_LABELS,
    DEFAULT_FAMILY_SCOPES,
    DISCOVERABLE_FAMILIES,
    FAMILIES,
    FAMILY_SAVE_SPECS,
    applyFamilyDaemonPolicy,
    collapseEnclosingDisclosure,
    extractFamilyBody,
    extractFamilyMetadata,
    extractFamilyOutputSchema,
    formatFamilyDetails,
    formatFamilyDetailsFull,
    isDiscoverableFamily,
    isWorkspaceFamily,
} from "./workspace-settings-families-policy.js";

/** @typedef {import("./workspace-settings-families-policy.js").WorkspaceFamily} WorkspaceFamily */
/** @typedef {import("./workspace-settings-families-policy.js").BrowsableFamily} BrowsableFamily */
/** @typedef {import("./workspace-settings-families-policy.js").DiscoverableFamily} DiscoverableFamily */
/** @typedef {import("./workspace-settings-families-policy.js").FamilyScope} FamilyScope */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */

/** @type {Readonly<Record<WorkspaceFamily, readonly { readonly value: string, readonly label: string }[]>>} */
const FAMILY_STATE_OPTIONS = Object.freeze({
    mcp: Object.freeze([
        { value: "", label: "All states" },
        { value: "active", label: "Active" },
        { value: "disabled", label: "Disabled" },
        { value: "unavailable", label: "Unavailable" },
        { value: "authorization-required", label: "Authorization required" },
    ]),
    skills: Object.freeze([
        { value: "", label: "All states" },
        { value: "active", label: "Active" },
        { value: "disabled", label: "Disabled" },
        { value: "unavailable", label: "Unavailable" },
    ]),
    personas: Object.freeze([
        { value: "", label: "All states" },
        { value: "active", label: "Active" },
        { value: "disabled", label: "Disabled" },
        { value: "unavailable", label: "Unavailable" },
    ]),
    members: Object.freeze([
        { value: "", label: "All states" },
        { value: "active", label: "Active" },
        { value: "disabled", label: "Disabled" },
        { value: "unavailable", label: "Unavailable" },
    ]),
    schedule: Object.freeze([
        { value: "", label: "All states" },
        { value: "active", label: "Active" },
        { value: "disabled", label: "Disabled" },
        { value: "unavailable", label: "Unavailable" },
    ]),
});

/** @type {Readonly<Record<WorkspaceFamily, { readonly empty: string, readonly filtered: string }>>} */
const FAMILY_EMPTY_LABELS = Object.freeze({
    mcp: { empty: "No MCP servers configured.", filtered: "No matching MCP servers." },
    skills: { empty: "No skills configured.", filtered: "No matching skills." },
    personas: { empty: "No personas configured.", filtered: "No matching personas." },
    members: { empty: "No custom file member rules configured.", filtered: "No matching file member rules." },
    schedule: { empty: "No schedules or macros configured.", filtered: "No matching schedules or macros." },
});

/**
 * {§web-workspace-settings} Mount table-driven `#mcp`, `#skills`, `#personas`, `#members`, and `#env` panels.
 * @param {HTMLElement} article
 * @param {{
 *   readonly getContext: () => WorkspaceSettingsContext,
 *   readonly invoke: (kind: string, params?: Record<string, unknown>, opts?: { requireSession?: boolean, signal?: AbortSignal }) => Promise<unknown>,
 *   readonly runMutation: (work: (signal: AbortSignal) => Promise<string>) => Promise<void>,
 *   readonly setFeedback: (busy: boolean, message?: string, recovery?: string, level?: "idle" | "info" | "success" | "warning" | "error") => void,
 *   readonly isBusy: () => boolean,
 *   readonly invokeModelSearch: (kind: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
 *   readonly envPanel: Element | null,
 *   readonly activeFamily?: string,
 *   readonly onRenderScheduleList: (res: unknown) => void,
 *   readonly onRefreshSection: (section: BrowsableFamily) => Promise<void>,
 *   readonly onSectionRefreshStart?: (family: WorkspaceFamily) => void,
 * }} host
 */
export function mountFamilyAndEnvSections(article, {
    getContext,
    invoke,
    runMutation,
    setFeedback,
    isBusy,
    invokeModelSearch,
    envPanel,
    activeFamily,
    onRenderScheduleList,
    onRefreshSection,
    onSectionRefreshStart,
}) {
    const modelSearchCache = createModelSearchCache(invokeModelSearch, {
        getWorkspaceId: () => getContext().workspaceId,
    });
    /** @type {BrowsableFamily} */
    const boundFamily = activeFamily === "env" || isWorkspaceFamily(activeFamily) ? activeFamily : "env";
    /** @type {WeakMap<Element, { family: DiscoverableFamily, alias: string, definition: Record<string, unknown> }>} */
    const candidateData = new WeakMap();
    /** @type {Map<WorkspaceFamily, AbortController>} */
    const listLookups = new Map();
    /** @type {Map<WorkspaceFamily, ReturnType<typeof mountCollectionBar>>} */
    const collectionBars = new Map();
    /** @type {Map<DiscoverableFamily, ReturnType<typeof mountCandidatePager>>} */
    const candidatePagers = new Map();
    /** @type {Map<string, Record<string, unknown>>} */
    const rowItems = new Map();
    let currentSessionPersona = "none";
    let currentDefaultPersona = "";
    /** @type {import("./config-actions.js").ConfigEntryView | null} */
    let currentDefaultPersonaEntry = null;

    /** @param {BrowsableFamily} family @returns {readonly FamilyScope[]} */
    function availableScopesFor(family) {
        const ctx = getContext();
        const policyScopes = daemonPolicy()?.familyScopes?.[family];
        const declared = family === "personas" && Array.isArray(policyScopes) && !policyScopes.includes("session")
            ? /** @type {readonly FamilyScope[]} */ ([...policyScopes, "session"])
            : (policyScopes ?? DEFAULT_FAMILY_SCOPES[family]);
        return declared.filter((scope) => {
            if (scope === "session") return ctx.sessionName !== null && ctx.workspaceId > 0;
            if (scope === "workspace") return ctx.workspaceId > 0 || !declared.includes("service");
            return true;
        });
    }

    /** @param {BrowsableFamily} family @returns {FamilyScope} */
    function resolvedScopeFor(family) {
        const ctx = getContext();
        const depthScope = resolveSettingsScope(family, {
            workspace: ctx.workspaceName || null,
            session: ctx.sessionName,
        }) ?? "workspace";
        const allowed = availableScopesFor(family);
        if (allowed.includes(depthScope)) return depthScope;
        if (allowed.includes("workspace")) return "workspace";
        return allowed[0] ?? "workspace";
    }

    const mcpController = mountMcpSettingsController(article, {
        getMcpScope: () => (resolvedScopeFor("mcp") === "service" ? "service" : "workspace"),
        invoke,
        runMutation,
        setFeedback,
        isBusy,
        reloadMcpSection: () => loadFamilySection("mcp"),
    });

    const envController = mountEnvSectionController(article, {
        envPanel,
        getContext,
        getScope: () => resolvedScopeFor("env"),
        invoke,
        runMutation,
        isBusy,
        onRefreshEnv: () => onRefreshSection("env"),
    });

    /** @type {ReturnType<typeof attachModelCombobox> | null} */
    let personaModelCombobox = null;

    const personaEffortSync = createModelEffortSync({
        getSelect: () => {
            const el = $(article, '[data-personas-save-form] select[name="effort"]');
            return el instanceof HTMLSelectElement ? el : null;
        },
        getCache: () => modelSearchCache,
        getSelectedModel: () => personaModelCombobox?.getValue() ?? "",
        getSignal: () => getContext().signal,
        optionalLabel: "Default effort (optional)",
        fallbackEfforts: EFFORTS,
    });

    const personaModelBox = $(article, '[data-personas-save-form] [data-model-combobox="personaModel"]');
    personaModelCombobox = personaModelBox instanceof HTMLElement
        ? attachModelCombobox(personaModelBox, {
            getCache: () => modelSearchCache,
            signal: getContext().signal,
            onSelect: (selector, choice) => {
                const effortField = $(article, '[data-personas-save-form] select[name="effort"]');
                if (effortField instanceof HTMLSelectElement) {
                    personaEffortSync.sync(selector, effortField.value, choice?.efforts, choice?.defaultEffort);
                }
            },
        })
        : null;
    personaEffortSync.sync("", "");

    const membersSaveForm = $(article, "form[data-members-save-form]");
    const membersPreview = membersSaveForm instanceof HTMLFormElement
        ? mountMembersLivePreview(membersSaveForm, {
            invokeWithSignal: (kind, params, signal) => invoke(kind, params, { signal }),
            signal: getContext().signal,
        })
        : null;

    for (const family of FAMILIES) {
        const panel = $(article, `[data-settings-panel="${family}"]`);
        if (panel instanceof HTMLElement) {
            collectionBars.set(family, mountCollectionBar(panel, {
                label: COLLECTION_LABELS[family],
                stateOptions: FAMILY_STATE_OPTIONS[family],
                onChange: () => {
                    void onRefreshSection(family);
                },
                signal: getContext().signal,
            }));
        }
    }

    /**
     * @param {DiscoverableFamily} family
     * @param {Record<string, unknown>} params
     */
    async function runDiscovery(family, params) {
        const scope = resolvedScopeFor(family);
        const action = `${scope}.${family}.discover`;
        const res = await invoke(action, params, {
            requireSession: scope === "session",
        });
        renderCandidates(family, res);
        candidatePagers.get(family)?.applyResult(res);
        const count = isRecord(res) && Array.isArray(res.candidates) ? res.candidates.length : 0;
        return count === 0 ? `${family} discover: none` : `Found ${count} ${count === 1 ? "result" : "results"}.`;
    }

    for (const family of DISCOVERABLE_FAMILIES) {
        const panel = $(article, `[data-settings-panel="${family}"]`);
        if (panel instanceof HTMLElement) {
            candidatePagers.set(family, mountCandidatePager(panel, {
                onPageChange: (params) => {
                    void runMutation(() => runDiscovery(family, params));
                },
            }));
        }
    }

    /**
     * Check whether an inherited row (`origin !== "workspace"`) can be overridden at `workspace` scope under daemon policy.
     * @param {WorkspaceFamily} family
     * @param {Record<string, unknown>} item
     * @returns {boolean}
     */
    function canOverrideInheritedAtWorkspace(family, item) {
        if (item.alias === "plurnk") return false;
        const policy = daemonPolicy();
        if (family === "mcp") {
            const def = isRecord(item.definition) ? item.definition : null;
            const transport = def?.type === "streamable-http" ? "streamable-http" : "stdio";
            const allowedTransports = policy?.mcp ? policy.mcp.workspaceTransports : ["stdio", "streamable-http"];
            return /** @type {readonly string[]} */ (allowedTransports).includes(transport);
        }
        if (family === "skills") {
            const def = isRecord(item.definition) ? item.definition : null;
            if (typeof def?.source !== "string" || def.source.trim() === "") return false;
            const projectRootMode = policy?.projectRoot ?? "unrestricted";
            const localUsable = projectRootMode !== "none" && !(projectRootMode === "confined" && getContext().hasProjectRoot === false);
            const admitted = policy?.skills ? policy.skills.workspaceSources : ["mcp", "git", "local"];
            return admitted.some((kind) => kind !== "local" || localUsable);
        }
        return family === "personas";
    }

    /**
     * @param {WorkspaceFamily} family
     * @param {unknown} res
     */
    function renderFamilyList(family, res) {
        if (family === "schedule") {
            onRenderScheduleList(res);
            return;
        }
        const panel = $(article, `[data-settings-panel="${family}"]`);
        const list = panel ? $(panel, "[data-family-rows]") : null;
        if (!panel || !list) return;
        const scope = resolvedScopeFor(family);
        const hasSession = getContext().sessionName !== null;
        const rawItems = isRecord(res) && Array.isArray(res.definitions) ? res.definitions : [];
        const items = rawItems.filter(isRecord);
        for (const key of [...rowItems.keys()]) {
            if (key.startsWith(`${family}:`)) rowItems.delete(key);
        }
        for (const item of items) {
            const alias = typeof item.alias === "string" ? item.alias : "";
            if (alias) rowItems.set(`${family}:${alias}`, item);
        }
        const openAliases = new Set(
            Array.from(list.querySelectorAll("li[data-family-alias]"))
                .filter((el) => el.querySelector("details[data-entity-disclosure]")?.hasAttribute("open"))
                .map((el) => el.getAttribute("data-family-alias") ?? "")
                .filter(Boolean),
        );
        $.cloneEach(list, "#workspace-family-row", items, (rowEl, item) => {
            const alias = typeof item.alias === "string" ? item.alias : "";
            const origin = typeof item.origin === "string" ? item.origin : scope;
            const state = typeof item.state === "string" ? item.state : "active";
            const posture = typeof item.posture === "string" ? item.posture : "";
            const disabledBy = state === "disabled" && typeof item.disabledBy === "string" ? item.disabledBy : "";
            const isOptIn = state === "disabled" && posture === "opt-in" && !disabledBy;
            const formattedProblem = state === "unavailable" && isRecord(item.problem)
                ? formatProblemRecord(item.problem)
                : null;
            const problemDetail = formattedProblem
                ? [formattedProblem.message, formattedProblem.recovery].filter(Boolean).join(" ")
                : "";
            const isSelectedSessionPersona = family === "personas" && scope === "session" && alias === currentSessionPersona;
            const isDefaultPersona = family === "personas"
                && scope !== "session"
                && currentDefaultPersona.length > 0
                && alias === currentDefaultPersona
                && (state !== "disabled" || isOptIn)
                && state !== "unavailable";
            const statusText = family === "personas"
                ? (isSelectedSessionPersona
                    ? "selected"
                    : isDefaultPersona
                        ? "default"
                        : isOptIn
                            ? "opt-in"
                            : state === "disabled" || state === "unavailable"
                                ? state
                                : "available")
                : (isOptIn ? "opt-in" : state);
            const badgeTone = isSelectedSessionPersona || isDefaultPersona
                ? "accent"
                : isOptIn
                    ? "muted"
                    : family === "personas"
                        ? (state === "unavailable" ? "danger" : "muted")
                        : state === "active"
                            ? "ok"
                            : state === "authorization-required"
                                ? "warn"
                                : state === "unavailable"
                                    ? "danger"
                                    : "muted";
            const def = isRecord(item.definition) ? item.definition : null;
            const supportsOAuth = family === "mcp" && (
                state === "authorization-required"
                || (def?.type === "streamable-http" && isRecord(def.authorization) && def.authorization.type === "oauth")
            );
            const rowState = state === "disabled" ? "disabled"
                : (state === "unavailable" || state === "authorization-required") ? "retryable"
                : "active";
            const lockedByOuter = disabledBy === "host" || disabledBy === "service" || disabledBy === "workspace";
            const supportsOptIn = (family === "personas" || family === "mcp" || family === "skills")
                && (scope === "service" || scope === "workspace");
            const sessionUsable = family === "personas"
                && scope === "session"
                && hasSession
                && (state !== "disabled" || isOptIn)
                && !isSelectedSessionPersona;
            const editableRow = !lockedByOuter && scope !== "session" && origin === scope && (family === "personas" || family === "mcp" || family === "skills");
            const overridableRow = !lockedByOuter
                && scope === "workspace"
                && origin !== "workspace"
                && (family === "personas" || family === "mcp" || family === "skills")
                && canOverrideInheritedAtWorkspace(family, item);
            const manageInService = scope === "workspace"
                && origin === "service"
                && (family === "personas" || family === "mcp" || family === "skills")
                && canAccessServiceSettings();
            const detailsSummary = formatFamilyDetails(family, item);
            const detailsFull = formatFamilyDetailsFull(family, item);
            const bodyFull = extractFamilyBody(family, item);
            const schemaFull = extractFamilyOutputSchema(family, item);
            const metadataFull = extractFamilyMetadata(family, item);
            const canToggleState = !(family === "personas" && scope === "session");
            const hasDisabledProvenance = Boolean(disabledBy) && (lockedByOuter || disabledBy === "persona");
            const visibleStatus = hasDisabledProvenance ? `${statusText} (${disabledBy})` : statusText;
            const statusTitle = hasDisabledProvenance
                ? visibleStatus
                : problemDetail
                    ? `${statusText}: ${problemDetail}`
                    : statusText;
            the(rowEl, {
                "family-alias": alias,
                "family-origin": origin,
                "family-origin-detail": origin,
                "family-summary": detailsSummary,
                "family-details-full": detailsFull || "—",
                "family-has-body": Boolean(bodyFull),
                "family-body-full": bodyFull,
                "family-has-schema": Boolean(schemaFull),
                "family-schema-full": schemaFull,
                "family-has-metadata": Boolean(metadataFull),
                "family-metadata-full": metadataFull,
                "family-has-problem": Boolean(problemDetail),
                "family-problem-detail": problemDetail,
                "family-status": visibleStatus,
                "family-status-title": statusTitle,
                "family-badge": badgeTone,
                "family-editable": editableRow,
                "family-overridable": overridableRow,
                "family-manage-service": manageInService,
                "family-manage-service-href": `/settings/${family}`,
                "family-removable": !lockedByOuter && scope !== "session" && origin === scope,
                "family-resettable": !lockedByOuter && scope === "session" && (family === "skills" || family === "mcp") && origin === "session",
                "family-state": rowState,
                "family-can-enable": !lockedByOuter && canToggleState && rowState === "disabled",
                "family-can-opt-in": !lockedByOuter && supportsOptIn && !isOptIn,
                "family-can-retry": canToggleState && rowState === "retryable",
                "family-can-disable": !lockedByOuter && canToggleState && (rowState !== "disabled" || (supportsOptIn && isOptIn)),
                "family-auth": !lockedByOuter && scope !== "session" && supportsOAuth,
                "family-session-usable": sessionUsable,
            });
            if (family === "mcp") {
                if (scope === "session" || lockedByOuter) {
                    const secretsBox = $(rowEl, "[data-mcp-inline-secrets]");
                    if (secretsBox instanceof HTMLElement) secretsBox.hidden = true;
                } else {
                    mcpController.populateInlineSecretsRow(rowEl, alias, scope);
                }
            }
            const detailsEl = $(rowEl, "details[data-entity-disclosure]");
            if (detailsEl instanceof HTMLDetailsElement && openAliases.has(alias)) {
                detailsEl.open = true;
            }
        });
        panel.setAttribute("data-panel-scope", scope);
        const filtered = collectionBars.get(family)?.isFiltered() === true;
        const emptyCopy = filtered ? FAMILY_EMPTY_LABELS[family].filtered : FAMILY_EMPTY_LABELS[family].empty;
        the(panel, {
            "family-count": items.length,
            "family-empty": items.length === 0,
            "family-empty-message": emptyCopy,
            "family-is-session": scope === "session",
        });
        if (isBusy()) the(list, "ws-settings-busy", true);
    }

    /**
     * @param {DiscoverableFamily} family
     * @param {unknown} res
     */
    function renderCandidates(family, res) {
        const panel = $(article, `[data-settings-panel="${family}"]`);
        const list = panel ? $(panel, "ul[data-candidate-rows]") : null;
        if (!panel || !list) return;
        const rawCandidates = isRecord(res) && Array.isArray(res.candidates) ? res.candidates : [];
        const candidates = rawCandidates.filter(isRecord);
        $.cloneEach(list, "#workspace-candidate-row", candidates, (li, item) => {
            const alias = typeof item.alias === "string" ? item.alias : "";
            const summary = typeof item.summary === "string" ? item.summary : "";
            const def = isRecord(item.definition) ? item.definition : null;
            const addable = alias.length > 0 && def !== null;
            the(li, {
                "candidate-alias": alias || family,
                "candidate-summary": summary,
                "candidate-addable": addable,
            });
            const form = $(li, "form[data-candidate-add-form]");
            if (addable && form && def) {
                candidateData.set(form, {
                    family,
                    alias,
                    definition: def,
                });
            }
        });
        the(panel, {
            "candidate-count": candidates.length,
            "candidates-empty": candidates.length === 0,
        });
    }

    /**
     * {§web-workspace-settings} Render Service/Workspace default persona (`PLURNK_PERSONA`) selector.
     * @param {FamilyScope} scope
     * @param {unknown} personasListRes
     * @param {import("./config-actions.js").ConfigEntryMap | null} configEntries
     */
    function renderDefaultPersonaForm(scope, personasListRes, configEntries) {
        const form = $(article, "form[data-default-persona-form]");
        const select = form ? $(form, 'select[name="persona"]') : null;
        if (!(form instanceof HTMLFormElement) || !(select instanceof HTMLSelectElement)) return;
        const entry = configEntries?.get("PLURNK_PERSONA") ?? null;
        currentDefaultPersonaEntry = entry;
        currentDefaultPersona = entry && typeof entry.value === "string" && entry.value !== "none"
            ? entry.value.trim()
            : "";
        if (scope === "session" || configEntries === null) {
            form.hidden = true;
            return;
        }
        const rawItems = isRecord(personasListRes) && Array.isArray(personasListRes.definitions)
            ? personasListRes.definitions.filter(isRecord)
            : [];
        const choices = [
            { value: "", label: "None (no default persona)" },
            ...rawItems
                .filter((item) => {
                    if (typeof item.alias !== "string" || !item.alias || item.state === "unavailable") return false;
                    if (item.state !== "disabled") return true;
                    return item.posture === "opt-in" && typeof item.disabledBy !== "string";
                })
                .map((item) => {
                    const alias = String(item.alias);
                    const def = isRecord(item.definition) ? item.definition : null;
                    const detail = isRecord(item.detail) ? item.detail : null;
                    const title = typeof def?.title === "string" && def.title
                        ? def.title
                        : typeof detail?.title === "string" && detail.title
                            ? detail.title
                            : "";
                    const desc = typeof def?.description === "string" && def.description
                        ? def.description
                        : typeof detail?.description === "string" && detail.description
                            ? detail.description
                            : "";
                    const head = title ? `${alias} (${title})` : alias;
                    return { value: alias, label: desc ? `${head} — ${desc}` : head };
                }),
        ];
        if (currentDefaultPersona && !choices.some((c) => c.value === currentDefaultPersona)) {
            choices.push({ value: currentDefaultPersona, label: `${currentDefaultPersona} (not active here)` });
        }
        $.cloneEach(select, "#setting-option", choices, (optEl, choice) => {
            the(optEl, { "option-value": choice.value, "option-label": choice.label, "option-disabled": null });
        });
        select.value = currentDefaultPersona;
        const editable = entry?.editable !== false;
        select.disabled = !editable;
        const applyBtn = $(form, "[data-personas-apply]");
        if (applyBtn instanceof HTMLButtonElement) applyBtn.hidden = !editable;
        const resetBtn = $(form, "[data-personas-default-reset]");
        if (resetBtn instanceof HTMLButtonElement) {
            resetBtn.hidden = !editable || entry?.origin !== scope;
        }
        the(form, {
            "origin-default-persona": entry ? formatConfigOrigin(entry, scope) : "",
        });
        form.hidden = false;
    }

    /**
     * Pre-populate a family's save form from an existing row for one-click editing or workspace override.
     * @param {"personas" | "mcp" | "skills"} family
     * @param {string} alias
     * @param {FamilyScope} scope
     * @param {{ readonly allowInheritedOverride?: boolean }} [options]
     */
    function openFamilyEditForm(family, alias, scope, { allowInheritedOverride = false } = {}) {
        const item = rowItems.get(`${family}:${alias}`);
        if (!item) return;
        const def = isRecord(item.definition) ? item.definition : {};
        const detail = isRecord(item.detail) ? item.detail : {};
        const origin = typeof item.origin === "string" ? item.origin : scope;
        if (origin !== scope && !(allowInheritedOverride && scope === "workspace")) return;
        const disclosure = $(article, `details[data-family-disclosure="${family}"]`);
        if (disclosure instanceof HTMLDetailsElement) {
            disclosure.hidden = false;
            disclosure.open = true;
        }
        const itemPosture = item.posture === "opt-in" ? "opt-in" : "active";
        if (family === "personas") {
            const form = $(article, "form[data-personas-save-form]");
            if (!(form instanceof HTMLFormElement)) return;
            form.dataset.editingAlias = alias;
            const postureSelect = $(form, 'select[name="posture"]');
            if (postureSelect instanceof HTMLSelectElement) postureSelect.value = itemPosture;
            const aliasInput = $(form, 'input[name="alias"]');
            const titleInput = $(form, 'input[name="title"]');
            const modeSelect = $(form, 'select[name="personaMode"]');
            const descInput = $(form, 'input[name="description"]');
            const bodyInput = $(form, 'textarea[name="body"]');
            const sourceInput = $(form, 'input[name="source"]');
            const modelInput = $(form, 'input[name="model"]');
            const effortSelect = $(form, 'select[name="effort"]');
            const isLocalOwnedSource = typeof def.source === "string" && origin === scope
                && !(modeSelect instanceof HTMLSelectElement && modeSelect.querySelector('option[value="source"]')?.hasAttribute("disabled"));
            const mode = isLocalOwnedSource ? "source" : "inline";
            form.dataset.personaMode = mode;
            if (modeSelect instanceof HTMLSelectElement) modeSelect.value = mode;
            if (aliasInput instanceof HTMLInputElement) aliasInput.value = alias;
            const title = typeof def.title === "string" ? def.title
                : typeof detail.title === "string" ? detail.title : "";
            if (titleInput instanceof HTMLInputElement) titleInput.value = title;
            if (mode === "source") {
                if (sourceInput instanceof HTMLInputElement) sourceInput.value = String(def.source ?? "");
            } else {
                const desc = typeof def.description === "string" ? def.description
                    : typeof detail.description === "string" ? detail.description : "";
                const body = extractFamilyBody("personas", item);
                if (descInput instanceof HTMLInputElement) descInput.value = desc;
                if (bodyInput instanceof HTMLTextAreaElement) bodyInput.value = body;
            }
            const model = typeof def.model === "string" ? def.model
                : typeof detail.model === "string" ? detail.model : "";
            const effort = typeof def.effort === "string" ? def.effort
                : typeof detail.effort === "string" ? detail.effort : "";
            if (modelInput instanceof HTMLInputElement) modelInput.value = model;
            personaEffortSync.sync(model, effort);
            if (effortSelect instanceof HTMLSelectElement) effortSelect.value = effort;
            const visibilitySelect = $(form, 'select[name="visibility"]');
            const scopesInput = $(form, 'input[name="scopes"]');
            const visibility = typeof def.visibility === "string" ? def.visibility
                : typeof detail.visibility === "string" ? detail.visibility : "";
            const rawScopes = Array.isArray(def.scopes) ? def.scopes
                : Array.isArray(detail.scopes) ? detail.scopes : null;
            const formattedScopes = rawScopes !== null
                ? (rawScopes.length === 0 ? "[]" : rawScopes.filter((s) => typeof s === "string").join(", "))
                : "";
            if (visibilitySelect instanceof HTMLSelectElement) visibilitySelect.value = visibility;
            if (scopesInput instanceof HTMLInputElement) scopesInput.value = formattedScopes;
            const skillsInput = $(form, 'input[name="skills"]');
            const mcpInput = $(form, 'input[name="mcp"]');
            const rawSkills = Array.isArray(def.skills) ? def.skills
                : Array.isArray(detail.skills) ? detail.skills : null;
            const rawMcp = Array.isArray(def.mcp) ? def.mcp
                : Array.isArray(detail.mcp) ? detail.mcp : null;
            if (rawSkills !== null) {
                form.dataset.editingHadSkills = "true";
                if (skillsInput instanceof HTMLInputElement) {
                    skillsInput.value = rawSkills.length === 0 ? "[]" : rawSkills.filter((s) => typeof s === "string").join(", ");
                }
            } else {
                delete form.dataset.editingHadSkills;
                if (skillsInput instanceof HTMLInputElement) skillsInput.value = "";
            }
            if (rawMcp !== null) {
                form.dataset.editingHadMcp = "true";
                if (mcpInput instanceof HTMLInputElement) {
                    mcpInput.value = rawMcp.length === 0 ? "[]" : rawMcp.filter((s) => typeof s === "string").join(", ");
                }
            } else {
                delete form.dataset.editingHadMcp;
                if (mcpInput instanceof HTMLInputElement) mcpInput.value = "";
            }
            const schemaInput = $(form, 'textarea[name="outputSchema"]');
            const schemaDisclosure = $(form, "details[data-persona-output-schema-disclosure]");
            const rawSchema = isRecord(def.outputSchema)
                ? def.outputSchema
                : isRecord(detail.outputSchema)
                    ? detail.outputSchema
                    : null;
            const formattedSchema = rawSchema !== null ? JSON.stringify(rawSchema, null, 2) : "";
            if (schemaInput instanceof HTMLTextAreaElement) schemaInput.value = formattedSchema;
            if (schemaDisclosure instanceof HTMLDetailsElement) schemaDisclosure.open = formattedSchema.length > 0;
            const metadataInput = $(form, 'textarea[name="metadata"]');
            const metadataDisclosure = $(form, "details[data-persona-metadata-disclosure]");
            const rawMetadata = isRecord(def.metadata)
                ? def.metadata
                : isRecord(detail.metadata)
                    ? detail.metadata
                    : null;
            const formattedMetadata = rawMetadata !== null ? JSON.stringify(rawMetadata, null, 2) : "";
            if (metadataInput instanceof HTMLTextAreaElement) metadataInput.value = formattedMetadata;
            if (metadataDisclosure instanceof HTMLDetailsElement) metadataDisclosure.open = formattedMetadata.length > 0;
            form.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
            const focusTarget = mode === "inline" && bodyInput instanceof HTMLElement
                ? bodyInput
                : aliasInput instanceof HTMLElement ? aliasInput : null;
            focusTarget?.focus();
            return;
        }
        if (family === "mcp") {
            const form = $(article, "form[data-mcp-save-form]");
            if (!(form instanceof HTMLFormElement)) return;
            resetMcpSaveFormState(form, { clearInputs: true });
            form.dataset.editingAlias = alias;
            const postureSelect = $(form, 'select[name="posture"]');
            if (postureSelect instanceof HTMLSelectElement) postureSelect.value = itemPosture;
            const transport = def.type === "streamable-http" ? "streamable-http" : "stdio";
            const transportSelect = $(form, 'select[name="transport"]');
            if (transportSelect instanceof HTMLSelectElement) transportSelect.value = transport;
            form.dataset.mcpTransport = transport;
            const aliasInput = $(form, 'input[name="alias"]');
            if (aliasInput instanceof HTMLInputElement) aliasInput.value = alias;
            if (transport === "stdio") {
                const cmdInput = $(form, 'input[name="command"]');
                const argsInput = $(form, 'input[name="args"]');
                const cwdInput = $(form, 'input[name="cwd"]');
                if (cmdInput instanceof HTMLInputElement) cmdInput.value = typeof def.command === "string" ? def.command : "";
                if (argsInput instanceof HTMLInputElement) {
                    const args = Array.isArray(def.args) ? def.args.filter((a) => typeof a === "string") : [];
                    argsInput.value = args.map((a) => (/\s/u.test(a) ? JSON.stringify(a) : a)).join(" ");
                }
                if (cwdInput instanceof HTMLInputElement) cwdInput.value = typeof def.cwd === "string" ? def.cwd : "";
            } else {
                const urlInput = $(form, 'input[name="url"]');
                const authSelect = $(form, 'select[name="authMode"]');
                const bearerInput = $(form, 'input[name="bearerToken"]');
                const apiKeyHeaderInput = $(form, 'input[name="apiKeyHeader"]');
                const apiKeyValueInput = $(form, 'input[name="apiKeyValue"]');
                if (urlInput instanceof HTMLInputElement) urlInput.value = typeof def.url === "string" ? def.url : "";
                const auth = isRecord(def.authorization) ? def.authorization : null;
                const rawHeaders = isRecord(def.headers) ? def.headers : null;
                const secretInfo = mcpController.getServerSecretInfo(alias);
                const knownSecrets = new Set([
                    ...(secretInfo?.keys ?? []),
                    ...(secretInfo?.inheritedKeys ?? []),
                ]);
                /** @type {string} */
                let authMode = "none";
                /** @type {Record<string, string> | null} */
                let remainingHeaders = rawHeaders
                    ? Object.fromEntries(
                        Object.entries(rawHeaders).filter(/** @returns {e is [string, string]} */ (e) => typeof e[1] === "string"),
                    )
                    : null;

                if (auth?.type === "bearer") {
                    authMode = "bearer";
                    const token = typeof auth.token === "string" ? auth.token.trim() : "";
                    const refMatch = MCP_ENV_REF_RE.exec(token);
                    if (refMatch && refMatch[1]) {
                        form.dataset.editingBearerRef = token;
                        form.dataset.editingBearerVar = refMatch[1];
                        if (bearerInput instanceof HTMLInputElement) {
                            bearerInput.value = "";
                            bearerInput.placeholder = `Stored (${token}) — enter new token to rotate`;
                        }
                    } else if (bearerInput instanceof HTMLInputElement) {
                        bearerInput.value = token;
                    }
                } else if (auth?.type === "oauth") {
                    authMode = "oauth";
                } else if (remainingHeaders !== null) {
                    const detected = Object.entries(remainingHeaders).find(([hName, hVal]) => {
                        if (hName.toLowerCase() === "authorization") return false;
                        const match = MCP_ENV_REF_RE.exec(hVal.trim());
                        if (!match || !match[1]) return false;
                        const varName = match[1];
                        return varName === "MCP_API_KEY"
                            || knownSecrets.has(varName)
                            || /^(?:x-)?api[-_]?key$/iu.test(hName)
                            || hName.toLowerCase().endsWith("-api-key")
                            || hName.toLowerCase().endsWith("-token");
                    });
                    if (detected) {
                        const [apiHeaderName, apiHeaderVal] = detected;
                        const match = MCP_ENV_REF_RE.exec(apiHeaderVal.trim());
                        const varName = match?.[1] ?? "MCP_API_KEY";
                        authMode = "api-key";
                        form.dataset.editingApiKeyRef = apiHeaderVal.trim();
                        form.dataset.editingApiKeyVar = varName;
                        form.dataset.editingApiKeyHeader = apiHeaderName;
                        if (apiKeyHeaderInput instanceof HTMLInputElement) {
                            apiKeyHeaderInput.value = apiHeaderName;
                        }
                        if (apiKeyValueInput instanceof HTMLInputElement) {
                            apiKeyValueInput.value = "";
                            apiKeyValueInput.placeholder = `Stored (${apiHeaderVal.trim()}) — enter new key to rotate`;
                        }
                        const copy = { ...remainingHeaders };
                        delete copy[apiHeaderName];
                        remainingHeaders = copy;
                    }
                }

                if (authSelect instanceof HTMLSelectElement) authSelect.value = authMode;
                form.dataset.mcpAuth = authMode;
                populateMcpHeaderRows(form, remainingHeaders);
            }
            form.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
            if (aliasInput instanceof HTMLElement) aliasInput.focus();
            return;
        }
        if (family === "skills") {
            const form = $(article, "form[data-skills-save-form]");
            if (!(form instanceof HTMLFormElement)) return;
            const postureSelect = $(form, 'select[name="posture"]');
            if (postureSelect instanceof HTMLSelectElement) postureSelect.value = itemPosture;
            const aliasInput = $(form, 'input[name="alias"]');
            const sourceInput = $(form, 'input[name="source"]');
            const refInput = $(form, 'input[name="ref"]');
            if (aliasInput instanceof HTMLInputElement) aliasInput.value = alias;
            if (sourceInput instanceof HTMLInputElement) sourceInput.value = typeof def.source === "string" ? def.source : "";
            if (refInput instanceof HTMLInputElement) refInput.value = typeof def.ref === "string" ? def.ref : "";
            form.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
            const focusTarget = sourceInput instanceof HTMLElement
                ? sourceInput
                : aliasInput instanceof HTMLElement ? aliasInput : null;
            focusTarget?.focus();
        }
    }

    /** @param {unknown} sessionRes */
    function renderSessionPersonaForm(sessionRes) {
        const form = $(article, "form[data-session-persona-form]");
        const select = form ? $(form, 'select[name="persona"]') : null;
        if (!(form instanceof HTMLFormElement) || !(select instanceof HTMLSelectElement)) return;
        if (resolvedScopeFor("personas") !== "session" || getContext().sessionName === null || !isRecord(sessionRes) || !Array.isArray(sessionRes.configOptions)) {
            form.hidden = true;
            return;
        }
        const personaOption = readSessionConfigOptions(sessionRes.configOptions).persona;
        const rawChoices = personaOption?.options ?? [];
        const choices = rawChoices.length > 0
            ? rawChoices.map((entry) => {
                const desc = entry.description ? ` — ${entry.description}` : "";
                return { value: entry.value, label: `${entry.name}${desc}` };
            })
            : [{ value: "none", label: "None (default)" }];
        const current = typeof personaOption?.currentValue === "string" && personaOption.currentValue
            ? personaOption.currentValue
            : "none";
        $.cloneEach(select, "#setting-option", choices, (optEl, choice) => {
            the(optEl, { "option-value": choice.value, "option-label": choice.label, "option-disabled": null });
        });
        currentSessionPersona = choices.some((c) => c.value === current) ? current : "none";
        select.value = currentSessionPersona;
        form.hidden = false;
    }

    /** @param {import("./endpoints.js").DaemonPolicy | null} policy */
    function applyDaemonPolicy(policy) {
        applyFamilyDaemonPolicy(article, policy, {
            hasProjectRoot: getContext().hasProjectRoot,
            mcpScope: resolvedScopeFor("mcp"),
            skillsScope: resolvedScopeFor("skills"),
            personasScope: resolvedScopeFor("personas"),
        });
    }

    /** @param {WorkspaceFamily} family */
    async function loadFamilySection(family) {
        onSectionRefreshStart?.(family);
        applyDaemonPolicy(daemonPolicy());
        const scope = resolvedScopeFor(family);
        const ctx = getContext();
        listLookups.get(family)?.abort();
        const req = new AbortController();
        listLookups.set(family, req);
        const bar = collectionBars.get(family);
        try {
            for (let attempt = 0; attempt < 2; attempt += 1) {
                const params = bar ? bar.getParams() : {};
                const mcpScope = scope === "service" ? "service" : "workspace";
                const listScope = family === "personas" && scope === "session" ? "workspace" : scope;
                const [res, sessionRes, personaConfigEntries] = await Promise.all([
                    invoke(`${listScope}.${family}.list`, params, {
                        requireSession: listScope === "session",
                        signal: req.signal,
                    }),
                    family === "personas" && scope === "session" && ctx.sessionName !== null
                        ? invoke("session/options", {}, { requireSession: true, signal: req.signal })
                        : Promise.resolve(null),
                    family === "personas" && scope !== "session"
                        ? listConfigEntries(
                            (kind, p = {}) => invoke(kind, p, { signal: req.signal }),
                            scope,
                            req.signal,
                        ).catch(() => null)
                        : Promise.resolve(null),
                    family === "mcp" && scope !== "session" ? mcpController.loadSecretsMap(mcpScope, req.signal) : Promise.resolve(),
                ]);
                if (req.signal.aborted || ctx.signal.aborted) return;
                const applied = bar ? bar.applyResult(res) : { clamped: false };
                if (applied.clamped && attempt === 0) continue;
                if (family === "personas") {
                    renderDefaultPersonaForm(scope, res, personaConfigEntries);
                    renderSessionPersonaForm(sessionRes);
                }
                renderFamilyList(family, res);
                return;
            }
        } catch (error) {
            if (req.signal.aborted && !ctx.signal.aborted) return;
            throw error;
        }
    }

    on(article, "change", '[data-personas-save-form] select[name="personaMode"]', (_event, select) => {
        const form = select.closest("form[data-personas-save-form]");
        if (form instanceof HTMLFormElement && select instanceof HTMLSelectElement) {
            form.dataset.personaMode = select.value;
        }
    });

    on(article, "reset", "[data-personas-save-form]", (_event, form) => {
        if (!(form instanceof HTMLFormElement)) return;
        delete form.dataset.editingAlias;
        delete form.dataset.editingHadSkills;
        delete form.dataset.editingHadMcp;
        form.dataset.personaMode = "inline";
        const postureSelect = $(form, 'select[name="posture"]');
        if (postureSelect instanceof HTMLSelectElement) postureSelect.value = "active";
        const visibilitySelect = $(form, 'select[name="visibility"]');
        if (visibilitySelect instanceof HTMLSelectElement) visibilitySelect.value = "";
        const schemaDisclosure = $(form, "details[data-persona-output-schema-disclosure]");
        if (schemaDisclosure instanceof HTMLDetailsElement) schemaDisclosure.open = false;
        const metadataDisclosure = $(form, "details[data-persona-metadata-disclosure]");
        if (metadataDisclosure instanceof HTMLDetailsElement) metadataDisclosure.open = false;
    });

    on(article, "submit", "[data-family-row-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const panel = form.closest("[data-settings-panel]");
        const rawFamily = panel instanceof HTMLElement ? panel.dataset.settingsPanel : "";
        if (!isWorkspaceFamily(rawFamily)) return;
        const family = rawFamily;
        const scope = resolvedScopeFor(family);
        const submitter = event instanceof SubmitEvent && event.submitter instanceof HTMLButtonElement ? event.submitter : null;
        const operation = submitter?.value ?? "";
        const alias = String(new FormData(form).get("alias") ?? "").trim();
        if (!alias || !["enable", "disable", "opt-in", "remove", "oauth", "select", "edit", "override"].includes(operation)) return;
        if ((operation === "edit" || operation === "override") && (family === "personas" || family === "mcp" || family === "skills")) {
            openFamilyEditForm(family, alias, scope, { allowInheritedOverride: operation === "override" });
            return;
        }
        void runMutation(async () => {
            if (operation === "select" && family === "personas") {
                const { currentValue } = await sessionConfigOption(
                    (kind, params = {}) => invoke(kind, params, { requireSession: true }),
                    "persona",
                    alias,
                );
                await loadFamilySection("personas");
                return `Persona: ${currentValue || alias}.`;
            }
            if (operation === "oauth" && family === "mcp") {
                const oauthScope = scope === "service" ? "service" : "workspace";
                return await mcpController.beginOAuth(alias, oauthScope);
            }
            if (operation === "opt-in") {
                await invoke(`${scope}.${family}.disable`, { alias, posture: "opt-in" });
                await loadFamilySection(family);
                return `${alias}  opt-in`;
            }
            await invoke(
                `${scope}.${family}.${operation}`,
                family === "members" ? { file: alias } : { alias },
                { requireSession: scope === "session" },
            );
            await (family === "members" ? onRefreshSection("members") : loadFamilySection(family));
            const isRetry = submitter?.hasAttribute("data-family-retry") === true;
            const isReset = submitter?.hasAttribute("data-family-reset") === true;
            const verbLabel = isReset ? "reset" : operation === "remove" ? "removed" : isRetry ? "retried" : `${operation}d`;
            return `${alias}  ${verbLabel}`;
        });
    });

    on(article, "submit", "[data-family-discover-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const rawFamily = form.dataset.family ?? "";
        if (!isDiscoverableFamily(rawFamily)) return;
        const family = rawFamily;
        const data = new FormData(form);
        /** @type {Record<string, unknown>} */
        const baseParams = {};
        if (family === "mcp") {
            const query = String(data.get("query") ?? "").trim();
            if (query) baseParams.query = query;
        } else {
            const source = String(data.get("source") ?? "").trim();
            const query = String(data.get("query") ?? "").trim();
            if (source) baseParams.source = source;
            if (query) baseParams.query = query;
        }
        const pager = candidatePagers.get(family);
        const params = pager ? pager.startSearch(baseParams) : baseParams;
        void runMutation(() => runDiscovery(family, params));
    });

    on(article, "submit", "[data-candidate-add-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement)) return;
        const meta = candidateData.get(form);
        if (!meta) return;
        const targetFamily = meta.family;
        const targetScope = resolvedScopeFor(targetFamily);
        void runMutation(async () => {
            /** @type {Record<string, unknown>} */
            const payload = { alias: meta.alias, ...meta.definition };
            if (targetFamily === "skills") delete payload.commit;
            await invoke(`${targetScope}.${targetFamily}.replace`, payload);
            await loadFamilySection(targetFamily);
            collapseEnclosingDisclosure(form);
            return `${meta.alias}  active`;
        });
    });

    for (const spec of FAMILY_SAVE_SPECS) {
        on(article, "submit", spec.selector, (event, form) => {
            event.preventDefault();
            if (!(form instanceof HTMLFormElement) || isBusy()) return;
            const scope = resolvedScopeFor(spec.family);
            let built;
            try {
                built = spec.build(form);
            } catch (error) {
                setFeedback(false, error instanceof Error ? error.message : String(error), "", "error");
                return;
            }
            void runMutation(async () => {
                await invoke(`${scope}.${spec.family}.${spec.verb}`, built.payload);
                spec.clear(form);
                if (spec.family === "personas") personaEffortSync.sync("", "");
                if (spec.family === "members") membersPreview?.clear();
                collapseEnclosingDisclosure(form);
                await (spec.family === "members" ? onRefreshSection("members") : loadFamilySection(spec.family));
                return `${built.label}  saved`;
            });
        });
    }

    on(article, "submit", "[data-default-persona-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement) || isBusy()) return;
        const scope = resolvedScopeFor("personas");
        if (scope === "session") return;
        const selected = String(new FormData(form).get("persona") ?? "").trim();
        void runMutation(async () => {
            const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            if (scope === "service") {
                await setServiceConfig(callTarget, "PLURNK_PERSONA", selected);
            } else {
                await setWorkspaceConfig(callTarget, "PLURNK_PERSONA", selected);
            }
            await loadFamilySection("personas");
            return selected ? `Default persona: ${selected}.` : "Default persona cleared.";
        });
    });

    on(article, "click", "[data-personas-default-reset]", () => {
        if (isBusy()) return;
        const scope = resolvedScopeFor("personas");
        if (scope === "session" || currentDefaultPersonaEntry?.origin !== scope) return;
        void runMutation(async () => {
            const callTarget = (/** @type {string} */ kind, /** @type {Record<string, unknown>} */ params = {}) => invoke(kind, params);
            if (scope === "service") {
                await unsetServiceConfig(callTarget, "PLURNK_PERSONA");
            } else {
                await unsetWorkspaceConfig(callTarget, "PLURNK_PERSONA");
            }
            await loadFamilySection("personas");
            return "Default persona override reset.";
        });
    });

    on(article, "submit", "[data-session-persona-form]", (event, form) => {
        event.preventDefault();
        if (!(form instanceof HTMLFormElement) || isBusy()) return;
        const selectedPersona = String(new FormData(form).get("persona") ?? "none").trim() || "none";
        void runMutation(async () => {
            const { currentValue } = await sessionConfigOption(
                (kind, params = {}) => invoke(kind, params, { requireSession: true }),
                "persona",
                selectedPersona,
            );
            await loadFamilySection("personas");
            return `Persona: ${currentValue || selectedPersona}.`;
        });
    });

    return {
        applyDaemonPolicy,
        currentScope: () => resolvedScopeFor(boundFamily),
        renderFamilyList,
        loadFamilySection,
        loadEnvSection: envController.loadEnvSection,
        dispose() {
            mcpController.dispose();
            envController.dispose();
            personaEffortSync.dispose();
            personaModelCombobox?.dispose();
            membersPreview?.dispose();
            for (const controller of listLookups.values()) controller.abort();
            listLookups.clear();
            for (const bar of collectionBars.values()) bar.dispose();
        },
    };
}
