import { isRecord } from "@plurnk/plurnk-contracts";

/** @typedef {(kind: string, params?: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>} Action */

/**
 * @typedef {{
 *   readonly key: string,
 *   readonly secret: boolean,
 *   readonly configured: boolean,
 *   readonly origin?: string,
 *   readonly source?: string,
 *   readonly value?: string,
 *   readonly editable: boolean,
 * }} ProviderCredentialKey
 * @typedef {{
 *   readonly provider: string,
 *   readonly providerName: string,
 *   readonly ready: boolean,
 *   readonly readiness: string,
 *   readonly requiredKeys: readonly string[],
 *   readonly credentialKeys: readonly ProviderCredentialKey[],
 *   readonly baseUrlKey?: ProviderCredentialKey,
 * }} ModelProviderSummary
 */

/** @param {unknown} raw @returns {{ readonly text: string, readonly requiredKeys: readonly string[] }} */
function parseProviderReadiness(raw) {
    if (typeof raw === "string") {
        return { text: raw.trim(), requiredKeys: [] };
    }
    if (!isRecord(raw)) {
        return { text: "", requiredKeys: [] };
    }
    if (raw.ready === true) {
        return { text: "Ready", requiredKeys: [] };
    }
    if (!Array.isArray(raw.causes) || raw.causes.length === 0) {
        return { text: "", requiredKeys: [] };
    }
    /** @type {string[]} */
    const parts = [];
    /** @type {Set<string>} */
    const requiredKeys = new Set();
    for (const cause of raw.causes) {
        if (!isRecord(cause)) continue;
        const alts = cause.alternatives;
        if (!Array.isArray(alts)) continue;
        /** @type {string[]} */
        const altTexts = [];
        for (const group of alts) {
            if (!Array.isArray(group)) continue;
            const names = group.filter((item) => typeof item === "string" && item.length > 0);
            if (names.length === 0) continue;
            for (const name of names) requiredKeys.add(name);
            altTexts.push(names.join(" + "));
        }
        if (altTexts.length > 0) parts.push(altTexts.join(" or "));
    }
    return {
        text: parts.length > 0 ? `Missing ${parts.join("; ")}` : "",
        requiredKeys: [...requiredKeys],
    };
}

/** @param {unknown} raw @returns {ProviderCredentialKey | null} */
function parseProviderKey(raw) {
    if (!isRecord(raw) || typeof raw.key !== "string" || raw.key.length === 0) return null;
    return {
        key: raw.key,
        secret: raw.secret === true,
        configured: raw.configured === true,
        ...(typeof raw.origin === "string" && raw.origin ? { origin: raw.origin } : {}),
        ...(typeof raw.source === "string" && raw.source ? { source: raw.source } : {}),
        ...(typeof raw.value === "string" ? { value: raw.value } : {}),
        editable: raw.editable !== false,
    };
}

/**
 * {§web-workspace-settings} List known model providers and their credential readiness without exposing secrets.
 * Returns `null` when the connected daemon does not yet expose `models.providers`.
 * @param {Action} call
 * @param {AbortSignal} [signal]
 * @param {{ readonly workspaceId?: number }} [options]
 * @returns {Promise<readonly ModelProviderSummary[] | null>}
 */
export async function listModelProviders(call, signal, options = {}) {
    let raw;
    try {
        const params = typeof options.workspaceId === "number" && options.workspaceId > 0
            ? { workspaceId: options.workspaceId }
            : {};
        raw = await call("models.providers", params, signal);
    } catch (error) {
        const status = Reflect.get(Object(error), "status");
        if (status === 404 || status === 400 || status === 501) return null;
        throw error;
    }
    if (!isRecord(raw) || !Array.isArray(raw.providers)) return null;
    /** @type {ModelProviderSummary[]} */
    const out = [];
    for (const entry of raw.providers) {
        if (!isRecord(entry) || typeof entry.provider !== "string" || entry.provider.length === 0) continue;
        const credentialKeys = Array.isArray(entry.credentialKeys)
            ? entry.credentialKeys.map(parseProviderKey).filter(/** @returns {v is ProviderCredentialKey} */ (v) => v !== null)
            : [];
        const baseUrlKey = parseProviderKey(entry.baseUrlKey) ?? undefined;
        const parsedReadiness = parseProviderReadiness(entry.readiness);
        out.push({
            provider: entry.provider,
            providerName: typeof entry.providerName === "string" && entry.providerName ? entry.providerName : entry.provider,
            ready: entry.ready === true,
            readiness: parsedReadiness.text,
            requiredKeys: parsedReadiness.requiredKeys,
            credentialKeys,
            ...(baseUrlKey === undefined ? {} : { baseUrlKey }),
        });
    }
    return out;
}

/** @param {Action} call @param {string} key @param {string} value @param {{ readonly secret?: boolean }} [options] */
export function setServiceConfig(call, key, value, options) {
    return call("service.config.set", {
        key,
        value,
        ...(typeof options?.secret === "boolean" ? { secret: options.secret } : {}),
    });
}

/** @param {Action} call @param {string} key */
export function unsetServiceConfig(call, key) {
    return call("service.config.unset", { key });
}

/** @param {Action} call @param {string} key @param {string} value @param {{ readonly secret?: boolean }} [options] */
export function setWorkspaceConfig(call, key, value, options) {
    return call("workspace.config.set", {
        key,
        value,
        ...(typeof options?.secret === "boolean" ? { secret: options.secret } : {}),
    });
}

/** @param {Action} call @param {string} key */
export function unsetWorkspaceConfig(call, key) {
    return call("workspace.config.unset", { key });
}

/** @param {Action} call @param {string} key @param {string} value */
export function setSessionConfig(call, key, value) {
    return call("session.config.set", { key, value });
}

/** @param {Action} call @param {string} key */
export function unsetSessionConfig(call, key) {
    return call("session.config.unset", { key });
}

/**
 * @typedef {{
 *   readonly key: string,
 *   readonly value: string,
 *   readonly secret: boolean,
 *   readonly origin: "default" | "host" | "service" | "workspace" | "session",
 *   readonly source: string,
 *   readonly editable: boolean,
 *   readonly shadows?: { readonly origin: string, readonly source: string, readonly value: string },
 * }} ConfigEntryView
 * @typedef {ReadonlyMap<string, ConfigEntryView> & { readonly allowlist: ReadonlySet<string> }} ConfigEntryMap
 */

/**
 * {§web-workspace-settings} List configuration entries for `service`, `workspace`, or `session` scope.
 * Returns `null` when the connected endpoint does not implement `*.config.list`.
 * @param {Action} call
 * @param {"service" | "workspace" | "session"} scope
 * @param {AbortSignal} [signal]
 * @returns {Promise<ConfigEntryMap | null>}
 */
export async function listConfigEntries(call, scope, signal) {
    let raw;
    try {
        raw = await call(`${scope}.config.list`, {}, signal);
    } catch (error) {
        const status = Reflect.get(Object(error), "status");
        if (status === 404 || status === 400 || status === 501) return null;
        throw error;
    }
    if (!isRecord(raw) || !Array.isArray(raw.entries)) return null;
    const allowlist = new Set(
        Array.isArray(raw.allowlist) ? raw.allowlist.filter(/** @returns {k is string} */ (k) => typeof k === "string" && k.length > 0) : [],
    );
    /** @type {Map<string, ConfigEntryView>} */
    const out = new Map();
    for (const e of raw.entries) {
        if (!isRecord(e) || typeof e.key !== "string" || e.key.length === 0) continue;
        const origin = e.origin === "host" || e.origin === "service" || e.origin === "workspace" || e.origin === "session"
            ? e.origin
            : "default";
        const rawShadows = isRecord(e.shadows) ? e.shadows : null;
        const shadows = rawShadows && typeof rawShadows.origin === "string" && typeof rawShadows.value === "string"
            ? {
                origin: rawShadows.origin,
                source: typeof rawShadows.source === "string" ? rawShadows.source : rawShadows.origin,
                value: rawShadows.value,
            }
            : undefined;
        out.set(e.key, {
            key: e.key,
            value: typeof e.value === "string" ? e.value : "",
            secret: e.secret === true,
            origin,
            source: typeof e.source === "string" ? e.source : origin,
            editable: e.editable !== false,
            ...(shadows === undefined ? {} : { shadows }),
        });
    }
    return Object.assign(out, { allowlist });
}

/**
 * Format concise provenance note for a scoped configuration entry.
 * @param {ConfigEntryView | undefined} entry
 * @param {"service" | "workspace" | "session"} scope
 * @returns {string}
 */
export function formatConfigOrigin(entry, scope) {
    if (!entry) return "";
    if (!entry.editable) {
        return entry.origin === "host" ? "Locked by host" : `Read-only (${entry.origin})`;
    }
    if (entry.origin === scope) {
        if (entry.shadows) {
            const shadowedVal = entry.shadows.value || "unset";
            return `Override (shadows ${entry.shadows.origin}: ${shadowedVal})`;
        }
        if (scope === "session") return "Session override";
        return scope === "workspace" ? "Workspace override" : "Service override";
    }
    if (entry.origin === "workspace") return `Inherited from Workspace (${entry.value || "unset"})`;
    if (entry.origin === "service") return `Inherited from Service (${entry.value || "unset"})`;
    if (entry.origin === "host") return `Inherited from Host (${entry.value || "unset"})`;
    return "Default";
}
