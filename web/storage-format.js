// {§web-workspace-settings} {§web-page-shell} Browser-side storage quota badge/indicator projection
// delegating shared byte and status formatting to `@plurnk/plurnk-contracts`.

import {
    formatBytes,
    formatStorageBreakdownLine as formatContractsBreakdownLine,
    formatStorageStatusReport,
    formatStorageUsageLine,
    isStorageQuotaState,
    parseStorageSummary,
} from "@plurnk/plurnk-client-kit";

/** @typedef {import("@plurnk/plurnk-contracts").StorageQuotaState} StorageQuotaState */
/** @typedef {import("@plurnk/plurnk-client-kit").StorageSummary} StorageSummary */

export {
    formatBytes,
    formatStorageUsageLine,
    isStorageQuotaState,
    parseStorageSummary,
};

/**
 * Semantic badge tone (`data-badge`) for a storage quota state.
 * @param {StorageQuotaState} state
 * @returns {"muted" | "ok" | "warn" | "danger"}
 */
export function storageBadgeTone(state) {
    if (state === "exceeded") return "danger";
    if (state === "pressure") return "warn";
    if (state === "normal") return "ok";
    return "muted";
}

/**
 * Human-readable state label for badges.
 * @param {StorageQuotaState} state
 * @returns {string}
 */
export function storageStateLabel(state) {
    if (state === "exceeded") return "Full";
    if (state === "pressure") return "Low space";
    if (state === "normal") return "Normal";
    return "Unlimited";
}

/**
 * Domain storage breakdown line (`Files … · Extended … · Sessions … · Other … [· Reclaimable …]`).
 * @param {unknown} raw
 * @returns {string}
 */
export function formatStorageBreakdownLine(raw) {
    return formatContractsBreakdownLine(raw, { includeReclaimable: true });
}

/**
 * Quiet header indicator projection: visible strictly when `pressure` or `exceeded`, hidden otherwise.
 * @param {StorageSummary | null} summary
 * @returns {{ readonly visible: false } | { readonly visible: true, readonly tone: "warn" | "danger", readonly label: string, readonly description: string }}
 */
export function formatStorageIndicator(summary) {
    if (summary === null || (summary.state !== "pressure" && summary.state !== "exceeded")) {
        return { visible: false };
    }
    const tone = summary.state === "exceeded" ? "danger" : "warn";
    const label = summary.state === "exceeded"
        ? "Storage full"
        : summary.percent !== null
            ? `Storage ${summary.percent}%`
            : "Storage low";
    const description = `${label} — ${formatStorageUsageLine(summary)}`;
    return { visible: true, tone, label, description };
}

/**
 * Multi-line modal storage status report for `/storage`.
 * @param {unknown} raw
 * @returns {string}
 */
export function formatStorageReport(raw) {
    if (parseStorageSummary(raw) === null) return JSON.stringify(raw, null, 2);
    return formatStorageStatusReport(raw, {
        includeWorkspace: false,
        includeWorkspacesList: true,
        includeLargest: false,
    });
}

/** @type {StorageSummary | null} */
let cachedStorageSummary = null;
let cachedStorageSummaryKey = "";
/** @type {Set<(summary: StorageSummary | null) => void>} */
const storageSummaryListeners = new Set();

/**
 * {§web-page-shell} {§web-workspace-settings} Record daemon storage summary observed from `storage/changed` or `service.storage.status`.
 * @param {unknown} raw
 */
export function recordStorageSummary(raw) {
    const parsed = parseStorageSummary(raw);
    if (parsed === null) return;
    const key = JSON.stringify(parsed);
    if (key === cachedStorageSummaryKey) return;
    cachedStorageSummary = parsed;
    cachedStorageSummaryKey = key;
    for (const listener of storageSummaryListeners) listener(parsed);
}

/**
 * {§web-page-shell} {§web-workspace-settings} Read the most recently observed daemon storage summary, if any.
 * @returns {StorageSummary | null}
 */
export function storageSummary() {
    return cachedStorageSummary;
}

/**
 * @param {(summary: StorageSummary | null) => void} listener
 * @returns {() => void}
 */
export function onStorageSummary(listener) {
    storageSummaryListeners.add(listener);
    if (cachedStorageSummary !== null) listener(cachedStorageSummary);
    return () => { storageSummaryListeners.delete(listener); };
}
