import { executeAcpDelete } from "./acp-http.js";
import { toAcpWebSocketUrl } from "./acp-sdk.js";
import { abortReasonAsError, boundedFetch } from "./deadline.js";
import { buildWebSocketProtocols, withAssumeScopeQuery } from "./oidc.js";
import { extractRpcFailure, resolveAcpUrl } from "./session-transport.js";
import { isRecord } from "./session-translator.js";

const WS_AUTH_PROBE_TIMEOUT_MS = 5_000;

/** @typedef {import("./session-transport.js").SessionErrorPayload} SessionErrorPayload */
/** @typedef {import("./session-transport.js").LiveOutcome} LiveOutcome */

/**
 * {§web-session-input} Split inline `$<name>` references matching advertised `type: "skill"` commands into ACP `skill` content blocks.
 * @param {string} promptText
 * @param {readonly unknown[]} [availableCommands]
 * @returns {Array<{ type: "text", text: string } | { type: "skill", name: string }>}
 */
export function buildPromptBlocks(promptText, availableCommands = []) {
    const skillNames = new Set(
        availableCommands
            .filter((cmd) => isRecord(cmd) && cmd.type === "skill" && typeof cmd.name === "string" && cmd.name.length > 0)
            .map((cmd) => /** @type {string} */ (Reflect.get(Object(cmd), "name"))),
    );
    if (skillNames.size === 0 || !promptText.includes("$")) {
        return [{ type: "text", text: promptText }];
    }
    /** @type {Array<{ type: "text", text: string } | { type: "skill", name: string }>} */
    const blocks = [];
    let cursor = 0;
    const tokenPattern = /(?<=^|[\s([{,])\$([^\s,;:!?)\]}]+)/gu;
    for (const match of promptText.matchAll(tokenPattern)) {
        const rawBody = match[1] ?? "";
        const dollarIndex = match.index ?? 0;
        let candidate = rawBody;
        while (candidate.length > 0 && !skillNames.has(candidate) && candidate.endsWith(".")) {
            candidate = candidate.slice(0, -1);
        }
        if (!skillNames.has(candidate)) {
            continue;
        }
        if (dollarIndex > cursor) {
            blocks.push({ type: "text", text: promptText.slice(cursor, dollarIndex) });
        }
        blocks.push({ type: "skill", name: candidate });
        cursor = dollarIndex + 1 + candidate.length;
    }
    if (blocks.length === 0) {
        return [{ type: "text", text: promptText }];
    }
    if (cursor < promptText.length) {
        blocks.push({ type: "text", text: promptText.slice(cursor) });
    }
    return blocks;
}

/**
 * Build the WebSocket target URL and monitored browser `WebSocket` subclass for ACP v2 streams.
 * @param {{
 *   readonly baseUrl: string,
 *   readonly headers: Record<string, string>,
 *   readonly connSignal: AbortSignal,
 *   readonly getNotificationChain: () => Promise<void>,
 *   readonly getStreamProblem: () => SessionErrorPayload | undefined,
 *   readonly emitLiveOutcome: (outcome: LiveOutcome) => void,
 *   readonly onOpened: () => void,
 *   readonly onCancelRequest: () => void,
 * }} options
 */
export function buildMonitoredWebSocketConfig({
    baseUrl,
    headers,
    connSignal,
    getNotificationChain,
    getStreamProblem,
    emitLiveOutcome,
    onOpened,
    onCancelRequest,
}) {
    const authHeader = headers.Authorization ?? headers.authorization ?? "";
    const bearerMatch = /^Bearer\s+(\S+)$/iu.exec(authHeader.trim());
    const bearerToken = bearerMatch ? bearerMatch[1] : null;
    const wsHref = toAcpWebSocketUrl(withAssumeScopeQuery(resolveAcpUrl(baseUrl)));

    const MonitoredWebSocket = class extends globalThis.WebSocket {
        #closed = false;
        /** @type {(() => void) | null} */
        #closeOnOpen = null;

        /**
         * @param {string | URL} url
         * @param {string | string[]} [protocols]
         */
        constructor(url, protocols) {
            const baseList = Array.isArray(protocols) ? protocols : typeof protocols === "string" ? [protocols] : ["acp"];
            const resolvedProtocols = buildWebSocketProtocols(baseList.length > 0 ? baseList : ["acp"], bearerToken);
            super(url, resolvedProtocols);
            let opened = false;
            this.onopen = () => {
                if (this.#closed) {
                    const finish = this.#closeOnOpen;
                    this.#closeOnOpen = null;
                    finish?.();
                    return;
                }
                opened = true;
                onOpened();
            };
            /** @param {MessageEvent} event */
            this.onmessage = (event) => {
                if (this.#closed || typeof event.data !== "string" || !event.data.includes("$/cancel_request")) return;
                try {
                    const parsed = JSON.parse(event.data);
                    if (isRecord(parsed) && parsed.method === "$/cancel_request") {
                        onCancelRequest();
                    }
                } catch { /* ignore */ }
            };
            /** @param {CloseEvent} event */
            this.onclose = (event) => {
                if (this.#closed || connSignal.aborted) return;
                void getNotificationChain().then(() => {
                    if (this.#closed || connSignal.aborted) return;
                    const problem = getStreamProblem();
                    if (problem !== undefined) {
                        emitLiveOutcome({ stopReason: "error", error: problem });
                        return;
                    }
                    if (!opened || !event.wasClean || event.code !== 1000) {
                        emitLiveOutcome({
                            stopReason: "transport_error",
                            transportError: new Error(event.reason || "ACP WebSocket disconnected."),
                        });
                        return;
                    }
                    emitLiveOutcome({ stopReason: "eof" });
                });
            };
        }

        /**
         * Defer browser `.close()` until `"open"` when tearing down a `CONNECTING` socket so Chromium/WebKit
         * complete the local upgrade cleanly instead of logging a pre-establishment close warning.
         * @param {number} [code]
         * @param {string} [reason]
         */
        close(code, reason) {
            this.#closed = true;
            if (this.readyState === 0) {
                this.#closeOnOpen = () => {
                    try {
                        if (code === undefined) super.close();
                        else super.close(code, reason);
                    } catch { /* ignore */ }
                };
                return;
            }
            if (this.readyState === 1) {
                if (code === undefined) super.close();
                else super.close(code, reason);
            }
        }
    };

    return {
        href: wsHref,
        WebSocketClass: /** @type {any} */ (MonitoredWebSocket),
    };
}

/**
 * Probe HTTP `/acp` when a WebSocket handshake fails before opening so `401` challenges enter OIDC recovery.
 * @param {{
 *   readonly fetchImpl: typeof globalThis.fetch,
 *   readonly url: string,
 *   readonly headers: Record<string, string>,
 *   readonly protocolVersion: number,
 *   readonly clientInfo: { readonly name: string, readonly version: string },
 *   readonly signal: AbortSignal,
 * }} options
 */
export async function probeWebSocketAuthFailure({
    fetchImpl,
    url,
    headers,
    protocolVersion,
    clientInfo,
    signal,
}) {
    const resolvedUrl = resolveAcpUrl(url);
    /** @type {Awaited<ReturnType<typeof boundedFetch>> | undefined} */
    let fetched;
    try {
        fetched = await boundedFetch(
            resolvedUrl,
            {
                method: "POST",
                credentials: "same-origin",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 0,
                    method: "initialize",
                    params: { protocolVersion, info: clientInfo },
                }),
                cache: "no-store",
            },
            { fetchImpl, signals: [signal], openTimeoutMs: WS_AUTH_PROBE_TIMEOUT_MS },
        );
        const { response } = fetched;
        void response.body?.cancel().catch(() => {});
        if (response.status === 401) {
            throw Object.assign(new Error("Sign in required."), { status: 401 });
        }
        const connId = response.headers.get("acp-connection-id");
        if (response.ok && connId) {
            await executeAcpDelete(
                resolvedUrl,
                { headers: { ...headers, "acp-connection-id": connId } },
                { fetchImpl },
            );
        }
    } catch (probeError) {
        if (Reflect.get(Object(probeError), "status") === 401) {
            throw probeError;
        }
    } finally {
        fetched?.cleanup();
    }
}

/**
 * Dispatch an ACP management or session action on a connected `conn.agent` RPC client.
 * @param {{
 *   readonly request: (method: any, params: any) => Promise<unknown>,
 *   readonly notify: (method: any, params: any) => Promise<void>,
 * }} agentRpc
 * @param {{
 *   readonly session: {
 *     readonly new: unknown,
 *     readonly setConfigOption: unknown,
 *     readonly resume: unknown,
 *     readonly fork: unknown,
 *     readonly rewind: unknown,
 *     readonly options: unknown,
 *     readonly cancel: unknown,
 *     readonly list: unknown,
 *     readonly setTitle: unknown,
 *     readonly archive: unknown,
 *     readonly unarchive: unknown,
 *     readonly delete: unknown,
 *   },
 *   readonly providers: { readonly list: unknown },
 * }} agentMethods
 * @param {{
 *   readonly sessionId: string | null,
 *   readonly targetSessionId?: string,
 *   readonly actionKind: string,
 *   readonly actionParams: Record<string, unknown>,
 *   readonly workspace?: string,
 *   readonly workspaceId?: number,
 *   readonly projectRoot?: string,
 *   readonly resumeLinks?: boolean,
 * }} options
 * @returns {Promise<unknown>}
 */
export async function executeAgentAction(agentRpc, agentMethods, {
    sessionId,
    targetSessionId,
    actionKind,
    actionParams,
    workspace,
    workspaceId,
    projectRoot,
    resumeLinks = false,
}) {
    const explicitSessionId = targetSessionId !== undefined && targetSessionId !== ""
        ? targetSessionId
        : (typeof actionParams.sessionId === "string" && actionParams.sessionId ? actionParams.sessionId : (sessionId || ""));
    const resolvedTargetId = explicitSessionId || "session1";
    if (actionKind === "session/new") {
        const rawMeta = isRecord(actionParams._meta) ? actionParams._meta : undefined;
        const extraPlurnk = {
            ...(sessionId ? { session: sessionId } : {}),
            ...(workspace ? { workspace } : {}),
            ...(projectRoot !== undefined ? { projectRoot } : {}),
        };
        const mergedMeta = rawMeta
            ? (Object.keys(extraPlurnk).length > 0
                ? { ...rawMeta, plurnk: { ...(isRecord(rawMeta.plurnk) ? rawMeta.plurnk : {}), ...extraPlurnk } }
                : rawMeta)
            : (Object.keys(extraPlurnk).length > 0 ? { plurnk: extraPlurnk } : undefined);
        return await agentRpc.request(agentMethods.session.new, {
            cwd: typeof actionParams.cwd === "string" && actionParams.cwd ? actionParams.cwd : "/",
            ...(mergedMeta ? { _meta: mergedMeta } : {}),
        });
    }
    if (actionKind === "session/options") {
        return await agentRpc.request(agentMethods.session.options, {
            cwd: typeof actionParams.cwd === "string" && actionParams.cwd ? actionParams.cwd : "/",
            ...(explicitSessionId ? { sessionId: explicitSessionId } : {}),
            ...(typeof workspaceId === "number" ? { _meta: { plurnk: { workspaceId } } } : {}),
        });
    }
    if (actionKind === "session/set_config_option") {
        const configId = String(actionParams.configId ?? "");
        const extraMeta = workspace || projectRoot !== undefined
            ? {
                _meta: {
                    plurnk: {
                        ...(workspace ? { workspace } : {}),
                        ...(projectRoot !== undefined ? { projectRoot } : {}),
                    },
                },
            }
            : {};
        return await agentRpc.request(agentMethods.session.setConfigOption, {
            sessionId: resolvedTargetId,
            ...(typeof actionParams.value === "boolean"
                ? { type: "boolean", configId, value: actionParams.value }
                : { type: "id", configId, value: String(actionParams.value ?? "") }),
            ...extraMeta,
        });
    }
    if (actionKind === "session/resume") {
        const paramPlurnk = isRecord(actionParams._meta) && isRecord(actionParams._meta.plurnk)
            ? actionParams._meta.plurnk
            : {};
        return await agentRpc.request(agentMethods.session.resume, {
            sessionId: resolvedTargetId,
            cwd: "/",
            ...(resumeLinks ? { replayFrom: null, ...actionParams } : (actionParams.replayFrom !== undefined ? { replayFrom: actionParams.replayFrom } : {})),
            _meta: {
                plurnk: {
                    control: false,
                    ...(resumeLinks ? { reasoning: "link", bodies: "link" } : {}),
                    ...(workspace ? { workspace } : {}),
                    ...(projectRoot !== undefined ? { projectRoot } : {}),
                    ...paramPlurnk,
                },
            },
        });
    }
    if (actionKind === "session/fork") {
        return await agentRpc.request(agentMethods.session.fork, {
            sessionId: sessionId || resolvedTargetId,
            cwd: typeof actionParams.cwd === "string" && actionParams.cwd ? actionParams.cwd : "/",
            ...(typeof actionParams.cursorId === "string" && actionParams.cursorId ? { cursorId: actionParams.cursorId } : {}),
            ...(typeof actionParams.name === "string" && !resumeLinks ? { title: actionParams.name } : {}),
            _meta: {
                plurnk: {
                    ...(typeof actionParams.name === "string" && actionParams.name
                        ? { sessionName: actionParams.name, ...(!resumeLinks ? { name: actionParams.name } : {}) }
                        : {}),
                    ...(workspace ? { workspace } : {}),
                    ...(projectRoot !== undefined ? { projectRoot } : {}),
                },
            },
        });
    }
    if (actionKind === "session/rewind") {
        return await agentRpc.request(agentMethods.session.rewind, {
            sessionId: sessionId || resolvedTargetId,
            cursorId: String(actionParams.cursorId ?? ""),
        });
    }
    if (actionKind === "session/cancel") {
        await agentRpc.notify(agentMethods.session.cancel, {
            sessionId: resolvedTargetId,
            ...(typeof actionParams.reason === "string"
                ? { _meta: { plurnk: { reason: actionParams.reason } } }
                : {}),
        });
        return { cancelled: true };
    }
    if (actionKind === "session/list") {
        return await agentRpc.request(agentMethods.session.list, {
            ...(typeof actionParams.cwd === "string" && actionParams.cwd ? { cwd: actionParams.cwd } : {}),
            ...(actionParams.archived === "exclude" || actionParams.archived === "include" || actionParams.archived === "only"
                ? { archived: actionParams.archived }
                : {}),
            ...(isRecord(actionParams._meta) ? { _meta: actionParams._meta } : {}),
        });
    }
    if (actionKind === "session/set_title") {
        return await agentRpc.request(agentMethods.session.setTitle, {
            sessionId: resolvedTargetId,
            title: String(actionParams.title ?? ""),
        });
    }
    if (actionKind === "session/archive") {
        return await agentRpc.request(agentMethods.session.archive, { sessionId: resolvedTargetId });
    }
    if (actionKind === "session/unarchive") {
        return await agentRpc.request(agentMethods.session.unarchive, { sessionId: resolvedTargetId });
    }
    if (actionKind === "session/delete") {
        return await agentRpc.request(agentMethods.session.delete, { sessionId: resolvedTargetId });
    }
    if (actionKind === "providers/list") {
        const meta = isRecord(actionParams._meta)
            ? actionParams._meta
            : (typeof workspaceId === "number" && workspaceId > 0 ? { plurnk: { workspaceId } } : undefined);
        return await agentRpc.request(agentMethods.providers.list, meta ? { _meta: meta } : {});
    }
    return await agentRpc.request("_plurnk/action", {
        kind: actionKind,
        params: actionParams,
        ...(sessionId ? { sessionId } : {}),
        ...(typeof workspaceId === "number" ? { workspaceId } : {}),
        ...(workspace ? { workspace } : {}),
        ...(projectRoot !== undefined ? { projectRoot } : {}),
    });
}

/**
 * Normalize stream or JSON-RPC errors into subscriber `onError` notifications or rethrown transport/auth errors.
 * @param {unknown} error
 * @param {{
 *   readonly signal: AbortSignal,
 *   readonly drainNotifications: () => Promise<void>,
 *   readonly getStreamProblem: () => SessionErrorPayload | undefined,
 *   readonly takeStreamProblem: () => SessionErrorPayload | undefined,
 *   readonly closeConnection: () => void,
 *   readonly onError?: (payload: SessionErrorPayload) => void | Promise<void>,
 * }} hooks
 */
export async function normalizeSessionRunError(error, {
    signal,
    drainNotifications,
    getStreamProblem,
    takeStreamProblem,
    closeConnection,
    onError,
}) {
    if (signal.aborted && getStreamProblem() === undefined) {
        throw abortReasonAsError(signal);
    }
    await drainNotifications();
    if (signal.aborted && getStreamProblem() === undefined) {
        throw abortReasonAsError(signal);
    }
    if (getStreamProblem() === undefined && error instanceof Error && error.message === "ACP session SSE stream closed") {
        closeConnection();
        return { result: undefined, stopReason: "end_turn" };
    }
    const sp = takeStreamProblem();
    if (sp !== undefined) {
        if (sp.status === 401) {
            throw Object.assign(new Error(sp.message, { cause: sp.problem }), {
                status: 401,
                problem: sp.problem,
            });
        }
        if (sp.problem !== undefined) {
            await onError?.(sp);
            return { result: undefined, stopReason: "error" };
        }
        throw Object.assign(new Error(sp.message), { status: sp.status });
    }
    const { message, status, problem, terminal } = extractRpcFailure(error);
    if (status === 401) {
        throw Object.assign(new Error(message, { cause: problem }), { status: 401, problem });
    }
    if (problem !== undefined || terminal !== undefined) {
        await onError?.({ message, status, problem, terminal });
        return { result: undefined, stopReason: "error" };
    }
    if (!(error instanceof Error)) {
        throw new Error("ACP WebSocket connection failed.", { cause: error });
    }
    throw error;
}
