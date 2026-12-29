import { $, on, the } from "on_the_money";
import {
    coerceElicitationAnswer,
    extractCopyTarget,
    extractDirectMcpExpression,
    formatActorsResult,
    formatEntryFindResult,
    formatEntryReadResult,
    formatServiceUpdateReport,
    formatStage2ConfigResult,
    formatUsageStatusReport,
    formatVersionReport,
    parseActorsCommand,
    parseCopyArgs,
    parseFamilyCommand,
    parseFindCommand,
    parseReadCommand,
    parseStage2ConfigCommand,
    parseUsageArgs,
} from "@plurnk/plurnk-client-kit";
import { directoryPath, settingsPath } from "../src/directory-addresses.js";
import { isReplyOp } from "./conversation-prepare.js";
import describeFailure from "./failure.js";
import { authLogoutMethod, authLogoutUrl, serviceVersion, webVersion } from "./endpoints.js";
import { hasActiveOidcGrant, signOut } from "./oidc.js";
import downloadShareExport from "./share-download.js";
import { formatBytes, formatStorageReport, recordStorageSummary } from "./storage-format.js";
import {
    expandPromptCommand,
    extractOpenPaths,
    formatExecResults,
    formatFamilyResult,
    isCommand,
    isLocalExec,
    parseCommand,
    prepareComposerPrompt,
    resolvePromptCommand,
    selectGate,
} from "./session-command-parser.js";
import {
    FAMILY_COMMANDS,
    HELP_COMMANDS,
    SLASH_COMMAND_NAMES,
    acceptCommandSuggestion,
    computeCommandSuggestions,
    primaryModifierLabel,
} from "./session-command-suggestions.js";
import { modelLabel, sessionConfigOption, sessionEffort, sessionModel } from "./session-models.js";
import { allowOptionId, rejectOptionId } from "./session-review.js";
import { isRecord } from "./session-translator.js";

/** @typedef {import("./session-command-suggestions.js").SuggestionSources} SuggestionSources */
/** @typedef {import("./session-models.js").Action} Action */
/** @typedef {import("./session-agent.js").SessionGate} SessionGate */
/** @typedef {import("./session-agent.js").GateResolution} GateResolution */
/** @typedef {import("./session-translator.js").Message} Message */

/**
 * {§web-session-commands} Extract chronological delivered assistant reply Markdown bodies for `/copy [code [n]]`.
 * @param {readonly Message[] | undefined} messages
 * @returns {string[]}
 */
export function extractDeliveredReplies(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    /** @type {string[]} */
    const replies = [];
    for (const msg of messages) {
        if (!isRecord(msg)) continue;
        const plurnkMeta = isRecord(msg._meta) && isRecord(msg._meta.plurnk) ? msg._meta.plurnk : null;
        const op = plurnkMeta?.op;
        const isDelivered = isReplyOp(op) || msg.role === "assistant";
        if (!isDelivered) continue;
        let text = "";
        if (typeof msg.content === "string") {
            text = msg.content;
        } else if (Array.isArray(msg.content)) {
            text = msg.content
                .map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
                .filter((chunk) => chunk.length > 0)
                .join("\n");
        }
        if (plurnkMeta && plurnkMeta.data !== undefined && text.trim().length === 0) {
            text = `\`\`\`json\n${JSON.stringify(plurnkMeta.data, null, 2)}\n\`\`\``;
        }
        if (text.trim().length > 0) {
            replies.push(text);
        }
    }
    return replies;
}

export {
    SLASH_COMMAND_NAMES,
    acceptCommandSuggestion,
    computeCommandSuggestions,
    expandPromptCommand,
    extractOpenPaths,
    isCommand,
    isLocalExec,
    parseCommand,
    prepareComposerPrompt,
    primaryModifierLabel,
    resolvePromptCommand,
};

/**
 * Resolve a `/rewind <arg>` cursor token (`before:<L>/<T>/<S>`, `after:<L>/<T>/<S>`,
 * `<L>/<T>/<S>`, `log:///<L>/<T>/<S>[/<op>]`, or opaque cursor ID) against `state.cursors`.
 * @param {string} rawArg
 * @param {Record<string, unknown> | undefined} [cursors]
 * @returns {string}
 */
export function resolveRewindCursorId(rawArg, cursors) {
    const trimmed = rawArg.trim();
    if (!trimmed) return "";
    if (cursors && Object.hasOwn(cursors, trimmed)) return trimmed;
    if (trimmed.startsWith("before:") || trimmed.startsWith("after:")) return trimmed;
    const coordMatch = /^(?:log:\/\/\/)?([1-9]\d*\/\d+\/\d+)(?:\/[a-zA-Z0-9_.-]+)?$/u.exec(trimmed);
    const coord = coordMatch?.[1];
    if (coord) {
        const afterId = `after:${coord}`;
        const beforeId = `before:${coord}`;
        if (cursors) {
            const hasRewindCap = (/** @type {unknown} */ entry) =>
                isRecord(entry) && isRecord(entry.capabilities) && isRecord(entry.capabilities.rewind);
            if (Object.hasOwn(cursors, afterId) && hasRewindCap(cursors[afterId])) return afterId;
            if (Object.hasOwn(cursors, beforeId) && hasRewindCap(cursors[beforeId])) return beforeId;
            if (Object.hasOwn(cursors, afterId)) return afterId;
            if (Object.hasOwn(cursors, beforeId)) return beforeId;
            let fallbackMatch = "";
            for (const [id, entry] of Object.entries(cursors)) {
                const anchor = isRecord(entry) && isRecord(entry.anchor) ? entry.anchor : undefined;
                if (anchor && (anchor.toolCallId === coord || anchor.messageId === coord)) {
                    if (hasRewindCap(entry)) return id;
                    if (!fallbackMatch) fallbackMatch = id;
                }
            }
            if (fallbackMatch) return fallbackMatch;
        }
        return afterId;
    }
    if (cursors) {
        for (const [id, entry] of Object.entries(cursors)) {
            const anchor = isRecord(entry) && isRecord(entry.anchor) ? entry.anchor : undefined;
            if (anchor && (anchor.toolCallId === trimmed || anchor.messageId === trimmed)) {
                return id;
            }
        }
    }
    return trimmed;
}

/**
 * {§web-session-commands} Route inspection commands to canonical UI surfaces, mutations to `#session-feedback`, and multi-line CLI output to `#dialog-command-output`.
 * @param {Element} main
 * @param {{
 *   call: Action,
 *   toggleYolo: () => Promise<boolean>,
 *   stop: () => Promise<string>,
 *   getContext?: () => { workspaceName: string, sessionName: string },
 *   getMessages?: () => readonly Message[],
 *   getMcpServers?: () => readonly string[],
 *   getCursors?: () => Record<string, unknown> | undefined,
 *   getPendingGates?: () => readonly SessionGate[],
 *   resolveGate?: (resolution: GateResolution) => Promise<void> | void,
 *   navigate?: (path: string) => void,
 *   hasSession?: (name: string) => boolean,
 *   writeClipboard?: (text: string) => Promise<void>,
 * }} actions
 */
export default function sessionCommands(main, actions) {
    const ensureFeedback = () => {
        const existing = $(main, '[aria-label="Message feedback"]');
        if (existing instanceof HTMLElement) return existing;
        const cloned = $.clone(main, "#session-feedback");
        if (!(cloned instanceof HTMLElement)) throw new Error("Session feedback template is incomplete.");
        return cloned;
    };

    /** @type {HTMLDialogElement | null} */
    let outputDialog = null;
    const ensureOutputDialog = () => {
        if (outputDialog && outputDialog.isConnected) return outputDialog;
        const existing = $("#dialog-command-output");
        if (existing instanceof HTMLDialogElement) {
            outputDialog = existing;
            return outputDialog;
        }
        const cloned = $.clone(document.body, "#command-output-dialog");
        if (!(cloned instanceof HTMLDialogElement)) throw new Error("Command output dialog template is incomplete.");
        on(cloned, "click", "[data-dialog-close]", () => {
            if (cloned.open) cloned.close();
        });
        outputDialog = cloned;
        return cloned;
    };

    /**
     * @param {string} title
     * @param {string} literal
     * @param {string} [message]
     */
    const showOutputModal = (title, literal, message = "") => {
        const dialog = ensureOutputDialog();
        the(dialog, {
            "command-title": title,
            "command-message": message,
            "command-literal": literal,
        });
        if (!dialog.open) dialog.showModal();
    };

    /** @param {string} message */
    const showStatus = (message) => {
        const feedback = ensureFeedback();
        the(feedback, { "message-status": message, "command-error": "" });
    };

    /** @param {string} errorText */
    const showError = (errorText) => {
        const feedback = ensureFeedback();
        the(feedback, { "message-status": "", "command-error": errorText });
    };

    const readIdentity = () => {
        if (actions.getContext) return actions.getContext();
        const workspaceName = $("#workspace-tabs")?.getAttribute("data-workspace-name")?.trim()
            || $("#main")?.getAttribute("data-requested-workspace")?.trim()
            || "default";
        const sessionName = $("#session-status")?.getAttribute("data-session-name") || "session1";
        return { workspaceName, sessionName };
    };

    /**
     * @param {string} section
     * @param {Readonly<Record<string, string | null | undefined>>} [extra]
     * @param {"service" | "workspace" | "session"} [targetScope]
     */
    const navigateToSettings = (section, extra = undefined, targetScope = "session") => {
        const { workspaceName, sessionName } = readIdentity();
        const targetPath = targetScope === "service"
            ? settingsPath(section, { extra })
            : targetScope === "workspace"
                ? settingsPath(section, { workspace: workspaceName, extra })
                : settingsPath(section, { workspace: workspaceName, session: sessionName, extra });
        if (!targetPath) throw new Error(`Invalid settings address: ${section}.`);
        if (actions.navigate) {
            actions.navigate(targetPath);
        } else {
            location.assign(targetPath);
        }
    };

    /** @param {string} text @param {AbortSignal} signal */
    const execute = async (text, signal) => {
        /** @type {Action} */
        const call = (kind, params) => actions.call(kind, params, signal);
        const feedback = ensureFeedback();
        the(feedback, { "command-error": "" });
        try {
            signal.throwIfAborted();
            const mcpServers = actions.getMcpServers?.();
            const execOpts = mcpServers !== undefined ? { mcpServers } : undefined;
            if (isLocalExec(text, execOpts)) {
                const trimmed = text.trimStart();
                const stmt = trimmed.startsWith("!")
                    ? (() => {
                        const shellCmd = trimmed.slice(1).trimStart();
                        if (!shellCmd) throw new Error("Usage: ! <command>.");
                        return `plurnk.sh(${JSON.stringify({ command: shellCmd })})`;
                    })()
                    : (() => {
                        const extracted = extractDirectMcpExpression(text, execOpts);
                        if (extracted?.kind === "statement-empty") {
                            throw new Error("Usage: ```mcp\n<statement>\n```.");
                        }
                        return extracted?.kind === "statement" ? extracted.text : text.trim();
                    })();
                const res = await call("op.exec", { text: stmt });
                signal.throwIfAborted();
                const out = formatExecResults(res);
                if (out) {
                    const modalTitle = trimmed.includes("\n") ? "```mcp" : trimmed;
                    showOutputModal(modalTitle, out);
                } else {
                    showStatus("Completed.");
                }
                return true;
            }

            const { name, rest, args } = parseCommand(text);
            if (name === "help") {
                const selected = rest.replace(/^\//u, "");
                if (selected && !HELP_COMMANDS.has(selected)) throw new Error(`Unknown command ${rest}. Use /help.`);
                navigateToSettings("help", selected ? { cmd: selected } : undefined);
                return true;
            }
            if (name === "version") {
                showStatus(
                    formatVersionReport({
                        clientName: "@plurnk/plurnk-web",
                        clientVersion: webVersion(),
                        daemonVersion: serviceVersion(),
                    }),
                );
                return true;
            }
            if (name === "models") {
                navigateToSettings("models", rest ? { q: rest } : undefined);
                return true;
            }
            if (name === "yolo") {
                showStatus(`Approval policy: ${await actions.toggleYolo() ? "accept" : "review"}.`);
                return true;
            }
            if (name === "logout") {
                if (authLogoutUrl() !== null) {
                    signOut(actions.navigate && authLogoutMethod() === "GET"
                        ? { navigate: actions.navigate }
                        : {});
                    return true;
                }
                const hadGrant = hasActiveOidcGrant();
                signOut({ reload: false });
                if (hadGrant) {
                    if (actions.navigate) actions.navigate("/");
                    else location.assign("/");
                } else {
                    showStatus("No stored sign-in credentials.");
                }
                return true;
            }
            if (name === "stop") {
                showStatus(await actions.stop());
                return true;
            }
            if (FAMILY_COMMANDS.has(name)) {
                if (name === "schedule" && (args[0] === "inspect" || args[0] === "show")) {
                    const alias = (args[1] ?? "").trim();
                    if (!alias) throw new Error(`Usage: /schedule ${args[0]} <alias>.`);
                    const listed = await call("workspace.schedule.list", {});
                    signal.throwIfAborted();
                    const defs = isRecord(listed) && Array.isArray(listed.definitions) ? listed.definitions : [];
                    const found = defs.find((d) => isRecord(d) && d.alias === alias);
                    if (!isRecord(found)) throw new Error(`Schedule '${alias}' not found.`);
                    const detail = isRecord(found.detail) ? found.detail : {};
                    const def = isRecord(found.definition) ? found.definition : {};
                    const summaryParts = [
                        `${alias}`,
                        typeof detail.kind === "string" ? detail.kind : (Array.isArray(def.run) ? "run" : "prompt"),
                        typeof detail.status === "string" ? detail.status : (typeof found.state === "string" ? found.state : "open"),
                        typeof detail.rule === "string" ? detail.rule : (typeof def.rule === "string" ? def.rule : "manual"),
                    ];
                    showOutputModal(
                        text.trim(),
                        JSON.stringify({ alias, state: found.state, detail, definition: def }, null, 2),
                        summaryParts.join(" · "),
                    );
                    return true;
                }
                const parsed = parseFamilyCommand(name, args);
                if (parsed.sub === "list") {
                    const scopePrefix = parsed.scopePrefix === "service" || parsed.scopePrefix === "session"
                        ? parsed.scopePrefix
                        : "workspace";
                    navigateToSettings(name, undefined, scopePrefix);
                    return true;
                }
                let params = parsed.params;
                if (parsed.actionName === "workspace.mcp.oauth.begin" || parsed.actionName === "service.mcp.oauth.begin") {
                    const alias = typeof params.alias === "string" ? params.alias : "";
                    const listAction = parsed.actionName.startsWith("service.") ? "service.mcp.list" : "workspace.mcp.list";
                    const listed = await call(listAction, {});
                    if (isRecord(listed)) {
                        const defs = Array.isArray(listed.definitions) ? listed.definitions : [];
                        const entry = defs.find((d) => isRecord(d) && d.alias === alias);
                        const def = isRecord(entry) && isRecord(entry.definition) ? entry.definition : null;
                        const auth = def?.type === "streamable-http" && isRecord(def.authorization) ? def.authorization : null;
                        if (auth?.type === "oauth" && typeof auth.redirectUrl === "string" && auth.redirectUrl.length > 0) {
                            params = { ...params, redirectUrl: auth.redirectUrl };
                        }
                    }
                }
                const res = await call(parsed.actionName, params);
                signal.throwIfAborted();
                const formatted = formatFamilyResult(name, parsed, res);
                if (formatted.literal) {
                    showOutputModal(text.trim(), formatted.literal, formatted.message);
                } else {
                    showStatus(formatted.message);
                }
                return true;
            }
            if (name === "actors") {
                const parsed = parseActorsCommand(args);
                if (parsed.sub === "list" && parsed.params.includeInactive !== true) {
                    navigateToSettings("actors", undefined, "workspace");
                    return true;
                }
                const res = await call(parsed.actionName, parsed.params);
                signal.throwIfAborted();
                const formatted = formatActorsResult(parsed.sub, parsed.params, res);
                if (parsed.sub === "list" || formatted.includes("\n")) {
                    showOutputModal(text.trim(), formatted);
                } else {
                    showStatus(formatted);
                }
                return true;
            }
            if (name === "config") {
                const parsed = parseStage2ConfigCommand(args, { defaultScope: "workspace" });
                if (parsed.sub === "list" && parsed.exactKey === undefined && !parsed.query && !parsed.includeDefaults) {
                    navigateToSettings("env", undefined, parsed.scope);
                    return true;
                }
                const res = await call(parsed.actionName, parsed.params);
                signal.throwIfAborted();
                const formatted = formatStage2ConfigResult(parsed, res);
                if (parsed.sub === "set" || parsed.sub === "unset") {
                    showStatus(formatted);
                } else {
                    showOutputModal(text.trim(), formatted);
                }
                return true;
            }
            if (name === "read") {
                const parsed = parseReadCommand(args);
                const res = await call(parsed.actionName, parsed.params);
                signal.throwIfAborted();
                const formatted = formatEntryReadResult(res, parsed.channel);
                showOutputModal(text.trim(), formatted || "(empty)");
                return true;
            }
            if (name === "find") {
                const parsed = parseFindCommand(args);
                const res = await call(parsed.actionName, parsed.params);
                signal.throwIfAborted();
                const formatted = formatEntryFindResult(res);
                if (formatted === "find: none") {
                    showStatus(formatted);
                } else {
                    showOutputModal(text.trim(), formatted);
                }
                return true;
            }
            if (name === "model") {
                if (!args[0]) {
                    navigateToSettings("models");
                    return true;
                }
                const model = await sessionModel(call, args[0], args[1]);
                showStatus(`Model: ${modelLabel(model)}${model?.effort === undefined ? "" : ` (${model.effort})`}.`);
                return true;
            }
            if (name === "effort") {
                if (!args[0]) {
                    navigateToSettings("models");
                    return true;
                }
                const { effort, source, supported } = await sessionEffort(call, args[0]);
                showStatus(`Effort: ${effort ?? "Unavailable"} (${source}). Supported: ${supported.join(", ") || "None"}.`);
                return true;
            }
            if (name === "persona") {
                if (!args[0]) {
                    navigateToSettings("personas", undefined, "session");
                    return true;
                }
                const { currentValue, supported } = await sessionConfigOption(call, "persona", args[0]);
                showStatus(`Persona: ${currentValue || "none"}. Supported: ${supported.join(", ") || "none"}.`);
                return true;
            }
            if (name === "child") {
                if (!args[0]) {
                    navigateToSettings("models");
                    return true;
                }
                const { currentValue } = await sessionConfigOption(call, "child", args[0]);
                showStatus(`Child model: ${currentValue || "inherit"}.`);
                return true;
            }
            if (name === "mode") {
                if (!args[0]) {
                    navigateToSettings("sessions", undefined, "session");
                    return true;
                }
                const { currentValue } = await sessionConfigOption(call, "mode", args[0]);
                showStatus(`Approval policy: ${currentValue || "review"}.`);
                return true;
            }
            if (name === "update") {
                const res = await call("service.update", {});
                signal.throwIfAborted();
                const report = formatServiceUpdateReport(isRecord(res) ? res : {});
                showOutputModal("/update", report);
                return true;
            }
            if (name === "usage") {
                const parsed = parseUsageArgs(args);
                const res = await call("service.usage.status", { ...parsed });
                signal.throwIfAborted();
                showOutputModal(text.trim(), formatUsageStatusReport(res));
                return true;
            }
            if (name === "copy") {
                const parsed = parseCopyArgs(args);
                const replies = extractDeliveredReplies(actions.getMessages?.());
                const extracted = extractCopyTarget(replies, parsed);
                if (extracted === null) {
                    throw new Error(
                        parsed.mode === "code"
                            ? (parsed.index > 1
                                ? `No fenced code block #${parsed.index} found in delivered replies.`
                                : "No fenced code block found in delivered replies.")
                            : "No delivered assistant reply to copy.",
                    );
                }
                const writeClipboard = actions.writeClipboard
                    ?? (typeof navigator?.clipboard?.writeText === "function"
                        ? (/** @type {string} */ value) => navigator.clipboard.writeText(value)
                        : null);
                if (writeClipboard === null) {
                    throw new Error("Clipboard access is unavailable in this browser context.");
                }
                await writeClipboard(extracted.text);
                signal.throwIfAborted();
                if (extracted.kind === "code") {
                    const lineCount = extracted.text.split("\n").length;
                    const langPrefix = extracted.language ? `${extracted.language} ` : "";
                    showStatus(`Copied ${langPrefix}code block (${lineCount} ${lineCount === 1 ? "line" : "lines"}).`);
                } else {
                    showStatus(`Copied last reply (${extracted.text.length} chars).`);
                }
                return true;
            }
            if (name === "share") {
                if (!rest) {
                    const ctx = actions.getContext?.();
                    const saved = await downloadShareExport(
                        {
                            format: "digest-tar",
                            ...(ctx?.workspaceName ? { workspace: ctx.workspaceName } : {}),
                        },
                        signal,
                    );
                    showStatus(`Downloaded ${saved.filename} (${formatBytes(saved.sizeBytes)}, unredacted).`);
                    return true;
                }
                const res = await call("workspace.share", { folder: rest });
                const folder = isRecord(res) && typeof res.folder === "string" ? res.folder : rest;
                showStatus(`Shared digest: ${folder}.`);
                return true;
            }
            if (name === "storage") {
                const sub = (args[0] ?? "").toLowerCase();
                if (sub === "" || sub === "status") {
                    const res = await call("service.storage.status", { refresh: true });
                    signal.throwIfAborted();
                    recordStorageSummary(res);
                    showOutputModal("/storage", formatStorageReport(res));
                    return true;
                }
                if (sub === "reclaim") {
                    const res = await call("service.storage.reclaim", {});
                    signal.throwIfAborted();
                    if (isRecord(res) && isRecord(res.status)) {
                        recordStorageSummary(res.status);
                    }
                    const reclaimed = isRecord(res) && typeof res.reclaimedBytes === "number" ? res.reclaimedBytes : 0;
                    const after = isRecord(res) && typeof res.bytesAfter === "number" ? res.bytesAfter : 0;
                    const st = isRecord(res) && isRecord(res.status) && typeof res.status.state === "string" ? res.status.state : "unknown";
                    showStatus(`Reclaimed ${formatBytes(reclaimed)} (${formatBytes(after)} used, state: ${st}).`);
                    return true;
                }
                throw new Error("Usage: /storage [status|reclaim].");
            }
            if (name === "rewind") {
                const cursorId = resolveRewindCursorId(args[0] ?? "", actions.getCursors?.());
                await call("session/rewind", { cursorId });
                showStatus(`Rewound to ${cursorId}.`);
                return true;
            }
            if (name === "workspaces") {
                navigateToSettings("service", undefined, "service");
                return true;
            }
            if (name === "workspace" && !rest) {
                navigateToSettings("workspaces", undefined, "workspace");
                return true;
            }
            if (name === "workspace") {
                const targetPath = directoryPath({ kind: "workspace", workspace: rest });
                if (!targetPath) throw new Error(`Invalid workspace address: ${rest}.`);
                if (actions.navigate) actions.navigate(targetPath);
                else location.assign(targetPath);
                return true;
            }
            if (name === "rename") {
                const { workspaceName, sessionName } = readIdentity();
                const res = await call("workspace.rename", { from: workspaceName, name: rest });
                const nextName = isRecord(res) && typeof res.name === "string" ? res.name : rest;
                showStatus(`Workspace: ${nextName}.`);
                const targetPath = directoryPath({ kind: "session", workspace: nextName, session: sessionName });
                if (targetPath) actions.navigate?.(targetPath);
                return true;
            }
            if (name === "sessions") {
                navigateToSettings("workspaces", undefined, "workspace");
                return true;
            }
            if (name === "session" && !args[0]) {
                navigateToSettings("sessions", undefined, "session");
                return true;
            }
            if (name === "session") {
                const { workspaceName } = readIdentity();
                let exists = actions.hasSession?.(args[0]) === true;
                if (!exists && actions.hasSession !== undefined) {
                    const res = await call("workspace.sessions", {});
                    const items = isRecord(res) && Array.isArray(res.sessions) ? res.sessions : [];
                    exists = items.some((s) => isRecord(s) && s.name === args[0] && s.origin === "model" && !s.archivedAt);
                }
                if (!exists) {
                    await call("session/new", { _meta: { plurnk: { workspace: workspaceName, session: args[0] } } });
                }
                const targetPath = directoryPath({ kind: "session", workspace: workspaceName, session: args[0] });
                showStatus(`Session: ${args[0]}.`);
                if (targetPath) actions.navigate?.(targetPath);
                return true;
            }
            if (name === "title") {
                if (!rest) {
                    navigateToSettings("sessions", undefined, "session");
                    return true;
                }
                await call("session/set_title", { title: rest });
                showStatus(`Session title: ${rest}.`);
                return true;
            }
            if (name === "fork") {
                const { workspaceName } = readIdentity();
                const res = await call("session/fork", args[0] ? { name: args[0] } : {});
                const rawSessionId = isRecord(res) && typeof res.sessionId === "string" ? res.sessionId : "";
                const forkedName = rawSessionId.includes("#") ? (rawSessionId.split("#")[1] ?? "") : (args[0] ?? "");
                if (!forkedName) throw new Error("Fork response returned no session name.");
                showStatus(`Forked session: ${forkedName}.`);
                const targetPath = directoryPath({ kind: "session", workspace: workspaceName, session: forkedName });
                if (targetPath) actions.navigate?.(targetPath);
                return true;
            }
            if (name === "parent" || name === "enter" || name === "older" || name === "newer") {
                const { workspaceName, sessionName } = readIdentity();
                const res = await call("workspace.sessions", {});
                signal.throwIfAborted();
                const rawSessions = isRecord(res) && Array.isArray(res.sessions) ? res.sessions : [];
                const sessions = rawSessions.filter((s) => isRecord(s) && s.origin !== "maintenance" && s.origin !== "scratch");
                const current = sessions.find((s) => isRecord(s) && s.name === sessionName);
                const parentIdOf = (/** @type {unknown} */ s) => isRecord(s) && typeof s.parentSessionId === "number" ? s.parentSessionId : null;
                /** @type {string | null} */
                let targetName = null;
                if (name === "parent") {
                    const pid = parentIdOf(current);
                    const parent = pid !== null ? sessions.find((s) => isRecord(s) && s.id === pid) : undefined;
                    if (!isRecord(parent) || typeof parent.name !== "string") {
                        showStatus("(at the root: no parent)");
                        return true;
                    }
                    targetName = parent.name;
                } else if (name === "enter") {
                    const curId = isRecord(current) && typeof current.id === "number" ? current.id : null;
                    const children = curId !== null ? sessions.filter((s) => parentIdOf(s) === curId) : [];
                    const newest = children.at(-1);
                    if (!isRecord(newest) || typeof newest.name !== "string") {
                        showStatus("(no children)");
                        return true;
                    }
                    targetName = newest.name;
                } else {
                    const pid = parentIdOf(current);
                    const siblings = sessions.filter((s) => parentIdOf(s) === pid);
                    if (siblings.length <= 1) {
                        showStatus("(no siblings)");
                        return true;
                    }
                    const idx = siblings.findIndex((s) => isRecord(s) && s.name === sessionName);
                    const nextIdx = name === "older"
                        ? (idx - 1 + siblings.length) % siblings.length
                        : (idx + 1) % siblings.length;
                    const chosen = siblings[nextIdx];
                    if (isRecord(chosen) && typeof chosen.name === "string") targetName = chosen.name;
                }
                if (targetName) {
                    showStatus(`Session: ${targetName}.`);
                    const targetPath = directoryPath({ kind: "session", workspace: workspaceName, session: targetName });
                    if (targetPath) actions.navigate?.(targetPath);
                }
                return true;
            }
            if (name === "loops" || name === "loop") {
                const reqSeq = name === "loop" && args[0] ? Number.parseInt(args[0], 10) : undefined;
                const res = await call("session.loops", reqSeq !== undefined ? { loopSeq: reqSeq } : {});
                signal.throwIfAborted();
                const items = (isRecord(res) && Array.isArray(res.items) ? res.items : [])
                    .filter(isRecord)
                    .toSorted((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0));
                if (items.length === 0) {
                    showStatus("(no loops yet)");
                    return true;
                }
                if (name === "loops") {
                    const lines = items.map((l) => {
                        const seq = String(l.sequence ?? "");
                        const rawOpening = typeof l.opening === "string" ? l.opening : "";
                        const firstLine = rawOpening.split(/\r?\n/u).map((s) => s.trim()).find(Boolean) ?? "";
                        const withEllipsis = l.continued === true && firstLine && !firstLine.endsWith("…")
                            ? `${firstLine}…`
                            : firstLine;
                        const clipped = withEllipsis.length > 160 ? `${withEllipsis.slice(0, 160)}…` : withEllipsis;
                        return `${seq}: ${clipped}`;
                    });
                    showOutputModal("/loops", lines.join("\n"));
                    return true;
                }
                const targetSeq = reqSeq ?? Number(items.at(-1)?.sequence ?? 1);
                const targetLoop = items.find((i) => Number(i.sequence) === targetSeq);
                if (!targetLoop) {
                    showStatus(`(no loop ${targetSeq}; /loops lists them)`);
                    return true;
                }
                const detail = reqSeq !== undefined ? res : await call("session.loops", { loopSeq: targetSeq });
                const updates = isRecord(detail) && Array.isArray(detail.updates) ? detail.updates : [];
                const lines = [`── loop ${targetSeq} ──`];
                if (typeof targetLoop.opening === "string" && targetLoop.opening) {
                    const suffix = targetLoop.continued === true && !targetLoop.opening.endsWith("…") ? "…" : "";
                    lines.push(`> ${targetLoop.opening}${suffix}`);
                }
                for (const u of updates) {
                    if (!isRecord(u)) continue;
                    if (u.sessionUpdate === "tool_call_update" && typeof u.title === "string") {
                        lines.push(u.title);
                    } else if (u.sessionUpdate === "agent_message" && Array.isArray(u.content)) {
                        const msgText = u.content
                            .map((c) => isRecord(c) && typeof c.text === "string" ? c.text : "")
                            .join("");
                        if (msgText) lines.push(msgText);
                    }
                }
                showOutputModal(`/loop ${targetSeq}`, lines.join("\n"));
                return true;
            }
            if (name === "review") {
                const gates = actions.getPendingGates?.() ?? [];
                if (gates.length === 0) {
                    showStatus("review: none");
                } else {
                    const lines = gates.map((g) => {
                        if (g.method === "session/request_permission") {
                            const facts = g._meta?.plurnk?.proposal;
                            const label = facts ? `${facts.session} ${facts.op}` : "permission";
                            return `@${g.id}  permission  ${label}`;
                        }
                        return `@${g.id}  elicitation  ${g.message ?? "input required"}`;
                    });
                    showOutputModal("/review", lines.join("\n"));
                }
                return true;
            }
            if (name === "accept" || name === "approve" || name === "reject" || name === "cancel" || name === "edit" || name === "answer") {
                if (!actions.resolveGate) throw new Error("Gate resolution is unavailable outside an active session.");
                const gates = actions.getPendingGates?.() ?? [];
                const hasExplicitId = args[0]?.startsWith("@") === true;
                const gate = selectGate(gates, hasExplicitId ? args[0] : undefined, name);
                if (name === "edit") {
                    if (gate.method !== "session/request_permission") {
                        throw new Error(`Gate @${gate.id} is not a permission proposal.`);
                    }
                    const bodyMatch = hasExplicitId
                        ? /^\/\S+\s+\S+(?:\r?\n|[ \t])([\s\S]*)$/u.exec(text.trim())
                        : /^\/\S+(?:\r?\n|[ \t])([\s\S]*)$/u.exec(text.trim());
                    const editedBody = bodyMatch?.[1] ?? "";
                    if (!editedBody) throw new Error("Usage: /edit [@id] <body...>.");
                    await actions.resolveGate({
                        id: gate.id,
                        method: "session/request_permission",
                        response: {
                            outcome: { outcome: "selected", optionId: allowOptionId(gate) },
                            _meta: { plurnk: { body: editedBody } },
                        },
                    });
                    showStatus(`Submitted edited proposal @${gate.id}.`);
                } else if (name === "answer") {
                    if (gate.method !== "elicitation/create") {
                        throw new Error(`Gate @${gate.id} is not an elicitation request.`);
                    }
                    const payloadMatch = hasExplicitId
                        ? /^\/\S+\s+\S+(?:\r?\n|[ \t])([\s\S]*)$/u.exec(text.trim())
                        : /^\/\S+(?:\r?\n|[ \t])([\s\S]*)$/u.exec(text.trim());
                    const rawPayload = (payloadMatch?.[1] ?? "").trim();
                    const content = coerceElicitationAnswer(rawPayload, gate.requestedSchema);
                    await actions.resolveGate({
                        id: gate.id,
                        method: "elicitation/create",
                        response: { action: "accept", content },
                    });
                    showStatus(`Submitted answer for @${gate.id}.`);
                } else if (name === "cancel") {
                    await actions.resolveGate(gate.method === "session/request_permission"
                        ? { id: gate.id, method: "session/request_permission", response: { outcome: { outcome: "cancelled" } } }
                        : { id: gate.id, method: "elicitation/create", response: { action: "cancel" } });
                    showStatus(`Cancelled @${gate.id}.`);
                } else if (name === "reject") {
                    await actions.resolveGate(gate.method === "session/request_permission"
                        ? { id: gate.id, method: "session/request_permission", response: { outcome: { outcome: "selected", optionId: rejectOptionId(gate) } } }
                        : { id: gate.id, method: "elicitation/create", response: { action: "decline" } });
                    showStatus(`Rejected @${gate.id}.`);
                } else {
                    await actions.resolveGate(gate.method === "session/request_permission"
                        ? { id: gate.id, method: "session/request_permission", response: { outcome: { outcome: "selected", optionId: allowOptionId(gate) } } }
                        : { id: gate.id, method: "elicitation/create", response: { action: "accept" } });
                    showStatus(`Accepted @${gate.id}.`);
                }
                return true;
            }
            return true;
        } catch (error) {
            const { message, recovery } = await describeFailure(error);
            showError(signal.aborted ? "Response not confirmed." : [message, recovery].filter(Boolean).join(" "));
            return false;
        }
    };

    const dismissAll = () => {
        if (outputDialog?.open) {
            outputDialog.close();
            return true;
        }
        const feedback = $(main, '[aria-label="Message feedback"]');
        if (feedback instanceof HTMLElement) {
            const curStatus = the(feedback, "message-status") ?? "";
            const curError = the(feedback, "command-error") ?? "";
            if ((curStatus && curStatus !== "Sending…") || curError) {
                the(feedback, { "message-status": "", "command-error": "" });
                return true;
            }
        }
        return false;
    };

    const showHelp = () => {
        navigateToSettings("help");
        return true;
    };

    return Object.assign(execute, { dismissAll, showHelp });
}
