import { ensureValidAccessToken } from "./oidc.js";
import { HEADER_ASSUME_SCOPE, readAssumedScope } from "./role-preview.js";

/**
 * {§web-oidc} {§web-configuration} Resolve `Authorization: Bearer <accessToken>` headers from the browser OIDC grant
 * plus tab-ephemeral `Plurnk-Assume-Scope` role-preview attenuation when active.
 * When `localStorage` holds no grant for `acpOrigin()` and no preview role is active, returns `{}` immediately with zero network preflight.
 * @param {AbortSignal} [signal]
 * @returns {Promise<Record<string, string>>}
 */
export default async function accessHeaders(signal) {
    signal?.throwIfAborted();
    const token = await ensureValidAccessToken(signal);
    signal?.throwIfAborted();
    const assumed = readAssumedScope();
    /** @type {Record<string, string>} */
    const headers = {};
    if (token !== null) {
        headers.Authorization = `Bearer ${token}`;
    }
    if (assumed !== null) {
        headers[HEADER_ASSUME_SCOPE] = assumed.scope;
    }
    return headers;
}
