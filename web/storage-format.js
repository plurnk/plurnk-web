// {§web-workspace-settings} {§web-page-shell} Pure formatting and parsing helpers for daemon storage quota telemetry.

/** @typedef {"unlimited" | "normal" | "pressure" | "exceeded"} StorageQuotaState */

/**
 * @typedef {{
 *   readonly state: StorageQuotaState,
 *   readonly usedBytes: number,
 *   readonly quotaBytes: number | null,
 *   readonly percent: number | null,
 *   readonly reclaimableBytes: number,
 *   readonly workspaceId: number | null,
 * }} StorageSummary
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** @param {unknown} value @returns {value is StorageQuotaState} */
export const isStorageQuotaState = (value) =>
    value === "unlimited" || value === "normal" || value === "pressure" || value === "exceeded";

/**
 * Format a non-negative byte count in binary IEC units (`B`, `KiB`, `MiB`, `GiB`).
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
    const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    const gib = 1024 * 1024 * 1024;
    const mib = 1024 * 1024;
    const kib = 1024;
    if (safe >= gib) return `${(safe / gib).toFixed(1)} GiB`;
    if (safe >= mib) return `${(safe / mib).toFixed(1)} MiB`;
    if (safe >= kib) return `${(safe / kib).toFixed(1)} KiB`;
    return `${Math.round(safe)} B`;
}

/**
 * Normalize either a `ServiceStorageStatus` response or a `storage/changed` Watch event payload.
 * @param {unknown} raw
 * @returns {StorageSummary | null}
 */
export function parseStorageSummary(raw) {
    if (!isRecord(raw) || !isStorageQuotaState(raw.state) || typeof raw.usedBytes !== "number") {
        return null;
    }
    const quotaBytes = typeof raw.quotaBytes === "number" ? raw.quotaBytes : null;
    const percent = typeof raw.percent === "number" ? raw.percent : null;
    const reclaimableBytes = typeof raw.reclaimableBytes === "number" ? raw.reclaimableBytes : 0;
    const workspaceId = typeof raw.workspaceId === "number" ? raw.workspaceId : null;
    return Object.freeze({
        state: raw.state,
        usedBytes: raw.usedBytes,
        quotaBytes,
        percent,
        reclaimableBytes,
        workspaceId,
    });
}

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
 * Primary usage summary line (`48.2 MiB / 100.0 MiB (48%)` or `48.2 MiB (unlimited)`).
 * @param {StorageSummary} summary
 * @returns {string}
 */
export function formatStorageUsageLine(summary) {
    if (summary.quotaBytes === null) {
        return `${formatBytes(summary.usedBytes)} (unlimited)`;
    }
    const pct = summary.percent !== null ? ` (${summary.percent}%)` : "";
    return `${formatBytes(summary.usedBytes)} / ${formatBytes(summary.quotaBytes)}${pct}`;
}

/**
 * Physical storage breakdown line (`DB … · WAL … · State … · Files … [· Reclaimable …]`).
 * @param {unknown} raw
 * @returns {string}
 */
export function formatStorageBreakdownLine(raw) {
    if (!isRecord(raw)) return "";
    const breakdown = isRecord(raw.breakdown) ? raw.breakdown : null;
    /** @type {string[]} */
    const parts = [];
    if (breakdown !== null) {
        const dbB = typeof breakdown.databaseBytes === "number" ? breakdown.databaseBytes : 0;
        const freeB = typeof breakdown.freelistBytes === "number" ? breakdown.freelistBytes : 0;
        const walB = typeof breakdown.walBytes === "number" ? breakdown.walBytes : 0;
        const stateB = typeof breakdown.stateBytes === "number" ? breakdown.stateBytes : 0;
        const filesB = typeof breakdown.filesBytes === "number" ? breakdown.filesBytes : 0;
        parts.push(`DB ${formatBytes(dbB)}${freeB > 0 ? ` (+${formatBytes(freeB)} free)` : ""}`);
        parts.push(`WAL ${formatBytes(walB)}`);
        parts.push(`State ${formatBytes(stateB)}`);
        parts.push(`Files ${formatBytes(filesB)}`);
    }
    const reclaimable = typeof raw.reclaimableBytes === "number" ? raw.reclaimableBytes : 0;
    if (reclaimable > 0) {
        parts.push(`Reclaimable ${formatBytes(reclaimable)}`);
    }
    return parts.join(" · ");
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
 * Multi-line CLI/modal storage status report for `/storage`.
 * @param {unknown} raw
 * @returns {string}
 */
export function formatStorageReport(raw) {
    const summary = parseStorageSummary(raw);
    if (summary === null) return JSON.stringify(raw, null, 2);
    const lines = [`Storage: ${formatStorageUsageLine(summary)} [${summary.state}]`];
    const breakdownLine = formatStorageBreakdownLine(raw);
    if (breakdownLine) lines.push(breakdownLine);
    if (isRecord(raw) && Array.isArray(raw.workspaces) && raw.workspaces.length > 0) {
        lines.push("", "Workspaces:");
        for (const ws of raw.workspaces) {
            if (!isRecord(ws) || typeof ws.name !== "string" || typeof ws.totalBytes !== "number") continue;
            const quotaPart = typeof ws.quotaBytes === "number"
                ? ` / ${formatBytes(ws.quotaBytes)}${typeof ws.percent === "number" ? ` (${ws.percent}%)` : ""}`
                : "";
            const archivedPart = ws.archived === true ? " [archived]" : "";
            lines.push(`  ${ws.name}${archivedPart}: ${formatBytes(ws.totalBytes)}${quotaPart}`);
        }
    }
    if (summary.reclaimableBytes > 0) {
        lines.push("", `Run /storage reclaim to free up to ${formatBytes(summary.reclaimableBytes)}.`);
    }
    return lines.join("\n");
}
