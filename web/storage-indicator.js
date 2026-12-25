// {§web-page-shell} Quiet header storage badge shown strictly when storage is in pressure or exceeded state.
import { $, the } from "on_the_money";
import { canAccessServiceSettings, onDaemonPolicy, onDaemonSurfaces } from "./endpoints.js";
import { onOidcGrantChange } from "./oidc.js";
import { formatStorageIndicator, onStorageSummary, storageSummary } from "./storage-format.js";

/**
 * Mount the reactive quiet storage indicator inside `<header><nav aria-label="Main navigation"><ul>`.
 * Hidden completely when storage is `unlimited`, `normal`, or unavailable, and on `callback`/`error` documents.
 * @param {string | null} page
 */
export default function initStorageIndicator(page) {
    /** @param {import("./storage-format.js").StorageSummary | null} [summary] */
    const sync = (summary = storageSummary()) => {
        const navList = $('header nav[aria-label="Main navigation"] > ul');
        if (!(navList instanceof HTMLUListElement)) return;
        const existing = $(navList, "[data-storage-indicator]");
        if (page === "callback" || page === "error" || !canAccessServiceSettings()) {
            existing?.remove();
            return;
        }
        const projection = formatStorageIndicator(summary);
        if (!projection.visible) {
            existing?.remove();
            return;
        }
        const item = existing instanceof HTMLLIElement ? existing : $.clone(navList, "#storage-indicator-item");
        if (!(item instanceof HTMLLIElement)) return;
        the(item, {
            "storage-tone": projection.tone,
            "storage-label": projection.label,
            "storage-description": projection.description,
        });
        const anchor = $(navList, "[data-module-surface], [data-role-preview-item], [data-header-chat], [data-header-files], [data-header-settings], [data-oidc-sign-out]");
        if (anchor instanceof HTMLElement && item.nextElementSibling !== anchor) {
            navList.insertBefore(item, anchor);
        }
    };

    sync();
    const offStorage = onStorageSummary((summary) => { sync(summary); });
    const offPolicy = onDaemonPolicy(() => { sync(); });
    const offSurfaces = onDaemonSurfaces(() => { sync(); });
    const offGrant = onOidcGrantChange(() => { sync(); });
    return () => {
        offStorage();
        offPolicy();
        offSurfaces();
        offGrant();
    };
}
