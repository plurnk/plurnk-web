// {§web-workspace-settings} Standalone Help & About controller for `/settings/help`.
import { $, $$, on, the } from "on_the_money";
import { customAboutLinks, onServiceVersion, serviceVersion, webVersion } from "./endpoints.js";
import { WEB_INTERACTIVE_COMMANDS } from "./session-command-suggestions.js";
import { primaryModifierLabel } from "./session-commands.js";

/**
 * Mount the `#help` shortcuts/commands filter and `#about` version/provenance panel inside `#workspace-settings`.
 * @param {HTMLElement} article
 * @param {{ readonly initialHelpFilter?: string }} [options]
 */
export function mountHelpAboutSection(article, { initialHelpFilter = "" } = {}) {
    let helpFilterQuery = initialHelpFilter;

    const shortcutsOutlet = $(article, "[data-help-shortcuts-outlet]");
    if (shortcutsOutlet && shortcutsOutlet.children.length === 0) {
        const shortcuts = $.clone(shortcutsOutlet, "#command-shortcuts");
        the(shortcuts, "shortcut-mod", primaryModifierLabel());
    }
    const commandsOutlet = $(article, "[data-help-commands-outlet]");
    if (commandsOutlet && commandsOutlet.children.length === 0) {
        const list = $.clone(commandsOutlet, "#command-help");
        $.cloneEach(list, "#command-help-row", WEB_INTERACTIVE_COMMANDS, (item, spec) => {
            the(item, {
                "command-row-name": spec.name,
                "command-row-usage": spec.usage,
                "command-row-summary": spec.summary,
            });
        });
    }
    const helpFilterInput = $(article, "[data-help-filter]");
    if (helpFilterInput instanceof HTMLInputElement) {
        if (helpFilterQuery) helpFilterInput.value = helpFilterQuery;
        else if (helpFilterInput.value) helpFilterQuery = helpFilterInput.value;
    }

    function applyHelpFilter() {
        const helpPanel = $(article, '[data-settings-panel="help"]');
        if (!helpPanel) return;
        const needle = helpFilterQuery.trim().replace(/^\//u, "").toLowerCase();
        let visibleCount = 0;
        for (const item of $$(helpPanel, "[data-command-name]")) {
            if (!(item instanceof HTMLElement)) continue;
            const name = (item.getAttribute("data-command-name") ?? "").toLowerCase();
            const summary = (item.textContent ?? "").toLowerCase();
            const hide = needle !== "" && !name.includes(needle) && !summary.includes(needle);
            item.hidden = hide;
            if (!hide) visibleCount += 1;
        }
        const emptyEl = $(helpPanel, "[data-help-empty]");
        if (emptyEl instanceof HTMLElement) {
            emptyEl.hidden = visibleCount > 0 || needle === "";
        }
    }

    function syncAboutPanel() {
        const aboutPanel = $(article, "[data-about-section], #about");
        if (!(aboutPanel instanceof HTMLElement)) return;
        the(aboutPanel, "about-web-version", webVersion());
        const svc = serviceVersion();
        const svcTerm = $(aboutPanel, "[data-about-service-term]");
        const svcVal = $(aboutPanel, "[data-about-service-value]");
        if (svc !== null) {
            if (svcTerm instanceof HTMLElement) svcTerm.hidden = false;
            if (svcVal instanceof HTMLElement) svcVal.hidden = false;
            the(aboutPanel, "about-service-version", svc);
        }
        const customLinks = customAboutLinks();
        const factsDl = $(aboutPanel, "dl[data-about-facts]");
        if (customLinks !== null && factsDl instanceof HTMLElement && factsDl.dataset.linksHydrated !== "true") {
            factsDl.dataset.linksHydrated = "true";
            for (const old of $$(factsDl, "[data-about-link-term], [data-about-link-value]")) old.remove();
            for (const { label, url } of customLinks) {
                const dt = $.clone(factsDl, "#about-link-term");
                const dd = $.clone(factsDl, "#about-link-value");
                const isExternalHttp = /^https?:\/\//iu.test(url);
                const display = isExternalHttp
                    ? url.replace(/^https?:\/\//iu, "")
                    : url.replace(/^mailto:/iu, "");
                the(dt, "about-link-label", label);
                the(dd, {
                    "about-link-url": url,
                    "about-link-display": display,
                });
                const anchor = $(dd, "a");
                if (anchor instanceof HTMLAnchorElement && isExternalHttp) {
                    anchor.target = "_blank";
                    anchor.rel = "noopener noreferrer";
                }
            }
        }
    }

    applyHelpFilter();
    syncAboutPanel();
    const offSvc = onServiceVersion(() => { syncAboutPanel(); });

    const offFilter = on(article, "input", "[data-help-filter]", (_event, input) => {
        if (!(input instanceof HTMLInputElement)) return;
        helpFilterQuery = input.value;
        applyHelpFilter();
    });

    return {
        applyHelpFilter,
        syncAboutPanel,
        dispose() {
            offSvc();
            offFilter();
        },
    };
}
