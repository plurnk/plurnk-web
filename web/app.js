// {§web-document} One OTM boot; localStorage holds only plurnk_oidc_grant when OIDC is active.
import "./schema-validation.js";
import { $, on, the } from "on_the_money";
import { searchPath } from "../src/directory-addresses.js";
import initDialogs from "./dialogs.js";
import { isImeComposing } from "./ime.js";
import {
    authLogoutUrl,
    canAccessServiceSettings,
    daemonPolicy,
    daemonSurfaces,
    formatPageTitle,
    hasAnyChatPolicy,
    hasAnySearchPolicy,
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
import { applyUrlViewPreview, onAssumedScopeChange, syncRolePreviewChrome } from "./role-preview.js";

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
const viewRedirect = page !== "callback" ? applyUrlViewPreview() : null;
if (viewRedirect !== null) {
    navigateTo(viewRedirect);
}
const isRedirectingView = viewRedirect !== null;
const isArrivalHome = !isRedirectingView && page === "home" && location.pathname === "/" && isModuleDocument();
const isActiveAppView = !isRedirectingView && (page === "search"
    || page === "session"
    || page === "workspace"
    || page === "files"
    || page === "settings"
    || page === "callback"
    || isArrivalHome);

function syncSignOutControl() {
    const navList = $('header nav[aria-label="Main navigation"] > ul');
    if (!(navList instanceof HTMLUListElement)) return;
    const existing = $(navList, "[data-oidc-sign-out]");
    if (hasActiveOidcGrant() || (authLogoutUrl() !== null && page !== "callback")) {
        if (!existing) {
            $.clone(navList, "#oidc-sign-out-item");
        } else if (existing !== navList.lastElementChild) {
            navList.append(existing);
        }
    } else {
        existing?.remove();
    }
}

function syncModuleSurfaces(surfaces = daemonSurfaces()) {
    const navList = $('header nav[aria-label="Main navigation"] > ul');
    if (!(navList instanceof HTMLUListElement)) return;
    for (const old of navList.querySelectorAll("[data-module-surface]")) old.remove();
    if (page === "callback" || page === "error" || surfaces.length === 0) return;
    const anchor = $(navList, "[data-header-chat], [data-header-files], [data-header-settings], [data-oidc-sign-out]");
    for (const surface of surfaces) {
        const item = $.clone(navList, "#module-surface-item");
        if (!(item instanceof HTMLLIElement)) continue;
        item.dataset.moduleSurface = surface.id;
        the(item, {
            "surface-href": resolveSurfaceHref(surface.path),
            "surface-label": surface.label,
            "surface-glyph": surface.glyph ?? "🧩",
        });
        if (anchor instanceof HTMLElement) {
            navList.insertBefore(item, anchor);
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
        searchLink.hidden = !hasAnySearchPolicy(policy);
    }
    if (!hasAnyChatPolicy(policy)) {
        const chatItem = $("header [data-header-chat]");
        if (chatItem instanceof HTMLElement) chatItem.hidden = true;
    }
    if (filesOnly) {
        const settingsItem = $("header [data-header-settings]");
        if (settingsItem instanceof HTMLElement) settingsItem.hidden = true;
    } else if (page === "search" && !canAccessServiceSettings(policy) && !(main instanceof HTMLElement && main.dataset.workspaceName)) {
        const settingsItem = $("header [data-header-settings]");
        if (settingsItem instanceof HTMLElement) settingsItem.hidden = true;
    }
    if (page !== "callback" && page !== "error") {
        syncRolePreviewChrome();
    }
}

if (isActiveAppView) {
    syncPolicyChrome();
    syncSignOutControl();
    syncModuleSurfaces();
    onDaemonPolicy((policy) => {
        syncPolicyChrome(policy);
    });
    onAssumedScopeChange(() => {
        syncPolicyChrome();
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
        if (href && href.startsWith("/search")) return href;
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
    return searchPath({ workspace, session });
}

// {§web-page-shell} Global Ctrl/Cmd+K focuses Search when already on /search, or opens /search preserving active context.
on.target(window, "keydown", (rawEvent) => {
    if (!(rawEvent instanceof KeyboardEvent) || rawEvent.defaultPrevented || isImeComposing(rawEvent) || rawEvent.repeat) return;
    const modOnly = (rawEvent.metaKey !== rawEvent.ctrlKey) && !rawEvent.altKey && !rawEvent.shiftKey;
    if (!modOnly || (rawEvent.code !== "KeyK" && rawEvent.key.toLowerCase() !== "k")) return;
    if ($("dialog[open]") || !hasAnySearchPolicy()) return;
    const currentMain = $("#main");
    if (currentMain instanceof HTMLElement && the(currentMain, "page") === "search") {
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

if (isRedirectingView) {
    // Wait for navigation to the attenuated preview route.
} else if (main instanceof HTMLElement && isArrivalHome) {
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
} else if (main instanceof HTMLElement && page === "search") {
    const { default: observeSearchPage } = await import("./search-page.js");
    afterDocumentLoad(() => { void observeSearchPage(main); });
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
} else if (main instanceof HTMLElement && page === "files") {
    const filesArticle = $(main, "#workspace-files");
    if (filesArticle instanceof HTMLElement) {
        the(filesArticle, "ws-settings-loading", "true");
    }
    const { default: observeWorkspaceFilesPage } = await import("./files-page.js");
    afterDocumentLoad(() => { void observeWorkspaceFilesPage(main); });
} else if (main instanceof HTMLElement && page === "settings") {
    const settingsArticle = $(main, "#workspace-settings");
    if (settingsArticle instanceof HTMLElement) {
        the(settingsArticle, "ws-settings-loading", "true");
    }
    const { default: observeWorkspaceSettings } = await import("./workspace-settings.js");
    afterDocumentLoad(() => { void observeWorkspaceSettings(main); });
}
