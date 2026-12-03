// {§web-workspace-settings} {§web-companion-pane} Standalone Help & About controller so `/settings/help` and `?pane=help` load zero model-catalog code.
import { $, $$, on, the } from "on_the_money";
import { customAboutLinks, onServiceVersion, serviceVersion, webVersion } from "./endpoints.js";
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
        $.clone(commandsOutlet, "#command-help");
    }
    const helpFilterInput = $(article, "[data-help-filter]");
    if (helpFilterInput instanceof HTMLInputElement && helpFilterQuery) {
        helpFilterInput.value = helpFilterQuery;
    }

    function applyHelpFilter() {
        const helpPanel = $(article, '[data-settings-panel="help"]');
        if (!helpPanel) return;
        const needle = helpFilterQuery.trim().replace(/^\//u, "").toLowerCase();
        for (const item of $$(helpPanel, "[data-command-name]")) {
            if (!(item instanceof HTMLElement)) continue;
            const name = (item.getAttribute("data-command-name") ?? "").toLowerCase();
            const summary = (item.textContent ?? "").toLowerCase();
            item.hidden = needle !== "" && !name.includes(needle) && !summary.includes(needle);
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
        const desktopMatch = /\bplurnk-desktop\/([^\s;()]+)/iu.exec(globalThis.navigator?.userAgent ?? "");
        const desktopTerm = $(aboutPanel, "[data-about-desktop-term]");
        const desktopVal = $(aboutPanel, "[data-about-desktop-value]");
        if (desktopMatch?.[1]) {
            if (desktopTerm instanceof HTMLElement) desktopTerm.hidden = false;
            if (desktopVal instanceof HTMLElement) desktopVal.hidden = false;
            the(aboutPanel, "about-desktop-version", desktopMatch[1]);
        } else {
            if (desktopTerm instanceof HTMLElement) desktopTerm.hidden = true;
            if (desktopVal instanceof HTMLElement) desktopVal.hidden = true;
        }
        const customLinks = customAboutLinks();
        const factsDl = $(aboutPanel, "dl[data-about-facts]");
        if (customLinks !== null && factsDl instanceof HTMLElement && factsDl.dataset.linksHydrated !== "true") {
            factsDl.dataset.linksHydrated = "true";
            for (const old of $$(factsDl, "[data-about-link-term], [data-about-link-value]")) old.remove();
            for (const { label, url } of customLinks) {
                const dt = $.clone(factsDl, "#about-link-term");
                const dd = $.clone(factsDl, "#about-link-value");
                the(dt, "about-link-label", label);
                the(dd, {
                    "about-link-url": url,
                    "about-link-display": url.replace(/^https?:\/\//iu, ""),
                });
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
