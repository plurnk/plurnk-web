import {
    classifyComposerInput,
    expandLearnCommand,
    extractDirectMcpExpression,
    extractOpenPaths as extractClientKitOpenPaths,
    selectPendingGate,
    tokenizeSlashArgs,
} from "@plurnk/plurnk-client-kit";
import { formatProblemRecord } from "./failure.js";
import { COMMANDS, FAMILY_COMMANDS } from "./session-command-suggestions.js";
import { isRecord } from "./session-translator.js";

/** @typedef {import("./session-agent.js").SessionGate} SessionGate */

const SHELL_TOKENIZED_COMMANDS = new Set([...FAMILY_COMMANDS, "actors", "config", "read", "find", "usage"]);

/**
 * @param {string} text
 * @param {{ readonly mcpServers?: ReadonlySet<string> | readonly string[] }} [options]
 * @returns {boolean}
 */
export function isLocalExec(text, options) {
    const trimmed = text.trimStart();
    if (trimmed === ":" || /^:[ \t\r\n]/u.test(trimmed)) return false;
    if (trimmed.startsWith("!!")) return false;
    return trimmed.startsWith("!") || extractDirectMcpExpression(text, options) !== null;
}

/**
 * {§web-session-input} Extract relative workspace `@<path>` tokens without `..` traversal.
 * @param {string} promptText
 * @param {string | null | undefined} projectRoot
 * @returns {string[]}
 */
export function extractOpenPaths(promptText, projectRoot) {
    return extractClientKitOpenPaths(promptText, projectRoot === undefined ? "." : projectRoot);
}

/**
 * {§web-session-commands} Expand `/learn` into a structured skill-authoring prompt.
 * @param {string} text
 * @param {{ readonly projectRoot?: string | null }} [options]
 * @returns {import("@plurnk/plurnk-client-kit").LearnCommandExpansion | null}
 */
export function resolvePromptCommand(text, options) {
    return expandLearnCommand(text, options);
}

/**
 * @param {string} text
 * @param {{ readonly projectRoot?: string | null }} [options]
 */
export function expandPromptCommand(text, options) {
    const resolved = resolvePromptCommand(text, options);
    return resolved?.ok === true ? resolved.prompt : text;
}

/**
 * {§web-session-input} Prepare composer prompt text (`: ` escape, `!! ` shell turn, `/learn`, `? ` forced review, `@path` openPaths).
 * @param {string} rawText
 * @param {{ readonly projectRoot?: string | null }} [options]
 * @returns {{ readonly ok: true, readonly prompt: string, readonly shellCommand?: string, readonly forceReview: boolean, readonly openPaths: readonly string[] } | { readonly ok: false, readonly error: string }}
 */
export function prepareComposerPrompt(rawText, options) {
    const classified = classifyComposerInput(rawText);
    if (classified.kind === "literal-empty") {
        return { ok: false, error: "Usage: : <message>" };
    }
    if (classified.kind === "literal") {
        return { ok: true, prompt: classified.text, forceReview: false, openPaths: extractOpenPaths(classified.text, options?.projectRoot) };
    }
    if (classified.kind === "shell-turn-empty") {
        return { ok: false, error: "Usage: !! <command>" };
    }
    if (classified.kind === "shell-turn") {
        return { ok: true, prompt: rawText, shellCommand: classified.command, forceReview: false, openPaths: [] };
    }
    const learn = resolvePromptCommand(rawText, options);
    if (learn !== null) {
        if ("error" in learn) return { ok: false, error: learn.error };
        return { ok: true, prompt: learn.prompt, forceReview: false, openPaths: [] };
    }
    if (classified.kind === "help") {
        return { ok: false, error: "Usage: ? <message>" };
    }
    if (classified.kind === "review") {
        return { ok: true, prompt: classified.text, forceReview: true, openPaths: extractOpenPaths(classified.text, options?.projectRoot) };
    }
    return { ok: true, prompt: rawText, forceReview: false, openPaths: extractOpenPaths(rawText, options?.projectRoot) };
}

/**
 * @param {string} text
 * @param {readonly { readonly name: string, readonly type?: string }[]} [availableCommands]
 */
export function isCommand(text, availableCommands = []) {
    const trimmed = text.trimStart();
    if (trimmed === ":" || /^:[ \t\r\n]/u.test(trimmed) || !trimmed.startsWith("/")) return false;
    const match = /^\/(\S*)/u.exec(trimmed);
    const name = match?.[1] ?? "";
    if (name === "learn") return false;
    if (!name || COMMANDS.has(name)) return true;
    return !availableCommands.some((entry) => entry?.type !== "skill" && entry?.name === name);
}

/** @param {string} text */
export function parseCommand(text) {
    const match = /^\/(\S*)\s*([\s\S]*)$/u.exec(text.trim());
    if (!match) throw new Error("Expected a slash command.");
    const name = match[1] || "help";
    if (!COMMANDS.has(name)) throw new Error(`Unknown command /${name}. Use /help.`);
    const rest = match[2].trim();
    const args = rest ? (SHELL_TOKENIZED_COMMANDS.has(name) ? tokenizeSlashArgs(rest) : rest.split(/\s+/u)) : [];
    const zeroArg = new Set([
        "version", "yolo", "stop", "logout", "update", "workspaces", "sessions", "loops",
        "parent", "enter", "older", "newer", "review",
    ]);
    const singleOptionalArg = new Set([
        "help", "effort", "persona", "child", "mode", "fork", "session", "loop",
    ]);
    const singleRequiredArg = new Set(["rewind"]);
    if ((zeroArg.has(name) && args.length > 0)
        || (singleOptionalArg.has(name) && args.length > 1)
        || (singleRequiredArg.has(name) && args.length !== 1)
        || (name === "rename" && rest.length === 0)
        || (name === "model" && args.length > 2)
        || (name === "loop" && args[0] !== undefined && !/^[1-9]\d*$/u.test(args[0]))) {
        throw new Error(`Invalid arguments for /${name}. Use /help ${name}.`);
    }
    return { name, rest, args };
}

/** @param {unknown} rawResult @returns {string} */
export function formatExecResults(rawResult) {
    if (!isRecord(rawResult) || !Array.isArray(rawResult.results)) return "";
    return rawResult.results.map((item) => {
        if (!isRecord(item)) return String(item);
        if (typeof item.content === "string" && item.content.length > 0) return item.content;
        if (typeof item.message === "string" && item.message.length > 0) return item.message;
        if (isRecord(item.problem)) {
            const formatted = formatProblemRecord(item.problem);
            const summary = [formatted.message, formatted.recovery].filter(Boolean).join(" ");
            if (summary.length > 0) return summary;
        }
        if (typeof item.content === "string") return item.content;
        return String(item.status ?? 200);
    }).join("\n");
}

/**
 * @param {string} family
 * @param {import("@plurnk/plurnk-client-kit").ParsedFamilyCommand} parsed
 * @param {unknown} res
 * @returns {{ message: string, literal?: string }}
 */
export function formatFamilyResult(family, parsed, res) {
    if (isRecord(res)) {
        if (parsed.actionName === "workspace.mcp.oauth.begin" || parsed.actionName === "workspace.mcp.oauth.complete") {
            const alias = typeof res.alias === "string" ? res.alias
                : typeof parsed.params.alias === "string" ? parsed.params.alias : "";
            if (isRecord(res.authorization) && typeof res.authorization.url === "string") {
                return { message: `${alias}: authorization required.`, literal: res.authorization.url };
            }
            if (res.status === 202) return { message: `${alias}: Sign-in accepted; tools awaiting activation.` };
            if (res.status === 200) return { message: `${alias}  active` };
        }
        if (isRecord(res.completion) && Array.isArray(res.completion.values)) {
            const values = res.completion.values.filter((v) => typeof v === "string");
            return values.length === 0 ? { message: `${family} complete: none` } : { message: "", literal: values.join("\n") };
        }
        if (parsed.actionName === "workspace.mcp.skills") {
            if (isRecord(res.skill) && typeof res.skill.name === "string") {
                return { message: `${res.skill.name}  verified` };
            }
            if (Array.isArray(res.skills)) {
                if (res.skills.length === 0) return { message: "mcp skills: none" };
                const lines = res.skills.map((item) => {
                    if (!isRecord(item)) return String(item);
                    const name = typeof item.name === "string" ? item.name : "";
                    const summary = typeof item.description === "string" && item.description.length > 0 ? `  ${item.description}` : "";
                    return `${name}${summary}`;
                });
                return { message: "", literal: lines.join("\n") };
            }
        }
        if (Array.isArray(res.candidates)) {
            if (res.candidates.length === 0) return { message: `${family} discover: none` };
            const lines = res.candidates.map((item) => {
                if (!isRecord(item)) return String(item);
                const alias = typeof item.alias === "string" && item.alias.length > 0 ? item.alias : "";
                const summary = typeof item.summary === "string" && item.summary.length > 0 ? item.summary : "";
                return alias && summary ? `${alias}  ${summary}` : alias || summary;
            });
            return { message: "", literal: lines.join("\n") };
        }
        if (parsed.actionName === "workspace.schedule.run") {
            const alias = typeof res.alias === "string" ? res.alias
                : typeof parsed.params.alias === "string" ? parsed.params.alias : "";
            const status = typeof res.status === "string" ? res.status : "open";
            const loopId = typeof res.loopId === "number" ? res.loopId : null;
            if (Array.isArray(res.results) && res.results.length > 0) {
                /** @type {string[]} */
                const lines = [];
                for (const rawStep of res.results) {
                    if (!isRecord(rawStep)) continue;
                    const idx = typeof rawStep.index === "number" ? rawStep.index + 1 : lines.length + 1;
                    const srv = typeof rawStep.server === "string" ? rawStep.server : "?";
                    const tool = typeof rawStep.tool === "string" ? rawStep.tool : "?";
                    const st = typeof rawStep.status === "number" ? rawStep.status : 200;
                    const uri = typeof rawStep.uri === "string" && rawStep.uri ? `  ${rawStep.uri}` : "";
                    lines.push(`[${idx}] ${srv}.${tool}  ${st}${uri}`);
                    if (typeof rawStep.preview === "string" && rawStep.preview.trim()) {
                        lines.push(`    ${rawStep.preview.trim().replace(/\r?\n/gu, "\n    ")}`);
                    }
                    if (isRecord(rawStep.problem)) {
                        const formatted = formatProblemRecord(rawStep.problem);
                        const summary = [formatted.message, formatted.recovery].filter(Boolean).join(" ");
                        if (summary) {
                            lines.push(`    ! ${summary}`);
                        }
                    }
                }
                const stepCount = res.results.length;
                return {
                    message: `${alias}  ${status} (${stepCount} ${stepCount === 1 ? "step" : "steps"})`,
                    literal: lines.join("\n"),
                };
            }
            return {
                message: `${alias}  ${status}${loopId !== null ? ` (loop ${loopId})` : ""}`,
            };
        }
        if (parsed.actionName === "workspace.schedule.status") {
            const alias = typeof res.alias === "string" ? res.alias
                : typeof parsed.params.alias === "string" ? parsed.params.alias : "";
            const status = typeof res.status === "string" ? res.status : "open";
            return { message: `${alias}  ${status}` };
        }
        if (res.removed === true && typeof res.alias === "string") {
            const verb = family === "env" ? "unset" : "removed";
            return { message: `${res.alias}  ${verb}` };
        }
        if (isRecord(res.definition) && typeof res.definition.alias === "string") {
            const state = typeof res.definition.state === "string" ? res.definition.state : "active";
            return { message: `${res.definition.alias}  ${state}` };
        }
    }
    return { message: `Executed /${family}.` };
}

/**
 * @param {readonly SessionGate[]} gates
 * @param {string | undefined} rawTarget
 * @param {string} cmdName
 * @returns {SessionGate}
 */
export function selectGate(gates, rawTarget, cmdName) {
    return selectPendingGate(gates, rawTarget, cmdName);
}
