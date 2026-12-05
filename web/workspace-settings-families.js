import { $, $$, on, the } from "on_the_money";
import { EFFORTS } from "@plurnk/plurnk-contracts";
import { resolveSettingsScope } from "../src/directory-addresses.js";
import { attachModelCombobox } from "./combobox.js";
import { createModelEffortSync } from "./effort-select.js";
import { daemonPolicy } from "./endpoints.js";
import { mountEnvSectionController } from "./env-panel.js";
import {
    createModelSearchCache,
    readSessionConfigOptions,
    sessionConfigOption,
} from "./session-models.js";
import { isRecord } from "./session-translator.js";
import { mountMcpSettingsController } from "./settings-mcp.js";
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
    formatFamilyDetails,
    isDiscoverableFamily,
    isWorkspaceFamily,
} from "./workspace-settings-families-policy.js";

/** @typedef {import("./workspace-settings-families-policy.js").WorkspaceFamily} WorkspaceFamily */
/** @typedef {import("./workspace-settings-families-policy.js").BrowsableFamily} BrowsableFamily */
/** @typedef {import("./workspace-settings-families-policy.js").DiscoverableFamily} DiscoverableFamily */
/** @typedef {import("./workspace-settings-families-policy.js").FamilyScope} FamilyScope */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */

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
    const modelSearchCache = createModelSearchCache(invokeModelSearch);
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
    let currentSessionPersona = "none";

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
        setFeedback,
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
            const problemDetail = state === "unavailable" && isRecord(item.problem)
                ? (typeof item.problem.detail === "string" ? item.problem.detail
                    : typeof item.problem.title === "string" ? item.problem.title : "")
                : "";
            const isSelectedSessionPersona = family === "personas" && scope === "session" && alias === currentSessionPersona;
            const statusText = isSelectedSessionPersona ? "active (selected)" : state;
            const badgeTone = isSelectedSessionPersona
                ? "accent"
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
            const sessionUsable = family === "personas"
                && scope === "session"
                && hasSession
                && state !== "disabled"
                && !isSelectedSessionPersona;
            const secretInfo = family === "mcp" ? mcpController.getServerSecretInfo(alias) : undefined;
            const localKeyCount = secretInfo?.keys.length ?? 0;
            const inheritedKeyCount = secretInfo?.inheritedKeys.length ?? 0;
            const secretsLabel = localKeyCount > 0
                ? `Keys (${localKeyCount})`
                : inheritedKeyCount > 0
                    ? `Keys (${inheritedKeyCount} svc)`
                    : "Keys";
            const detailsText = formatFamilyDetails(family, item);
            the(rowEl, {
                "family-alias": alias,
                "family-origin": origin,
                "family-origin-detail": origin,
                "family-summary": detailsText,
                "family-details-full": detailsText || "—",
                "family-has-problem": problemDetail ? "true" : "false",
                "family-problem-detail": problemDetail,
                "family-status": statusText,
                "family-badge": badgeTone,
                "family-removable": scope !== "session" && origin === scope ? "true" : "false",
                "family-state": rowState,
                "family-auth": supportsOAuth ? "true" : "false",
                "family-secrets-capable": family === "mcp" ? "true" : "false",
                "family-secrets-label": secretsLabel,
                "family-session-usable": sessionUsable ? "true" : "false",
            });
            const detailsEl = $(rowEl, "details[data-entity-disclosure]");
            if (detailsEl instanceof HTMLDetailsElement && openAliases.has(alias)) {
                detailsEl.open = true;
            }
        });
        panel.setAttribute("data-panel-scope", scope);
        the(panel, { "family-count": items.length });
        const currentlyBusy = isBusy();
        for (const fieldset of $$(list, 'fieldset[data-bind~="disabled:ws-settings-busy"]')) {
            if (fieldset instanceof HTMLFieldSetElement) fieldset.disabled = currentlyBusy;
        }
        if (family === "mcp" && mcpController.hasOpenSecretsTarget()) {
            mcpController.renderOpenSecretsBox();
        }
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
                "candidate-addable": addable ? "true" : "false",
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
        the(panel, { "candidate-count": candidates.length });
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
                const [res, sessionRes] = await Promise.all([
                    invoke(`${listScope}.${family}.list`, params, { signal: req.signal }),
                    family === "personas" && scope === "session" && ctx.sessionName !== null
                        ? invoke("session/options", {}, { requireSession: true, signal: req.signal })
                        : Promise.resolve(null),
                    family === "mcp" ? mcpController.loadSecretsMap(mcpScope, req.signal) : Promise.resolve(),
                ]);
                if (req.signal.aborted || ctx.signal.aborted) return;
                const applied = bar ? bar.applyResult(res) : { clamped: false };
                if (applied.clamped && attempt === 0) continue;
                if (family === "personas") {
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
        if (!alias || !["enable", "disable", "remove", "oauth", "secrets", "select"].includes(operation)) return;
        if (operation === "secrets" && family === "mcp") {
            mcpController.toggleSecretsDrawer(alias);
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
            await invoke(`${scope}.${family}.${operation}`, family === "members" ? { file: alias } : { alias });
            if (operation === "remove" && family === "mcp") {
                mcpController.clearSecretsTargetIfMatching(alias);
            }
            await loadFamilySection(family);
            const isRetry = submitter?.hasAttribute("data-family-retry") === true;
            const verbLabel = operation === "remove" ? "removed" : isRetry ? "retried" : `${operation}d`;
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
        if (family === "mcp" || family === "env") {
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
        if (meta.family === "env") {
            envController.fillCandidate(meta.alias, meta.definition);
            return;
        }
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
                if (spec.family === "mcp" && built.secrets && Object.keys(built.secrets).length > 0) {
                    const mcpScope = scope === "service" ? "service" : "workspace";
                    await invoke(`${mcpScope}.mcp.secrets.set`, {
                        alias: String(built.payload.alias ?? ""),
                        secrets: built.secrets,
                    });
                }
                await loadFamilySection(spec.family);
                spec.clear(form);
                if (spec.family === "personas") personaEffortSync.sync("", "");
                if (spec.family === "members") membersPreview?.clear();
                collapseEnclosingDisclosure(form);
                return `${built.label}  saved`;
            });
        });
    }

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
