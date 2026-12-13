import { isRecord } from "./session-translator.js";

/**
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} rawResult
 * @param {Record<string, unknown> | undefined} metaPlurnk
 * @param {(descendants: readonly unknown[]) => void} onDescendants
 * @returns {{ appliedMeta: boolean, state: Record<string, unknown> }}
 */
export function applyResponseState(state, rawResult, metaPlurnk, onDescendants) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    if (Array.isArray(rawResult.configOptions)) {
        prevPlurnk.configOptions = structuredClone(rawResult.configOptions);
    }
    if (Array.isArray(rawResult.availableCommands)) {
        prevPlurnk.availableCommands = structuredClone(rawResult.availableCommands);
    }
    if (metaPlurnk) {
        const {
            stopReason: _stopReason,
            terminal: _terminal,
            result: _result,
            history: _history,
            action: _action,
            proposal: _proposal,
            interaction: _interaction,
            budget,
            status,
            workspace,
            ...rest
        } = metaPlurnk;
        Object.assign(prevPlurnk, structuredClone(rest));
        if (isRecord(status)) {
            if (Array.isArray(status.descendants)) {
                onDescendants(status.descendants);
            }
            prevPlurnk.status = {
                ...(isRecord(prevPlurnk.status) ? prevPlurnk.status : {}),
                ...structuredClone(status),
            };
        }
        if (isRecord(workspace)) {
            prevPlurnk.workspace = {
                ...(isRecord(prevPlurnk.workspace) ? prevPlurnk.workspace : {}),
                ...structuredClone(workspace),
            };
        }
        return {
            appliedMeta: true,
            state: {
                ...state,
                plurnk: prevPlurnk,
                ...(budget !== undefined ? { budget: structuredClone(budget) } : {}),
            },
        };
    }
    if (Array.isArray(rawResult.configOptions) || Array.isArray(rawResult.availableCommands)) {
        return {
            appliedMeta: false,
            state: {
                ...state,
                plurnk: prevPlurnk,
            },
        };
    }
    return { appliedMeta: false, state };
}

/**
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} update
 * @param {Record<string, unknown> | undefined} plurnk
 * @returns {Record<string, unknown>}
 */
export function applyConfigOptionUpdate(state, update, plurnk) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    if (Array.isArray(update.configOptions)) {
        prevPlurnk.configOptions = structuredClone(update.configOptions);
    }
    if (plurnk) {
        const { budget, status, workspace, ...rest } = structuredClone(plurnk);
        Object.assign(prevPlurnk, rest);
        if (isRecord(status)) {
            prevPlurnk.status = {
                ...(isRecord(prevPlurnk.status) ? prevPlurnk.status : {}),
                ...status,
            };
        }
        if (isRecord(workspace)) {
            prevPlurnk.workspace = {
                ...(isRecord(prevPlurnk.workspace) ? prevPlurnk.workspace : {}),
                ...workspace,
            };
        }
        return {
            ...state,
            plurnk: prevPlurnk,
            ...(budget !== undefined ? { budget } : {}),
        };
    }
    return {
        ...state,
        plurnk: prevPlurnk,
    };
}

/** @param {unknown} rawBlocks @returns {string} */
function extractSuggestionText(rawBlocks) {
    if (!Array.isArray(rawBlocks)) return "";
    return rawBlocks.map((block) => {
        if (!isRecord(block)) return "";
        if (block.type === "text" && typeof block.text === "string") return block.text;
        if (block.type === "skill" && typeof block.name === "string") return `$${block.name}`;
        return "";
    }).join("").trim();
}

/**
 * @param {Record<string, unknown>} state
 * @param {readonly unknown[]} availableCommands
 * @returns {Record<string, unknown>}
 */
export function applyAvailableCommandsUpdate(state, availableCommands) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    prevPlurnk.availableCommands = structuredClone(availableCommands);
    return {
        ...state,
        plurnk: prevPlurnk,
    };
}

/**
 * @param {Record<string, unknown>} state
 * @param {readonly unknown[]} suggestions
 * @returns {Record<string, unknown>}
 */
export function applyPromptSuggestionsUpdate(state, suggestions) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    prevPlurnk.promptSuggestions = suggestions
        .map((entry) => isRecord(entry) ? extractSuggestionText(entry.prompt) : "")
        .filter((text) => text.length > 0);
    return {
        ...state,
        plurnk: prevPlurnk,
    };
}

/**
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} update
 * @param {Record<string, unknown> | undefined} plurnk
 * @returns {Record<string, unknown>}
 */
export function applyUsageUpdate(state, update, plurnk) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    const prevStatus = isRecord(prevPlurnk.status) ? { ...prevPlurnk.status } : {};
    if (plurnk) {
        if (isRecord(plurnk.status)) {
            Object.assign(prevStatus, structuredClone(plurnk.status));
        }
        if (isRecord(plurnk.workspace)) {
            prevPlurnk.workspace = {
                ...(isRecord(prevPlurnk.workspace) ? prevPlurnk.workspace : {}),
                ...structuredClone(plurnk.workspace),
            };
        }
        if (Array.isArray(plurnk.providers)) {
            prevPlurnk.providers = structuredClone(plurnk.providers);
        }
    }
    if (Object.keys(prevStatus).length > 0) {
        prevPlurnk.status = prevStatus;
    }
    const budget = isRecord(plurnk?.budget)
        ? structuredClone(plurnk.budget)
        : typeof update.used === "number" && typeof update.size === "number"
            ? {
                ...(isRecord(state.budget) ? state.budget : {}),
                contextTokens: update.used,
                contextCapacity: update.size,
            }
            : undefined;
    return {
        ...state,
        plurnk: prevPlurnk,
        ...(budget !== undefined ? { budget } : {}),
    };
}

/**
 * @param {Record<string, unknown>} state
 * @param {number} childId
 * @param {string} childName
 * @param {string} rawLifecycle
 * @param {Record<string, unknown> | undefined} plurnk
 * @returns {Record<string, unknown>}
 */
export function applySubagentState(state, childId, childName, rawLifecycle, plurnk) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    const prevStatus = isRecord(prevPlurnk.status) ? { ...prevPlurnk.status } : {};
    const descendants = Array.isArray(prevStatus.descendants)
        ? prevStatus.descendants.map((d) => structuredClone(d))
        : [];
    const idx = descendants.findIndex((d) => isRecord(d) && (d.id === childId || d.name === childName));
    const nextEntry = {
        ...(idx !== -1 && isRecord(descendants[idx]) ? descendants[idx] : {}),
        id: childId,
        name: childName,
        parentSessionId: typeof plurnk?.parentSessionId === "number" ? plurnk.parentSessionId : null,
        kind: typeof plurnk?.kind === "string" ? plurnk.kind : "session",
        lifecycle: rawLifecycle,
        gates: Array.isArray(plurnk?.gates)
            ? structuredClone(plurnk.gates)
            : (idx !== -1 && isRecord(descendants[idx]) && Array.isArray(descendants[idx].gates)
                ? descendants[idx].gates
                : []),
    };
    if (idx === -1) descendants.push(nextEntry);
    else descendants[idx] = nextEntry;
    prevStatus.descendants = descendants;
    prevPlurnk.status = prevStatus;
    return {
        ...state,
        plurnk: prevPlurnk,
    };
}

/**
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} update
 * @param {Record<string, unknown> | undefined} plurnk
 * @returns {{ changed: boolean, state: Record<string, unknown> }}
 */
export function applyLifecycleStateUpdate(state, update, plurnk) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    const prevStatus = isRecord(prevPlurnk.status) ? { ...prevPlurnk.status } : {};
    let suggestionsCleared = false;
    if (update.state === "running" && Array.isArray(prevPlurnk.promptSuggestions) && prevPlurnk.promptSuggestions.length > 0) {
        prevPlurnk.promptSuggestions = [];
        suggestionsCleared = true;
    }
    const backgroundUpdated = Array.isArray(update.background);
    const nextBackground = backgroundUpdated ? structuredClone(update.background) : undefined;
    if (isRecord(plurnk?.status)) {
        Object.assign(prevStatus, structuredClone(plurnk.status));
    }
    const stateNotice = isRecord(plurnk?.notice) ? plurnk.notice : undefined;
    if (stateNotice?.source === "engine:lifecycle" && stateNotice.kind === "loop_status") {
        const code = typeof stateNotice.status === "number" ? stateNotice.status : 102;
        prevStatus.lifecycle = code === 100 ? "queued" : code === 202 ? "parked" : "running";
        if (typeof stateNotice.loopSeq === "number") prevStatus.loopSeq = stateNotice.loopSeq;
        if (typeof stateNotice.packetCount === "number") prevStatus.packetCount = stateNotice.packetCount;
        if (stateNotice.waitUntil === null || typeof stateNotice.waitUntil === "number") {
            prevStatus.waitUntil = stateNotice.waitUntil;
        }
        if (stateNotice.claimedAt === null || typeof stateNotice.claimedAt === "number") {
            prevStatus.claimedAt = stateNotice.claimedAt;
        }
    } else if (update.state === "running" && prevStatus.lifecycle !== "queued" && prevStatus.lifecycle !== "parked") {
        prevStatus.lifecycle = "running";
        prevStatus.waitUntil = null;
        prevPlurnk.laneQueue = null;
    } else if (update.state === "idle" && isRecord(plurnk?.terminal)) {
        const termStatus = typeof plurnk.terminal.status === "number" ? plurnk.terminal.status : 200;
        prevStatus.lifecycle = termStatus === 499 ? "cancelled" : termStatus >= 400 ? "failed" : "completed";
        prevStatus.waitUntil = null;
        prevPlurnk.laneQueue = null;
        prevPlurnk.turnPhase = null;
    }
    if (Object.keys(prevStatus).length === 0 && !suggestionsCleared && !backgroundUpdated) {
        return { changed: false, state };
    }
    if (Object.keys(prevStatus).length > 0) {
        prevPlurnk.status = prevStatus;
    }
    return {
        changed: true,
        state: {
            ...state,
            ...(nextBackground !== undefined ? { background: nextBackground } : {}),
            plurnk: prevPlurnk,
        },
    };
}

/**
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown> | undefined} plurnk
 * @returns {{ changed: boolean, state: Record<string, unknown> }}
 */
export function applyNoticeStateUpdate(state, plurnk) {
    const prevPlurnk = isRecord(state.plurnk) ? { ...state.plurnk } : {};
    const prevStatus = isRecord(prevPlurnk.status) ? { ...prevPlurnk.status } : {};
    const notice = isRecord(plurnk?.notice) ? plurnk.notice : undefined;
    let stateChanged = false;

    if (notice?.source === "engine:turn" && notice.kind === "turn_queued") {
        prevStatus.lifecycle = "queued";
        prevStatus.terminatedAt = null;
        prevPlurnk.status = prevStatus;
        prevPlurnk.laneQueue = {
            position: typeof notice.queuePosition === "number" ? notice.queuePosition : null,
            depth: typeof notice.queueDepth === "number" ? notice.queueDepth : null,
            laneLimit: typeof notice.laneLimit === "number" ? notice.laneLimit : null,
        };
        prevPlurnk.turnPhase = null;
        stateChanged = true;
    }
    if (notice?.source === "engine:turn" && (notice.kind === "turn_awaiting_model" || notice.kind === "turn_generated")) {
        if (prevPlurnk.laneQueue !== null && prevPlurnk.laneQueue !== undefined) {
            prevPlurnk.laneQueue = null;
            stateChanged = true;
        }
        const nextPhase = notice.kind === "turn_awaiting_model" ? "awaiting-model" : null;
        if ((prevPlurnk.turnPhase ?? null) !== nextPhase) {
            prevPlurnk.turnPhase = nextPhase;
            stateChanged = true;
        }
        if (prevStatus.lifecycle === "queued") {
            prevStatus.lifecycle = "running";
            prevPlurnk.status = prevStatus;
            stateChanged = true;
        }
    }
    if (notice?.source === "engine:lifecycle" && notice.kind === "loop_status") {
        const code = typeof notice.status === "number" ? notice.status : 102;
        prevStatus.lifecycle = code === 100 ? "queued" : code === 202 ? "parked" : "running";
        if (code !== 100) prevPlurnk.laneQueue = null;
        if (code !== 102) prevPlurnk.turnPhase = null;
        if (typeof notice.loopSeq === "number") prevStatus.loopSeq = notice.loopSeq;
        if (typeof notice.packetCount === "number") prevStatus.packetCount = notice.packetCount;
        if (notice.waitUntil === null || typeof notice.waitUntil === "number") {
            prevStatus.waitUntil = notice.waitUntil;
        }
        if (notice.claimedAt === null || typeof notice.claimedAt === "number") {
            prevStatus.claimedAt = notice.claimedAt;
        }
        prevStatus.terminatedAt = null;
        prevPlurnk.status = prevStatus;
        stateChanged = true;
    }
    if (notice?.source === "engine:derivation" && notice.kind === "search_progress") {
        const ws = isRecord(prevPlurnk.workspace) ? { ...prevPlurnk.workspace } : {};
        ws.activity = notice.phase === "complete"
            ? null
            : {
                kind: "derivation",
                phase: notice.phase,
                ...(typeof notice.completed === "number" ? { completed: notice.completed } : {}),
                ...(typeof notice.total === "number" ? { total: notice.total } : {}),
                ...(typeof notice.percent === "number" ? { percent: notice.percent } : {}),
                ...(typeof notice.message === "string" ? { message: notice.message } : {}),
            };
        prevPlurnk.workspace = ws;
        stateChanged = true;
    }
    if (isRecord(plurnk?.status)) {
        Object.assign(prevStatus, structuredClone(plurnk.status));
        prevPlurnk.status = prevStatus;
        stateChanged = true;
    }
    if (isRecord(plurnk?.workspace)) {
        prevPlurnk.workspace = {
            ...(isRecord(prevPlurnk.workspace) ? prevPlurnk.workspace : {}),
            ...structuredClone(plurnk.workspace),
        };
        stateChanged = true;
    }
    if (Array.isArray(plurnk?.preparation) && isRecord(prevPlurnk.workspace)) {
        prevPlurnk.workspace = {
            ...prevPlurnk.workspace,
            preparation: structuredClone(plurnk.preparation),
        };
        stateChanged = true;
    }
    if (!stateChanged) {
        return { changed: false, state };
    }
    return {
        changed: true,
        state: {
            ...state,
            plurnk: prevPlurnk,
        },
    };
}

/**
 * @param {Record<string, unknown> | undefined} current
 * @param {unknown} patch
 * @returns {Record<string, unknown> | undefined}
 */
function patchCursorMeta(current, patch) {
    if (patch === undefined) return current;
    if (patch === null) return undefined;
    if (!isRecord(patch)) return current;
    const keys = Object.keys(patch);
    if (keys.length === 0) return current;
    /** @type {Record<string, unknown>} */
    const next = { ...(current ?? {}) };
    for (const key of keys) {
        if (patch[key] === null) delete next[key];
        else next[key] = structuredClone(patch[key]);
    }
    return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * @param {Record<string, unknown>} state
 * @param {Record<string, unknown>} update
 * @returns {{ changed: boolean, state: Record<string, unknown> }}
 */
export function applyCursorUpdate(state, update) {
    const cursorId = typeof update.cursorId === "string" && update.cursorId.length > 0 ? update.cursorId : null;
    if (cursorId === null) return { changed: false, state };
    const prevCursors = isRecord(state.cursors) ? { ...state.cursors } : {};
    const existing = isRecord(prevCursors[cursorId]) ? prevCursors[cursorId] : null;
    if (existing === null) {
        if (!isRecord(update.anchor)) return { changed: false, state };
        const meta = patchCursorMeta(undefined, update._meta);
        prevCursors[cursorId] = {
            cursorId,
            anchor: structuredClone(update.anchor),
            ...(update.capabilities === null || isRecord(update.capabilities)
                ? { capabilities: update.capabilities === null ? null : structuredClone(update.capabilities) }
                : {}),
            ...(meta !== undefined ? { meta } : {}),
        };
    } else {
        const meta = patchCursorMeta(isRecord(existing.meta) ? existing.meta : undefined, update._meta);
        /** @type {Record<string, unknown>} */
        const nextEntry = {
            ...existing,
            ...(update.capabilities === null || isRecord(update.capabilities)
                ? { capabilities: update.capabilities === null ? null : structuredClone(update.capabilities) }
                : {}),
        };
        if (meta !== undefined) nextEntry.meta = meta;
        else delete nextEntry.meta;
        prevCursors[cursorId] = nextEntry;
    }
    return {
        changed: true,
        state: {
            ...state,
            cursors: prevCursors,
        },
    };
}

/**
 * Parse a `<loop>/<turn>/<step>` coordinate prefix into a 3-number tuple.
 * @param {unknown} raw
 * @returns {readonly [number, number, number] | null}
 */
export function parseCoordinateTuple(raw) {
    if (typeof raw !== "string" || raw.length === 0) return null;
    const trimmed = raw.trim().replace(/^(?:log:\/\/\/|call:)/u, "");
    const match = /^([1-9]\d*)\/(\d+)\/(\d+)(?:\/|:|$)/u.exec(trimmed);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Parse a Plurnk cursor identifier (`before:<L>/<T>/<S>`, `after:<L>/<T>/<S>`, or `<L>/<T>/<S>`)
 * into `{ position, tuple, coordinate }`.
 * @param {unknown} cursorId
 * @returns {{ readonly position: "before" | "after", readonly tuple: readonly [number, number, number], readonly coordinate: string } | null}
 */
export function parseCursorCoordinate(cursorId) {
    if (typeof cursorId !== "string" || cursorId.length === 0) return null;
    const match = /^(?:(before|after):)?(?:log:\/\/\/)?([1-9]\d*)\/(\d+)\/(\d+)(?:\/[a-zA-Z0-9_.-]+)?$/u.exec(cursorId.trim());
    if (!match) return null;
    const position = match[1] === "before" ? "before" : "after";
    const l = Number(match[2]);
    const t = Number(match[3]);
    const s = Number(match[4]);
    return {
        position,
        tuple: [l, t, s],
        coordinate: `${l}/${t}/${s}`,
    };
}

/**
 * @param {readonly [number, number, number]} a
 * @param {readonly [number, number, number]} b
 * @returns {number}
 */
export function compareCoordinateTuples(a, b) {
    if (a[0] !== b[0]) return a[0] - b[0];
    if (a[1] !== b[1]) return a[1] - b[1];
    return a[2] - b[2];
}

/**
 * @param {import("./session-translator.js").Message} item
 * @returns {readonly [number, number, number] | null}
 */
export function messageCoordinateTuple(item) {
    const plurnk = isRecord(item._meta?.plurnk) ? item._meta.plurnk : undefined;
    const fromMeta = parseCoordinateTuple(plurnk?.coordinate);
    if (fromMeta) return fromMeta;
    if (item.role === "assistant" && Array.isArray(item.toolCalls) && item.toolCalls.length > 0) {
        const firstCall = item.toolCalls[0];
        const callMeta = isRecord(firstCall?._meta?.plurnk) ? firstCall._meta.plurnk : undefined;
        const fromCall = parseCoordinateTuple(callMeta?.coordinate) ?? parseCoordinateTuple(firstCall?.toolCallId);
        if (fromCall) return fromCall;
    }
    if (item.role === "tool") {
        const fromTool = parseCoordinateTuple(item.toolCallId);
        if (fromTool) return fromTool;
    }
    const fromId = parseCoordinateTuple(item.id);
    if (fromId) return fromId;
    if (typeof plurnk?.loopId === "number") {
        return plurnk.published === false
            ? [plurnk.loopId, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
            : [plurnk.loopId, 0, 0];
    }
    return null;
}

/**
 * @param {import("./session-translator.js").Message} item
 * @param {Record<string, unknown>} anchor
 * @returns {boolean}
 */
export function messageMatchesCursorAnchor(item, anchor) {
    if (anchor.type === "tool_call" && typeof anchor.toolCallId === "string" && anchor.toolCallId.length > 0) {
        if (item.role === "assistant" && Array.isArray(item.toolCalls)) {
            return item.toolCalls.some((call) => call.toolCallId === anchor.toolCallId);
        }
        if (item.role === "tool" && item.toolCallId === anchor.toolCallId) {
            const plurnk = isRecord(item._meta?.plurnk) ? item._meta.plurnk : undefined;
            return typeof plurnk?.coordinate !== "string" || plurnk.coordinate === anchor.toolCallId;
        }
        return false;
    }
    if (typeof anchor.messageId === "string" && anchor.messageId.length > 0) {
        if (item.id === anchor.messageId) return true;
        const plurnk = isRecord(item._meta?.plurnk) ? item._meta.plurnk : undefined;
        return plurnk?.messageId === anchor.messageId;
    }
    return false;
}

/**
 * Truncate a chronological `Message[]` sequence at a rewind cursor's `anchor` (with coordinate-tuple fallback).
 * @param {readonly import("./session-translator.js").Message[]} messages
 * @param {string} cursorId
 * @param {Record<string, unknown> | undefined} [anchor]
 * @returns {{
 *   matchedAnchor: boolean,
 *   messages: import("./session-translator.js").Message[],
 *   removed: import("./session-translator.js").Message[],
 * }}
 */
export function rewindMessages(messages, cursorId, anchor) {
    if (isRecord(anchor)) {
        let firstIdx = -1;
        let lastIdx = -1;
        for (let i = 0; i < messages.length; i += 1) {
            if (messageMatchesCursorAnchor(messages[i], anchor)) {
                if (firstIdx === -1) firstIdx = i;
                lastIdx = i;
            }
        }
        if (firstIdx !== -1) {
            const cutIdx = anchor.position === "before" ? firstIdx : lastIdx + 1;
            return {
                matchedAnchor: true,
                messages: messages.slice(0, cutIdx),
                removed: messages.slice(cutIdx),
            };
        }
    }
    const parsed = parseCursorCoordinate(cursorId);
    if (parsed !== null) {
        for (let i = 0; i < messages.length; i += 1) {
            const msgTuple = messageCoordinateTuple(messages[i]);
            if (msgTuple === null) continue;
            const cmp = compareCoordinateTuples(msgTuple, parsed.tuple);
            if (parsed.position === "before" ? cmp >= 0 : cmp > 0) {
                return {
                    matchedAnchor: false,
                    messages: messages.slice(0, i),
                    removed: messages.slice(i),
                };
            }
        }
    }
    return {
        matchedAnchor: false,
        messages: [...messages],
        removed: [],
    };
}

/**
 * @param {string} id
 * @param {Record<string, unknown> | undefined} anchor
 * @returns {{ readonly position: "before" | "after", readonly tuple: readonly [number, number, number] } | null}
 */
function cursorTimelinePosition(id, anchor) {
    const parsed = parseCursorCoordinate(id);
    if (parsed !== null) {
        return { position: parsed.position, tuple: parsed.tuple };
    }
    if (!isRecord(anchor)) return null;
    const tuple = parseCoordinateTuple(anchor.toolCallId ?? anchor.messageId);
    if (!tuple) return null;
    return {
        position: anchor.position === "before" ? "before" : "after",
        tuple,
    };
}

/**
 * Prune `cursorId` and every cursor anchored to a removed item (or at/after `cursorId` on the coordinate timeline)
 * from `state.cursors`.
 * @param {Record<string, unknown>} state
 * @param {string} cursorId
 * @param {readonly import("./session-translator.js").Message[]} keptMessages
 * @param {readonly import("./session-translator.js").Message[]} removedMessages
 * @returns {{
 *   changed: boolean,
 *   state: Record<string, unknown>,
 *   removedToolCallIds: Set<string>,
 *   removedMessageIds: Set<string>,
 * }}
 */
export function applySessionRewound(state, cursorId, keptMessages, removedMessages) {
    /** @type {Set<string>} */
    const keptMessageIds = new Set();
    /** @type {Set<string>} */
    const keptToolCallIds = new Set();
    for (const item of keptMessages) {
        keptMessageIds.add(item.id);
        const plurnk = isRecord(item._meta?.plurnk) ? item._meta.plurnk : undefined;
        if (typeof plurnk?.messageId === "string") keptMessageIds.add(plurnk.messageId);
        if (item.role === "assistant" && Array.isArray(item.toolCalls)) {
            for (const call of item.toolCalls) {
                if (typeof call.toolCallId === "string" && call.toolCallId) keptToolCallIds.add(call.toolCallId);
            }
        }
    }

    /** @type {Set<string>} */
    const removedMessageIds = new Set();
    /** @type {Set<string>} */
    const removedToolCallIds = new Set();
    for (const item of removedMessages) {
        if (!keptMessageIds.has(item.id)) removedMessageIds.add(item.id);
        const plurnk = isRecord(item._meta?.plurnk) ? item._meta.plurnk : undefined;
        if (typeof plurnk?.messageId === "string" && !keptMessageIds.has(plurnk.messageId)) {
            removedMessageIds.add(plurnk.messageId);
        }
        if (item.role === "assistant" && Array.isArray(item.toolCalls)) {
            for (const call of item.toolCalls) {
                if (typeof call.toolCallId === "string" && call.toolCallId && !keptToolCallIds.has(call.toolCallId)) {
                    removedToolCallIds.add(call.toolCallId);
                }
            }
        } else if (item.role === "tool" && typeof item.toolCallId === "string" && item.toolCallId && !keptToolCallIds.has(item.toolCallId)) {
            removedToolCallIds.add(item.toolCallId);
        }
    }

    const prevCursors = isRecord(state.cursors) ? state.cursors : undefined;
    if (!prevCursors) {
        return { changed: false, state, removedToolCallIds, removedMessageIds };
    }
    const targetEntry = isRecord(prevCursors[cursorId]) ? prevCursors[cursorId] : undefined;
    const targetAnchor = isRecord(targetEntry?.anchor) ? targetEntry.anchor : undefined;
    const targetTimeline = cursorTimelinePosition(cursorId, targetAnchor);
    const targetPosRank = targetTimeline?.position === "before" ? 0 : 1;

    /** @type {Record<string, unknown>} */
    const nextCursors = {};
    let changed = false;
    for (const [id, rawEntry] of Object.entries(prevCursors)) {
        if (id === cursorId) {
            changed = true;
            continue;
        }
        const entry = isRecord(rawEntry) ? rawEntry : undefined;
        const anchor = isRecord(entry?.anchor) ? entry.anchor : undefined;
        if (anchor) {
            if (anchor.type === "tool_call" && typeof anchor.toolCallId === "string" && removedToolCallIds.has(anchor.toolCallId)) {
                changed = true;
                continue;
            }
            if (typeof anchor.messageId === "string" && removedMessageIds.has(anchor.messageId)) {
                changed = true;
                continue;
            }
        }
        if (targetTimeline !== null) {
            const candTimeline = cursorTimelinePosition(id, anchor);
            if (candTimeline !== null) {
                const cmp = compareCoordinateTuples(candTimeline.tuple, targetTimeline.tuple);
                const candPosRank = candTimeline.position === "before" ? 0 : 1;
                if (cmp > 0 || (cmp === 0 && candPosRank >= targetPosRank)) {
                    changed = true;
                    continue;
                }
            }
        }
        nextCursors[id] = rawEntry;
    }

    if (!changed) {
        return { changed: false, state, removedToolCallIds, removedMessageIds };
    }
    return {
        changed: true,
        state: {
            ...state,
            cursors: nextCursors,
        },
        removedToolCallIds,
        removedMessageIds,
    };
}
