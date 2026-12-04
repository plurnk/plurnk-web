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
import { MCP_SAVE_SPEC, mountMcpSettingsController } from "./settings-mcp.js";
import {
    mountCandidatePager,
    mountCollectionBar,
    mountMembersLivePreview,
} from "./workspace-collection.js";

/** @typedef {"mcp" | "skills" | "schedule" | "personas" | "members"} WorkspaceFamily */
/** @typedef {WorkspaceFamily | "env"} BrowsableFamily */
/** @typedef {"mcp" | "skills" | "personas" | "env"} DiscoverableFamily */
/** @typedef {"service" | "workspace" | "session"} FamilyScope */
/** @typedef {import("./workspace-records.js").WorkspaceSettingsContext} WorkspaceSettingsContext */

const FAMILIES = /** @type {const} */ (["mcp", "skills", "schedule", "personas", "members"]);
const DISCOVERABLE_FAMILIES = /** @type {const} */ (["mcp", "skills", "personas", "env"]);
const DEFAULT_FAMILY_SCOPES = /** @type {Readonly<Record<BrowsableFamily, readonly FamilyScope[]>>} */ ({
    mcp: ["service", "workspace"],
    skills: ["service", "workspace"],
    personas: ["service", "workspace", "session"],
    env: ["service", "workspace", "session"],
    schedule: ["workspace"],
    members: ["workspace"],
});
const COLLECTION_LABELS = /** @type {Readonly<Record<WorkspaceFamily, string>>} */ ({
    mcp: "MCP servers",
    skills: "skills",
    schedule: "schedules",
    personas: "personas",
    members: "member rules",
});

/** @param {unknown} value @returns {value is WorkspaceFamily} */
const isWorkspaceFamily = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (FAMILIES).includes(value);

/** @param {unknown} value @returns {value is DiscoverableFamily} */
const isDiscoverableFamily = (value) =>
    typeof value === "string" && /** @type {readonly string[]} */ (DISCOVERABLE_FAMILIES).includes(value);

/**
 * @param {WorkspaceFamily} family
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
function formatFamilyDetails(family, item) {
    const def = isRecord(item.definition) ? item.definition : null;
    const provSource = isRecord(item.provenance) && typeof item.provenance.source === "string"
        ? item.provenance.source
        : "";
    if (family === "mcp") {
        let base = provSource;
        if (def?.type === "stdio" && typeof def.command === "string") {
            const args = Array.isArray(def.args) ? def.args.filter((a) => typeof a === "string") : [];
            base = [def.command, ...args].join(" ");
        } else if (def?.type === "streamable-http" && typeof def.url === "string") {
            const authType = isRecord(def.authorization) && typeof def.authorization.type === "string"
                ? ` (${def.authorization.type})`
                : "";
            base = `${def.url}${authType}`;
        }
        const toolCount = isRecord(item.detail) && Array.isArray(item.detail.tools)
            ? ` · ${item.detail.tools.length} tools`
            : "";
        return `${base}${toolCount}`;
    }
    if (family === "skills") {
        if (def && typeof def.source === "string") {
            const ref = typeof def.ref === "string" && def.ref.length > 0 ? `@${def.ref}` : "";
            return `${def.source}${ref}`;
        }
        return provSource;
    }
    if (family === "schedule") {
        if (def) {
            const target = typeof def.target === "string" ? def.target : "";
            const rule = typeof def.rule === "string" ? def.rule : "manual";
            const action = typeof def.prompt === "string"
                ? def.prompt
                : Array.isArray(def.run)
                    ? `${def.run.length} ${def.run.length === 1 ? "step" : "steps"}`
                    : "";
            return [target, rule, action].filter((part) => part.length > 0).join(" · ");
        }
        return provSource;
    }
    if (family === "members") {
        const detail = isRecord(item.detail) ? item.detail : null;
        const effect = detail && typeof detail.effect === "string" ? detail.effect : "";
        const matched = detail && typeof detail.matched === "number" ? `${detail.matched} ${detail.matched === 1 ? "file" : "files"}` : "";
        const ignored = detail && typeof detail.ignored === "number" && detail.ignored > 0 ? `${detail.ignored} ignored` : "";
        return [effect, matched, ignored, provSource].filter((part) => part.length > 0).join(" · ");
    }
    if (def) {
        const desc = typeof def.description === "string" ? def.description
            : typeof def.source === "string" ? def.source : provSource;
        const defaults = [
            typeof def.model === "string" ? def.model : "",
            typeof def.effort === "string" ? def.effort : "",
        ].filter((part) => part.length > 0).join(", ");
        return defaults ? `${desc} [${defaults}]` : desc;
    }
    return provSource;
}

/**
 * {§web-workspace-settings} Table-driven Functionality save contracts across workspace families.
 * @type {readonly {
 *   readonly family: WorkspaceFamily,
 *   readonly selector: string,
 *   readonly verb: "add" | "replace",
 *   readonly build: (form: HTMLFormElement) => {
 *     readonly label: string,
 *     readonly payload: Record<string, unknown>,
 *     readonly secrets?: Readonly<Record<string, string>>,
 *   },
 *   readonly clear: (form: HTMLFormElement) => void,
 * }[]}
 */
const FAMILY_SAVE_SPECS = [
    MCP_SAVE_SPEC,
    {
        family: "skills",
        selector: "[data-skills-save-form]",
        verb: "replace",
        build(form) {
            const data = new FormData(form);
            const alias = String(data.get("alias") ?? "").trim();
            const source = String(data.get("source") ?? "").trim();
            const ref = String(data.get("ref") ?? "").trim();
            if (!alias || !source) throw new Error("Enter both a skill name and source.");
            return {
                label: alias,
                payload: { alias, source, ...(ref ? { ref } : {}) },
            };
        },
        clear(form) {
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
        },
    },
    {
        family: "personas",
        selector: "[data-personas-save-form]",
        verb: "replace",
        build(form) {
            const data = new FormData(form);
            const mode = String(data.get("personaMode") ?? "inline");
            const alias = String(data.get("alias") ?? "").trim();
            const model = String(data.get("model") ?? "").trim();
            const effort = String(data.get("effort") ?? "").trim();
            if (!alias) throw new Error("Enter a persona name.");
            if (mode === "source") {
                const source = String(data.get("source") ?? "").trim();
                if (!source) throw new Error("Enter a Markdown file path.");
                return {
                    label: alias,
                    payload: {
                        alias,
                        source,
                        ...(model ? { model } : {}),
                        ...(effort ? { effort } : {}),
                    },
                };
            }
            const description = String(data.get("description") ?? "").trim();
            const body = String(data.get("body") ?? "").trim();
            if (!description || !body) {
                throw new Error("Enter both a persona description and instructions.");
            }
            return {
                label: alias,
                payload: {
                    alias,
                    description,
                    body,
                    ...(model ? { model } : {}),
                    ...(effort ? { effort } : {}),
                },
            };
        },
        clear(form) {
            for (const field of $$(form, "input, textarea")) {
                if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.value = "";
            }
            const effortField = $(form, 'select[name="effort"]');
            if (effortField instanceof HTMLSelectElement) effortField.value = "";
        },
    },
    {
        family: "members",
        selector: "[data-members-save-form]",
        verb: "add",
        build(form) {
            const rawFiles = String(new FormData(form).get("files") ?? "").trim();
            const files = rawFiles.split(/\s+/u).filter((p) => p.length > 0);
            if (files.length === 0) throw new Error("Enter at least one file path or glob pattern.");
            return {
                label: files.join(", "),
                payload: { files },
            };
        },
        clear(form) {
            for (const input of $$(form, "input")) {
                if (input instanceof HTMLInputElement) input.value = "";
            }
        },
    },
];

/** @param {Element} form */
function collapseEnclosingDisclosure(form) {
    const disclosure = form.closest("details[data-family-disclosure]");
    if (disclosure instanceof HTMLDetailsElement) {
        disclosure.open = false;
    }
}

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

    /**
     * {§web-workspace-settings} Adapt `#mcp`, `#skills`, and `#personas` creation/discovery forms to daemon policy.
     * @param {import("./endpoints.js").DaemonPolicy | null} policy
     */
    function applyDaemonPolicy(policy) {
        const projectRootMode = policy?.projectRoot ?? "unrestricted";
        const hasProjectRoot = getContext().hasProjectRoot;
        const mcpScope = resolvedScopeFor("mcp");
        const skillsScope = resolvedScopeFor("skills");
        const personasScope = resolvedScopeFor("personas");
        const skillsLocalUsable = projectRootMode !== "none" && !(skillsScope !== "service" && projectRootMode === "confined" && hasProjectRoot === false);
        const personasLocalUsable = projectRootMode !== "none" && !(personasScope !== "service" && projectRootMode === "confined" && hasProjectRoot === false);

        const mcpDisclosure = $(article, 'details[data-family-disclosure="mcp"]');
        const mcpForm = $(article, "form[data-mcp-save-form]");
        const transportSelect = mcpForm ? $(mcpForm, 'select[name="transport"]') : null;
        const mcpHttpNote = $(article, '[data-policy-note="mcp-http"]');
        const allowedTransports = mcpScope !== "service" && policy?.mcp
            ? policy.mcp.workspaceTransports
            : /** @type {const} */ (["stdio", "streamable-http"]);
        if (allowedTransports.length === 0) {
            if (mcpDisclosure instanceof HTMLDetailsElement) {
                mcpDisclosure.hidden = true;
                mcpDisclosure.open = false;
            }
        } else {
            if (mcpDisclosure instanceof HTMLDetailsElement) mcpDisclosure.hidden = false;
            if (transportSelect instanceof HTMLSelectElement) {
                for (const opt of transportSelect.options) {
                    const admitted = /** @type {readonly string[]} */ (allowedTransports).includes(opt.value);
                    opt.hidden = !admitted;
                    opt.disabled = !admitted;
                }
                if (!/** @type {readonly string[]} */ (allowedTransports).includes(transportSelect.value)) {
                    transportSelect.value = allowedTransports[0];
                }
                if (mcpForm instanceof HTMLFormElement) {
                    mcpForm.dataset.mcpTransport = transportSelect.value;
                }
            }
        }
        if (mcpHttpNote instanceof HTMLElement) {
            const publicOnly = mcpScope !== "service" && policy?.mcp?.publicOnly === true;
            mcpHttpNote.hidden = !publicOnly;
            mcpHttpNote.textContent = publicOnly
                ? "Public HTTP(S) endpoints only (private and loopback addresses are refused)."
                : "";
        }

        const admittedSources = skillsScope !== "service" && policy?.skills
            ? policy.skills.workspaceSources
            : /** @type {const} */ (["mcp", "git", "local"]);
        const usableSources = admittedSources.filter((kind) => kind !== "local" || skillsLocalUsable);
        const skillsDisclosure = $(article, 'details[data-family-disclosure="skills"]');
        const skillsNote = $(article, '[data-policy-note="skills"]');
        const skillsDiscoverSource = $(article, '[data-family-discover-form][data-family="skills"] input[name="source"]');
        const skillsSaveSource = $(article, '[data-skills-save-form] input[name="source"]');
        const skillsSaveRef = $(article, '[data-skills-save-form] input[name="ref"]');
        if (usableSources.length === 0) {
            if (skillsDisclosure instanceof HTMLDetailsElement) {
                skillsDisclosure.hidden = true;
                skillsDisclosure.open = false;
            }
        } else {
            if (skillsDisclosure instanceof HTMLDetailsElement) skillsDisclosure.hidden = false;
            const allowGit = usableSources.includes("git");
            const allowLocal = usableSources.includes("local");
            const allowMcp = usableSources.includes("mcp");
            const publicOnly = skillsScope !== "service" && policy?.skills?.publicOnly === true;
            const confinedWorkspace = skillsScope !== "service" && projectRootMode === "confined";
            if (skillsSaveRef instanceof HTMLInputElement) {
                skillsSaveRef.hidden = !allowGit;
                if (!allowGit) skillsSaveRef.value = "";
            }
            const defaultUnrestricted = allowGit && allowLocal && allowMcp && !confinedWorkspace && !publicOnly;
            if (skillsDiscoverSource instanceof HTMLInputElement) {
                if (defaultUnrestricted) {
                    skillsDiscoverSource.placeholder = "Git URL, folder, archive, or server:///skills";
                } else {
                    const parts = [
                        ...(allowGit ? [publicOnly ? "https://git.example/skills.git" : "Git URL"] : []),
                        ...(allowLocal ? [confinedWorkspace ? "./skills/my-skill" : "folder or archive"] : []),
                        ...(allowMcp ? ["server:///skills"] : []),
                    ];
                    skillsDiscoverSource.placeholder = parts.join(" or ");
                }
            }
            if (skillsSaveSource instanceof HTMLInputElement) {
                if (defaultUnrestricted) {
                    skillsSaveSource.placeholder = "https://git.example/skills.git or /path/to/skill";
                } else {
                    const parts = [
                        ...(allowGit ? ["https://git.example/skills.git"] : []),
                        ...(allowLocal ? [confinedWorkspace ? "./skills/my-skill" : "/path/to/skill"] : []),
                        ...(allowMcp ? ["server:///skills"] : []),
                    ];
                    skillsSaveSource.placeholder = parts.join(" or ");
                }
            }
            if (skillsNote instanceof HTMLElement) {
                /** @type {string[]} */
                const notes = [];
                if (allowGit && publicOnly) {
                    notes.push("Public HTTPS Git sources only.");
                }
                if (allowLocal && confinedWorkspace) {
                    notes.push("Local paths must stay inside this workspace's project folder (archives disabled).");
                } else if (!allowLocal && admittedSources.includes("local")) {
                    notes.push("Local filesystem skill sources are unavailable for this workspace.");
                }
                if (skillsScope !== "service" && policy?.skills && usableSources.length < 3) {
                    notes.push(`Allowed skill sources: ${usableSources.join(", ")}.`);
                }
                skillsNote.hidden = notes.length === 0;
                skillsNote.textContent = notes.join(" ");
            }
        }

        const personaForm = $(article, "form[data-personas-save-form]");
        const personaModeSelect = personaForm ? $(personaForm, 'select[name="personaMode"]') : null;
        const personaSourceOpt = personaModeSelect ? $(personaModeSelect, 'option[value="source"]') : null;
        const personaDiscoverSource = $(article, '[data-family-discover-form][data-family="personas"] input[name="source"]');
        const personaSourceNote = $(article, '[data-policy-note="personas-source"]');
        const confinedPersonas = personasScope !== "service" && projectRootMode === "confined";
        if (!personasLocalUsable) {
            if (personaSourceOpt instanceof HTMLOptionElement) {
                personaSourceOpt.hidden = true;
                personaSourceOpt.disabled = true;
            }
            if (personaModeSelect instanceof HTMLSelectElement) personaModeSelect.value = "inline";
            if (personaForm instanceof HTMLFormElement) personaForm.dataset.personaMode = "inline";
            if (personaDiscoverSource instanceof HTMLInputElement) {
                personaDiscoverSource.hidden = true;
                personaDiscoverSource.value = "";
            }
            if (personaSourceNote instanceof HTMLElement) {
                personaSourceNote.hidden = true;
                personaSourceNote.textContent = "";
            }
        } else {
            if (personaSourceOpt instanceof HTMLOptionElement) {
                personaSourceOpt.hidden = false;
                personaSourceOpt.disabled = false;
            }
            if (personaDiscoverSource instanceof HTMLInputElement) {
                personaDiscoverSource.hidden = false;
                personaDiscoverSource.placeholder = confinedPersonas
                    ? "Project-relative folder or file (optional)"
                    : "Directory or file path (optional)";
            }
            if (personaSourceNote instanceof HTMLElement) {
                personaSourceNote.hidden = !confinedPersonas;
                personaSourceNote.textContent = confinedPersonas
                    ? "Path must stay inside this workspace's project folder."
                    : "";
            }
        }
    }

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
