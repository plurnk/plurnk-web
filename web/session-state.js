import { $, $$, the } from "on_the_money";
import { directoryPath } from "../src/directory-addresses.js";
import sessionDescendants from "./session-descendants.js";
import { clocks, gauges, workspaceIdentity } from "./session-status.js";

/** {§web-session-status} {§web-session-identity} Project the SDK's state; retain no separate daemon state.
 * @param {HTMLElement} element
 * @param {Element | null} [main]
 */
export default function sessionState(element, main = $("#main")) {
    const { sessionId, sessionName } = element.dataset;
    if (!sessionId || !sessionName) throw new Error("Session identity is incomplete.");
    const folder = main instanceof HTMLElement ? $(main, "#session-folder") : null;
    const connectionNotice = main instanceof HTMLElement ? $(main, "#session-connection") : null;
    if (!(main instanceof HTMLElement) || !folder || !connectionNotice) {
        throw new Error("Session status document is incomplete.");
    }
    const presentDescendants = sessionDescendants(element);
    /** @type {ReturnType<typeof workspaceIdentity> | null} */
    let latestIdentity = null;

    const syncHeader = () => {
        if (!latestIdentity || !main.isConnected || element.hidden) return;
        the("page-title", latestIdentity.pageTitle);
        const searchNav = $('header a[data-nav="search"]');
        if (searchNav) {
            the(searchNav, { "search-path": latestIdentity.searchPath });
        }
        const chatNav = $('header a[data-nav="chat"]');
        if (chatNav) {
            the(chatNav, { "chat-path": latestIdentity.sessionPath });
        }
        const filesItem = $("header [data-header-files]");
        const filesNav = $('header a[data-nav="files"]');
        if (filesItem instanceof HTMLElement) {
            filesItem.hidden = latestIdentity.filesPath === null;
        }
        if (filesNav && latestIdentity.filesPath !== null) {
            the(filesNav, { "files-path": latestIdentity.filesPath });
        }
        const settingsItem = $("header [data-header-settings]");
        const settingsNav = $('header a[data-nav="settings"]');
        if (settingsItem instanceof HTMLElement) {
            settingsItem.hidden = latestIdentity.workspaceSettingsPath === "";
        }
        if (settingsNav && latestIdentity.workspaceSettingsPath !== "") {
            the(settingsNav, { "settings-path": latestIdentity.workspaceSettingsPath });
        }
        for (const el of $$('[data-text="active-session-name"]')) {
            if (el.textContent !== sessionName) el.textContent = sessionName;
        }
        for (const input of $$('input[name="workspace"]')) {
            if (input instanceof HTMLInputElement && input.type === "hidden") {
                input.value = latestIdentity.workspaceName;
            }
        }
        for (const input of $$('input[name="session"]')) {
            if (input instanceof HTMLInputElement && input.type === "hidden" && !input.closest("[data-inline-unarchive]")) {
                input.value = sessionName;
            }
        }
    };

    /** @param {{plurnk?: Partial<import("@plurnk/plurnk-acp/client").AcpPlusState["plurnk"]> & {budget?: import("@plurnk/plurnk-acp/client").AcpBudgetState, configOptions?: readonly {configId?: string, currentValue?: unknown}[], laneQueue?: { readonly position?: number | null, readonly depth?: number | null, readonly laneLimit?: number | null } | null, turnPhase?: string | null}, budget?: import("@plurnk/plurnk-acp/client").AcpBudgetState}} state
     * @param {number} now
     */
    const present = (state, now) => {
        const { workspace, status, providers, configOptions, laneQueue, turnPhase } = state.plurnk ?? {};
        if (workspace) {
            if (`${workspace.id}#${sessionName}` !== sessionId) throw new Error("Session state identifies a different workspace.");
            const rawCaps = $("#workspace-tabs")?.getAttribute("data-workspace-capabilities");
            const capabilities = typeof rawCaps === "string"
                ? /** @type {import("./endpoints.js").GrantedWorkspaceCapability[]} */ (rawCaps.split(",").filter(Boolean))
                : undefined;
            const identity = workspaceIdentity(
                capabilities !== undefined ? { ...workspace, capabilities } : workspace,
                sessionName,
            );
            latestIdentity = identity;
            syncHeader();
            the(element, {
                "session-name": sessionName,
                "session-settings-path": identity.sessionSettingsPath,
                "models-settings-path": identity.modelsSettingsPath,
            });
            the(folder, "project-label", identity.projectLabel);
            the(connectionNotice, { "session-path": identity.sessionPath });
            for (const link of $$(main, "a[data-session-name]")) {
                const session = /** @type {HTMLAnchorElement} */ (link).dataset.sessionName;
                if (!session) throw new Error("Session navigation has no identity.");
                the(link, "session-path", directoryPath({ kind: "session", workspace: workspace.name, session }));
            }
            the(element, {
                preparation: workspace.preparation.map(({ family, alias, phase }) => `${phase} ${family}${alias ? `/${alias}` : ""}`).join("; "),
                activity: workspace.activity ? `${workspace.activity.phase}${workspace.activity.percent === null ? "" : ` ${workspace.activity.percent}%`}` : "",
                "activity-message": workspace.activity?.message ?? "",
            });
        }
        if (status) {
            if (!workspace || !latestIdentity) throw new Error("Session state has no workspace identity.");
            const gaugeValues = gauges(status, state.budget ?? state.plurnk?.budget, { providers, configOptions, laneQueue, turnPhase });
            the(element, {
                ...gaugeValues,
                "models-settings-path": latestIdentity.modelsSettingsPath,
                ...clocks(status, now),
            });
            presentDescendants(status.descendants, workspace.name);
        } else if (Array.isArray(configOptions)) {
            const modeOpt = configOptions.find((entry) => entry?.configId === "mode");
            the(element, {
                "approval-mode": typeof modeOpt?.currentValue === "string" && modeOpt.currentValue.length > 0 ? modeOpt.currentValue : null,
            });
        }
    };
    present.syncHeader = syncHeader;
    return present;
}
