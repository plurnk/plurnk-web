// {§web-document} One OTM boot; localStorage holds only plurnk_oidc_grant when OIDC is active.
import { $, on, the } from "on_the_money";
import { settingsPath } from "../src/directory-addresses.js";
import initDialogs from "./dialogs.js";
import {
    authLogoutUrl,
    daemonPolicy,
    daemonSurfaces,
    formatPageTitle,
    isFilesOnlyPolicy,
    isModuleDocument,
    onDaemonPolicy,
    onDaemonSurfaces,
    resolveSurfaceHref,
} from "./endpoints.js";
import { navigateTo } from "./page-lifetime.js";
import {
    completeOidcCallback,
    hasActiveOidcGrant,
    onOidcGrantChange,
    recoverFromUnauthorized,
    signOut,
} from "./oidc.js";

await the.boot({
    locale: "en",
    defaultLocale: "en",
    persistKeys: [],
});

initDialogs();

on(document.body, "click", '[data-action="sign-out"]', () => {
    signOut();
});

on(document.body, "click", '[data-action="sign-in"]', (_event, target) => {
    const returnTo = target instanceof HTMLElement
        ? (target.getAttribute("data-return-path") || undefined)
        : undefined;
    void recoverFromUnauthorized({ returnTo, redirectOnDiscovery: true });
});

const main = $("#main");
const page = main ? the(main, "page") : null;
const isArrivalHome = page === "home" && location.pathname === "/" && isModuleDocument();
const isActiveAppView = page === "session"
    || page === "workspace"
    || page === "settings"
    || page === "callback"
    || isArrivalHome;

function syncSignOutControl() {
    const navList = $('header nav[aria-label="Main navigation"] > ul');
    if (!(navList instanceof HTMLUListElement)) return;
    const existing = $(navList, "[data-oidc-sign-out]");
    if (hasActiveOidcGrant() || (authLogoutUrl() !== null && page !== "callback")) {
        if (!existing) $.clone(navList, "#oidc-sign-out-item");
    } else {
        existing?.remove();
    }
}

function syncModuleSurfaces(surfaces = daemonSurfaces()) {
    const navList = $('header nav[aria-label="Main navigation"] > ul');
    if (!(navList instanceof HTMLUListElement)) return;
    for (const old of navList.querySelectorAll("[data-module-surface]")) old.remove();
    if (page === "callback" || page === "error" || surfaces.length === 0) return;
    const signOutItem = $(navList, "[data-oidc-sign-out]");
    for (const surface of surfaces) {
        const item = $.clone(navList, "#module-surface-item");
        if (!(item instanceof HTMLLIElement)) continue;
        item.dataset.moduleSurface = surface.id;
        the(item, {
            "surface-href": resolveSurfaceHref(surface.path),
            "surface-label": surface.label,
            "surface-glyph": surface.glyph ?? "🧩",
        });
        if (signOutItem instanceof HTMLElement) {
            navList.insertBefore(item, signOutItem);
        }
    }
}

function syncPolicyChrome(policy = daemonPolicy()) {
    const filesOnly = isFilesOnlyPolicy(policy);
    if (filesOnly) {
        document.body.dataset.policyMode = "files-only";
    } else {
        delete document.body.dataset.policyMode;
    }
    const searchLink = $('header a[data-nav="search"]');
    if (searchLink instanceof HTMLElement) {
        searchLink.hidden = filesOnly;
    }
}

if (isActiveAppView) {
    syncPolicyChrome();
    syncSignOutControl();
    syncModuleSurfaces();
    onDaemonPolicy((policy) => {
        syncPolicyChrome(policy);
    });
    onOidcGrantChange(() => {
        syncSignOutControl();
        syncModuleSurfaces();
    });
    onDaemonSurfaces((surfaces) => {
        syncModuleSurfaces(surfaces);
    });
}

/** @returns {string} */
function resolveSearchHref() {
    const searchLink = $('header a[data-nav="search"]');
    if (searchLink instanceof HTMLAnchorElement) {
        const href = searchLink.getAttribute("href");
        if (href && href.startsWith("/settings/search")) return href;
    }
    const tabs = $("#workspace-tabs");
    const status = $("#session-status");
    const currentMain = $("#main");
    const workspace = (tabs instanceof HTMLElement ? tabs.dataset.workspaceName : "")
        || (currentMain instanceof HTMLElement ? (currentMain.dataset.workspaceName || currentMain.dataset.requestedWorkspace || "") : "")
        || null;
    const session = (status instanceof HTMLElement ? status.dataset.sessionName : "")
        || (currentMain instanceof HTMLElement ? (currentMain.dataset.sessionName || "") : "")
        || null;
    return settingsPath("search", { workspace, session }) ?? "/settings/search";
}

// {§web-page-shell} Global Ctrl/Cmd+K focuses Search when already on /settings/search, or opens /settings/search preserving active context.
on.target(window, "keydown", (rawEvent) => {
    if (!(rawEvent instanceof KeyboardEvent) || rawEvent.defaultPrevented || rawEvent.isComposing || rawEvent.repeat) return;
    const modOnly = (rawEvent.metaKey !== rawEvent.ctrlKey) && !rawEvent.altKey && !rawEvent.shiftKey;
    if (!modOnly || (rawEvent.code !== "KeyK" && rawEvent.key.toLowerCase() !== "k")) return;
    if ($("dialog[open]") || isFilesOnlyPolicy()) return;
    const currentMain = $("#main");
    if (currentMain instanceof HTMLElement
        && the(currentMain, "page") === "settings"
        && currentMain.dataset.settingsSection === "search") {
        const input = $(currentMain, "input[data-overview-search]");
        if (input instanceof HTMLInputElement) {
            rawEvent.preventDefault();
            input.focus();
            input.select();
        }
        return;
    }
    rawEvent.preventDefault();
    navigateTo(resolveSearchHref());
});

/** @param {() => void} start */
function afterDocumentLoad(start) {
    if (document.readyState === "complete") {
        start();
        return;
    }
    on.target(window, "load", () => { start(); }, { once: true });
}

if (isActiveAppView && page !== "callback") {
    afterDocumentLoad(() => {
        void import("./storage-indicator.js").then(({ default: initStorageIndicator }) => {
            initStorageIndicator(page);
        });
    });
}

if (main instanceof HTMLElement && isArrivalHome) {
    const { default: resolveArrival } = await import("./arrival.js");
    await resolveArrival(main);
} else if (main instanceof HTMLElement && page === "callback") {
    const callbackCard = $(main, "#auth-callback");
    const result = await completeOidcCallback();
    if (!result.ok && callbackCard instanceof HTMLElement) {
        the("page-title", formatPageTitle("Sign-in failed"));
        the(callbackCard, {
            "callback-title": "⚠️ Sign-in failed",
            "callback-message": result.message,
        });
        const footer = $(callbackCard, "[data-callback-footer]");
        if (footer instanceof HTMLElement) footer.hidden = false;
    }
} else if (page === "session" || page === "workspace") {
    const status = $("#session-status");
    const tabs = $("#workspace-tabs");
    if (status instanceof HTMLElement) {
        const { default: observeSession } = await import("./session.js");
        afterDocumentLoad(() => { observeSession(status); });
    } else if (tabs instanceof HTMLElement) {
        const { default: observeWorkspaceWorkbench } = await import("./workspace-workbench.js");
        afterDocumentLoad(() => { void observeWorkspaceWorkbench(tabs); });
    }
} else if (main instanceof HTMLElement && page === "settings") {
    const queryParams = new URLSearchParams(location.search);
    const activeSection = $(main, "#workspace-settings")?.getAttribute("data-active-section") || main.dataset.settingsSection || "search";
    const tracksInitialLoad = !(activeSection === "search" && (queryParams.get("workspace") ?? main.dataset.workspaceName ?? "") === "");
    const settingsArticle = $(main, "#workspace-settings");
    if (tracksInitialLoad && settingsArticle instanceof HTMLElement) {
        the(settingsArticle, "ws-settings-loading", "true");
    }
    const { default: observeWorkspaceSettings } = await import("./workspace-settings.js");
    afterDocumentLoad(() => { void observeWorkspaceSettings(main); });
}
