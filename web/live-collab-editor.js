// {§web-workspace-files} {§web-browser-security} Lazy CodeMirror 6 + Yjs collaborative UTF-8 editor,
// epoch-scoped CRDT synchronization, Awareness collaborator presence, and gentle idle-room resting.

import { defaultKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { Annotation, EditorState } from "@codemirror/state";
import {
    EditorView,
    drawSelection,
    highlightActiveLine,
    keymap,
    lineNumbers,
} from "@codemirror/view";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { on } from "on_the_money";
import { yCollab, ySyncAnnotation, yUndoManagerKeymap } from "y-codemirror.next";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { toAcpWebSocketUrl } from "./acp-sdk.js";
import { styleNonce, workspaceLiveFileUrl } from "./endpoints.js";
import {
    lineColumnToOffset,
    mergeThreeWay,
    offsetToLineColumn,
} from "./file-merge.js";
import {
    ensureValidAccessToken,
    hasActiveOidcGrant,
    onOidcGrantChange,
    recoverFromUnauthorized,
    buildWebSocketProtocols,
    withAssumeScopeQuery,
} from "./oidc.js";
import { isPageUnloading, onPageResume, onPageSuspend } from "./page-lifetime.js";
import "./styles/live-editor-state.css";
import { isRecord } from "./workspace-records.js";

/** @typedef {import("./file-merge.js").ConflictMergeOutcome} ConflictMergeOutcome */

/**
 * @typedef {{
 *   readonly label: string,
 *   readonly name: string,
 *   readonly slot: number,
 * }} CollaboratorPresence
 */

/**
 * @typedef {{
 *   readonly doc: Y.Doc,
 *   readonly ytext: Y.Text,
 *   readonly awareness: awarenessProtocol.Awareness,
 *   readonly undoManager: Y.UndoManager,
 *   epoch: string | null,
 *   synced: boolean,
 *   destroyed: boolean,
 *   readonly offDocUpdate: () => void,
 *   readonly offAwarenessUpdate: () => void,
 *   readonly offAwarenessChange: () => void,
 * }} EpochBinding
 */

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;

const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;

const WS_READY_OPEN = 1;
const WS_CLOSE_NORMAL = 1000;
const WS_CLOSE_IDLE = 4000;
const WS_CLOSE_REMOVED = 4004;

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const MAX_PRE_OPEN_RETRIES = 1;

const REMOTE_ORIGIN = "plurnk-remote-ws";
const PROGRAMMATIC_ORIGIN = "plurnk-programmatic";

const programmaticAnnotation = Annotation.define();

/** @type {readonly { readonly color: string, readonly colorLight: string }[]} */
const COLLABORATOR_PALETTE = Object.freeze([
    { color: "#148800", colorLight: "#1488002e" },
    { color: "#2563eb", colorLight: "#2563eb2e" },
    { color: "#c2410c", colorLight: "#c2410c2e" },
    { color: "#7c3aed", colorLight: "#7c3aed2e" },
    { color: "#0f766e", colorLight: "#0f766e2e" },
    { color: "#be185d", colorLight: "#be185d2e" },
    { color: "#b45309", colorLight: "#b453092e" },
    { color: "#4338ca", colorLight: "#4338ca2e" },
]);

/** @param {string} name @returns {number} */
function slotForCollaborator(name) {
    let hash = 2166136261;
    for (let i = 0; i < name.length; i += 1) {
        hash ^= name.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0) % COLLABORATOR_PALETTE.length;
}

/** @param {string | undefined} color @param {string} fallbackName @returns {number} */
function resolveColorSlot(color, fallbackName) {
    if (typeof color === "string") {
        const lower = color.toLowerCase();
        const found = COLLABORATOR_PALETTE.findIndex((entry) => entry.color === lower);
        if (found >= 0) return found;
    }
    return slotForCollaborator(fallbackName);
}

/** @param {string} raw @returns {string} */
function cleanCollaboratorName(raw) {
    const cleaned = raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 64);
    return cleaned || "Collaborator";
}

/** @param {string} name @returns {string} */
function formatCollaboratorLabel(name) {
    if (name === "Collaborator" || name.startsWith("@") || /\s/u.test(name)) {
        return name;
    }
    return `@${name}`;
}

/** @param {number} code @returns {boolean} */
const isHighSurrogate = (code) => code >= 0xd800 && code <= 0xdbff;
/** @param {number} code @returns {boolean} */
const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Apply minimal character-level diff from `ytext`'s current content to `nextText`
 * so collaborator Yjs relative cursors stay anchored around untouched prefixes and suffixes.
 * @param {Y.Text} ytext
 * @param {string} nextText
 */
function applyMinimalTextDiff(ytext, nextText) {
    const prevText = ytext.toJSON();
    if (prevText === nextText) return;
    const minLen = Math.min(prevText.length, nextText.length);
    let prefix = 0;
    while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
        prefix += 1;
    }
    if (prefix > 0 && prefix < minLen && isHighSurrogate(prevText.charCodeAt(prefix - 1))) {
        prefix -= 1;
    }
    let suffix = 0;
    const maxSuffix = minLen - prefix;
    while (
        suffix < maxSuffix
        && prevText.charCodeAt(prevText.length - 1 - suffix) === nextText.charCodeAt(nextText.length - 1 - suffix)
    ) {
        suffix += 1;
    }
    if (suffix > 0 && isLowSurrogate(prevText.charCodeAt(prevText.length - suffix))) {
        suffix -= 1;
    }
    const deleteLen = prevText.length - prefix - suffix;
    const insertText = nextText.slice(prefix, nextText.length - suffix);
    if (deleteLen > 0) {
        ytext.delete(prefix, deleteLen);
    }
    if (insertText.length > 0) {
        ytext.insert(prefix, insertText);
    }
}

/** @param {Uint8Array} update @returns {Uint8Array} */
function encodeSyncUpdateFrame(update) {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_SYNC);
    syncProtocol.writeUpdate(encoder, update);
    return encoding.toUint8Array(encoder);
}

/**
 * @param {awarenessProtocol.Awareness} awareness
 * @param {number[]} clientIds
 * @returns {Uint8Array}
 */
function encodeAwarenessFrame(awareness, clientIds) {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_AWARENESS);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, clientIds));
    return encoding.toUint8Array(encoder);
}

/**
 * Build the CodeMirror 6 theme bridging OTM's dual-polarity `--otm-*` and `--plurnk-*` tokens.
 * @param {"markdown" | "prose" | "code"} kind
 */
function buildOtmEditorTheme(kind) {
    const isCode = kind === "code";
    return EditorView.theme({
        "&": {
            height: "100%",
            minHeight: "16rem",
            border: "var(--otm-border-width) solid var(--otm-form-element-border-color)",
            borderRadius: "var(--otm-border-radius)",
            backgroundColor: "var(--otm-form-element-background-color)",
            color: "var(--otm-form-element-color, var(--otm-color))",
            fontSize: isCode ? "0.875rem" : "1rem",
        },
        "&.cm-focused": {
            outline: "var(--otm-outline-width, 2px) solid var(--otm-focus-ring-color)",
            outlineOffset: "1px",
            borderColor: "var(--otm-primary)",
        },
        ".cm-scroller": {
            fontFamily: isCode ? "var(--otm-font-family-monospace)" : "var(--otm-font-family, inherit)",
            lineHeight: "1.55",
            overflow: "auto",
            tabSize: "4",
        },
        ".cm-content": {
            minHeight: "100%",
            padding: "calc(var(--otm-spacing) * 0.75)",
            caretColor: "var(--otm-color)",
        },
        ".cm-cursor, .cm-dropCursor": {
            borderLeftColor: "var(--otm-color)",
        },
        ".cm-gutters": {
            backgroundColor: "var(--plurnk-surface-subtle)",
            color: "var(--otm-muted-color)",
            borderRight: "var(--otm-border-width) solid var(--otm-muted-border-color)",
            borderTopLeftRadius: "var(--otm-border-radius)",
            borderBottomLeftRadius: "var(--otm-border-radius)",
        },
        ".cm-activeLine": {
            backgroundColor: "color-mix(in srgb, var(--otm-primary) 5%, transparent)",
        },
        ".cm-activeLineGutter": {
            backgroundColor: "color-mix(in srgb, var(--otm-primary) 9%, var(--plurnk-surface-subtle))",
        },
        "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
            backgroundColor: "var(--otm-text-selection-color)",
        },
        ".cm-ySelectionCaret": {
            borderLeftWidth: "2px",
            borderRightWidth: "0",
        },
        ".cm-ySelectionInfo": {
            top: "-1.35em",
            fontFamily: "var(--otm-font-family, system-ui, sans-serif)",
            fontSize: "0.72rem",
            fontWeight: "600",
            padding: "1px 5px",
            borderRadius: "3px",
            opacity: "1",
            pointerEvents: "none",
        },
    });
}

/**
 * Create and mount a lazy CodeMirror 6 + Yjs collaborative editor inside `container`.
 *
 * @param {HTMLElement} container
 * @param {{
 *   readonly getBaseText: () => string,
 *   readonly getSignal: () => AbortSignal,
 *   readonly onTextChange: (nextText: string, meta: { readonly local: boolean }) => void,
 *   readonly onSaveShortcut: () => void,
 *   readonly onStateChange: (state: "offline" | "connecting" | "live" | "resting") => void,
 *   readonly onCollaboratorsChange: (collaborators: readonly CollaboratorPresence[]) => void,
 *   readonly onFlushed: (payload: { readonly revision: unknown, readonly sizeBytes: number }) => void,
 *   readonly onFlushError: (problem: Record<string, unknown>) => void,
 *   readonly onExternalChange: (payload: { readonly event: string, readonly source: string, readonly actor: string | null, readonly revision?: unknown, readonly nextPath?: string }) => void,
 *   readonly onLiveProblem: (problem: Record<string, unknown>) => void,
 *   readonly onEpochSynced: (payload: { readonly kind: "synced" | "merged" | "reconnected", readonly text: string, readonly serverText: string, readonly revision: unknown }) => void,
 *   readonly onEpochConflict: (payload: { readonly serverText: string, readonly revision: unknown, readonly merged: ConflictMergeOutcome }) => void,
 * }} callbacks
 */
export function createLiveCollabEditor(container, {
    getBaseText,
    getSignal,
    onTextChange,
    onSaveShortcut,
    onStateChange,
    onCollaboratorsChange,
    onFlushed,
    onFlushError,
    onExternalChange,
    onLiveProblem,
    onEpochSynced,
    onEpochConflict,
}) {
    /** @type {EditorView | null} */
    let view = null;
    /** @type {EpochBinding | null} */
    let activeBinding = null;
    /** @type {EpochBinding | null} */
    let stagingBinding = null;
    /** @type {"markdown" | "prose" | "code"} */
    let currentKind = "prose";
    let currentProse = true;
    let currentWorkspaceId = 0;
    let currentPath = "";
    let liveSupported = false;
    let localActorName = "Collaborator";
    /** @type {"offline" | "connecting" | "live" | "resting"} */
    let connectionState = "offline";
    /** @type {WebSocket | null} */
    let socket = null;
    let socketGen = 0;
    let reconnectAttempt = 0;
    let preOpenFailures = 0;
    let triedAuthRefresh = false;
    let restingWhileFocused = false;
    let pendingFlushBeforeClose = false;
    let disposed = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let reconnectTimer = null;

    /** @param {"offline" | "connecting" | "live" | "resting"} next */
    function setConnectionState(next) {
        if (connectionState === next) return;
        connectionState = next;
        container.dataset.liveState = next;
        onStateChange(next);
    }

    function clearReconnectTimer() {
        if (reconnectTimer !== null) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
    }

    /** @param {Uint8Array} bytes */
    function sendBinaryFrame(bytes) {
        if (socket !== null && socket.readyState === WS_READY_OPEN) {
            try {
                socket.send(/** @type {Uint8Array<ArrayBuffer>} */ (bytes));
            } catch { /* socket closing */ }
        }
    }

    /** @param {Record<string, unknown>} payload @returns {boolean} */
    function sendJsonFrame(payload) {
        if (socket !== null && socket.readyState === WS_READY_OPEN) {
            try {
                socket.send(JSON.stringify(payload));
                return true;
            } catch {
                return false;
            }
        }
        return false;
    }

    /** @param {EpochBinding} binding */
    function applyLocalUserAwareness(binding) {
        const cleanName = cleanCollaboratorName(localActorName);
        const slot = slotForCollaborator(cleanName);
        const palette = COLLABORATOR_PALETTE[slot];
        binding.awareness.setLocalStateField("user", {
            name: cleanName,
            color: palette.color,
            colorLight: palette.colorLight,
        });
    }

    /** @param {EpochBinding | null} binding */
    function emitCollaborators(binding) {
        if (binding === null || binding.destroyed || connectionState !== "live") {
            onCollaboratorsChange([]);
            return;
        }
        const selfId = binding.doc.clientID;
        /** @type {Map<string, CollaboratorPresence>} */
        const deduped = new Map();
        for (const [clientId, state] of binding.awareness.getStates().entries()) {
            if (clientId === selfId || !isRecord(state) || !isRecord(state.user)) continue;
            const rawName = typeof state.user.name === "string" ? state.user.name : "";
            const name = rawName.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 64);
            if (name.length === 0) continue;
            const slot = resolveColorSlot(typeof state.user.color === "string" ? state.user.color : undefined, name);
            const label = formatCollaboratorLabel(name);
            const key = `${name}\0${slot}`;
            if (!deduped.has(key)) {
                deduped.set(key, { label, name, slot });
            }
        }
        onCollaboratorsChange([...deduped.values()]);
    }

    /**
     * @param {string} initialContent
     * @param {string | null} epoch
     * @returns {EpochBinding}
     */
    function createBinding(initialContent, epoch) {
        const doc = new Y.Doc();
        const ytext = doc.getText("content");
        if (initialContent.length > 0) {
            ytext.insert(0, initialContent);
        }
        const awareness = new awarenessProtocol.Awareness(doc);
        const undoManager = new Y.UndoManager(ytext);

        /**
         * @param {Uint8Array} update
         * @param {unknown} origin
         */
        const handleDocUpdate = (update, origin) => {
            if (binding.destroyed || origin === REMOTE_ORIGIN) return;
            if (binding === activeBinding && binding.synced && connectionState === "live") {
                pendingFlushBeforeClose = true;
                sendBinaryFrame(encodeSyncUpdateFrame(update));
            }
        };

        /**
         * @param {{ readonly added: number[], readonly updated: number[], readonly removed: number[] }} changes
         * @param {unknown} origin
         */
        const handleAwarenessUpdate = (changes, origin) => {
            if (binding.destroyed || origin === REMOTE_ORIGIN) return;
            if (binding !== activeBinding || !binding.synced || connectionState !== "live") return;
            const changed = [...changes.added, ...changes.updated, ...changes.removed];
            if (changed.length > 0) {
                sendBinaryFrame(encodeAwarenessFrame(awareness, changed));
            }
        };

        const handleAwarenessChange = () => {
            if (binding === activeBinding && !binding.destroyed) {
                emitCollaborators(binding);
            }
        };

        /** @type {EpochBinding} */
        const binding = {
            doc,
            ytext,
            awareness,
            undoManager,
            epoch,
            synced: false,
            destroyed: false,
            offDocUpdate: () => { doc.off("update", handleDocUpdate); },
            offAwarenessUpdate: () => { awareness.off("update", handleAwarenessUpdate); },
            offAwarenessChange: () => { awareness.off("change", handleAwarenessChange); },
        };

        doc.on("update", handleDocUpdate);
        awareness.on("update", handleAwarenessUpdate);
        awareness.on("change", handleAwarenessChange);
        applyLocalUserAwareness(binding);
        return binding;
    }

    /** @param {EpochBinding | null} binding */
    function destroyBinding(binding) {
        if (binding === null || binding.destroyed) return;
        binding.destroyed = true;
        binding.offDocUpdate();
        binding.offAwarenessUpdate();
        binding.offAwarenessChange();
        try { binding.undoManager.destroy(); } catch { /* ignore */ }
        try { binding.awareness.destroy(); } catch { /* ignore */ }
        try { binding.doc.destroy(); } catch { /* ignore */ }
    }

    /**
     * @param {EpochBinding} binding
     * @returns {import("@codemirror/state").Extension[]}
     */
    function buildExtensions(binding) {
        const nonce = styleNonce();
        /** @type {import("@codemirror/state").Extension[]} */
        const exts = [
            ...(nonce !== "" ? [EditorView.cspNonce.of(nonce)] : []),
            EditorView.contentAttributes.of({
                "aria-label": "File content",
                spellcheck: currentProse ? "true" : "false",
            }),
            drawSelection(),
            highlightActiveLine(),
            buildOtmEditorTheme(currentKind),
            keymap.of([
                ...yUndoManagerKeymap,
                {
                    key: "Mod-s",
                    preventDefault: true,
                    run: () => {
                        onSaveShortcut();
                        return true;
                    },
                },
                ...defaultKeymap,
            ]),
            yCollab(binding.ytext, binding.awareness, { undoManager: binding.undoManager }),
            EditorView.updateListener.of((update) => {
                if (!update.docChanged) return;
                const isRemoteOrProgrammatic = update.transactions.some(
                    (tr) => tr.annotation(ySyncAnnotation) !== undefined
                        || tr.annotation(programmaticAnnotation) === true,
                );
                const nextText = update.state.doc.toString();
                onTextChange(nextText, { local: !isRemoteOrProgrammatic });
                if (!isRemoteOrProgrammatic && connectionState === "resting") {
                    wakeFromResting();
                }
            }),
        ];
        if (currentKind === "markdown") {
            exts.push(markdown(), EditorView.lineWrapping);
        } else if (currentKind === "prose") {
            exts.push(EditorView.lineWrapping);
        } else {
            exts.push(lineNumbers());
        }
        return exts;
    }

    /**
     * Bind or re-bind `EditorView` to `binding` (whose `ytext` already holds `docText`),
     * preserving `{ line, column }` selection and scroll position.
     * @param {EpochBinding} binding
     * @param {string} docText
     * @param {((line: number) => number) | null} [mapLine]
     */
    function bindViewToEpoch(binding, docText, mapLine = null) {
        if (view === null) {
            const state = EditorState.create({
                doc: docText,
                extensions: buildExtensions(binding),
            });
            view = new EditorView({
                state,
                parent: container,
            });
            return;
        }
        const prevDoc = view.state.doc.toString();
        const prevAnchor = view.state.selection.main.head;
        const prevPos = offsetToLineColumn(prevDoc, prevAnchor);
        const targetLine = mapLine !== null ? mapLine(prevPos.line) : prevPos.line;
        const nextOffset = lineColumnToOffset(docText, targetLine, prevPos.column);
        const prevScrollTop = view.scrollDOM.scrollTop;
        const hadFocus = view.hasFocus;

        const nextState = EditorState.create({
            doc: docText,
            selection: { anchor: nextOffset },
            extensions: buildExtensions(binding),
        });
        view.setState(nextState);
        view.scrollDOM.scrollTop = prevScrollTop;
        if (hadFocus && !view.hasFocus) {
            view.focus();
        }
    }

    /**
     * @param {number} [code]
     * @param {string} [reason]
     */
    function closeActiveSocket(code = WS_CLOSE_NORMAL, reason = "client-close") {
        socketGen += 1;
        clearReconnectTimer();
        destroyBinding(stagingBinding);
        stagingBinding = null;
        if (socket !== null) {
            const closing = socket;
            socket = null;
            if (pendingFlushBeforeClose && closing.readyState === WS_READY_OPEN) {
                try {
                    closing.send(JSON.stringify({ type: "flush" }));
                } catch { /* ignore */ }
            }
            pendingFlushBeforeClose = false;
            closing.onmessage = null;
            closing.onerror = null;
            closing.onclose = null;
            if (closing.readyState === 0) {
                closing.onopen = () => {
                    closing.onopen = null;
                    try {
                        if (code === undefined) closing.close();
                        else closing.close(code, reason);
                    } catch { /* ignore */ }
                };
            } else {
                closing.onopen = null;
                if (closing.readyState === WS_READY_OPEN) {
                    try {
                        if (code === undefined) closing.close();
                        else closing.close(code, reason);
                    } catch { /* ignore */ }
                }
            }
        }
    }

    function scheduleReconnect() {
        if (disposed || !liveSupported || !currentPath || getSignal().aborted || isPageUnloading()) return;
        clearReconnectTimer();
        const exp = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * (2 ** Math.min(reconnectAttempt, 5)));
        const jittered = Math.round(exp * (0.75 + Math.random() * 0.5));
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void connectLiveSocket();
        }, jittered);
    }

    function wakeFromResting() {
        if (disposed || !liveSupported || connectionState !== "resting" || !currentPath) return;
        restingWhileFocused = false;
        reconnectAttempt = 0;
        preOpenFailures = 0;
        void connectLiveSocket();
    }

    async function connectLiveSocket() {
        if (disposed || !liveSupported || !currentPath || currentWorkspaceId <= 0 || getSignal().aborted) {
            return;
        }
        const WsCtor = globalThis.WebSocket;
        if (typeof WsCtor !== "function") {
            setConnectionState("offline");
            return;
        }

        closeActiveSocket();
        const gen = ++socketGen;
        setConnectionState("connecting");

        /** @type {string | null} */
        let token;
        try {
            token = await ensureValidAccessToken(getSignal());
        } catch {
            token = null;
        }
        if (disposed || gen !== socketGen || getSignal().aborted) return;

        const httpHref = withAssumeScopeQuery(workspaceLiveFileUrl(currentWorkspaceId, currentPath));
        const wsHref = toAcpWebSocketUrl(httpHref);

        /** @type {WebSocket} */
        let ws;
        try {
            const wsProtocols = buildWebSocketProtocols(["plurnk-live"], token);
            ws = new WsCtor(wsHref, wsProtocols);
        } catch {
            setConnectionState("offline");
            scheduleReconnect();
            return;
        }
        ws.binaryType = "arraybuffer";
        socket = ws;

        let opened = false;
        /** @type {unknown} */
        let readyRevision = null;

        ws.onopen = () => {
            if (disposed || gen !== socketGen) return;
            opened = true;
            preOpenFailures = 0;
            triedAuthRefresh = false;
            reconnectAttempt = 0;
        };

        ws.onmessage = (event) => {
            if (disposed || gen !== socketGen) return;
            if (typeof event.data === "string") {
                handleTextControlFrame(event.data, gen, (rev) => {
                    readyRevision = rev;
                });
                return;
            }
            if (event.data instanceof ArrayBuffer) {
                handleBinaryProtocolFrame(new Uint8Array(event.data), readyRevision);
            }
        };

        ws.onerror = () => {
            // Browser fires onclose immediately after onerror with code/wasClean details.
        };

        ws.onclose = (event) => {
            if (disposed || gen !== socketGen) return;
            socket = null;
            destroyBinding(stagingBinding);
            stagingBinding = null;

            if (event.code === WS_CLOSE_IDLE) {
                // {§web-workspace-files} Gentle idle room eviction: keep EditorView interactive in place
                // on shared SSE with zero error banners and zero pinned WebSockets until next edit/focus.
                pendingFlushBeforeClose = false;
                restingWhileFocused = Boolean(view?.hasFocus);
                setConnectionState("resting");
                emitCollaborators(null);
                return;
            }

            if (event.code === WS_CLOSE_REMOVED || event.code === WS_CLOSE_NORMAL) {
                setConnectionState("offline");
                emitCollaborators(null);
                return;
            }

            setConnectionState("offline");
            emitCollaborators(null);

            if (!opened) {
                preOpenFailures += 1;
                if (!triedAuthRefresh && hasActiveOidcGrant() && !getSignal().aborted) {
                    triedAuthRefresh = true;
                    void recoverFromUnauthorized({ signal: getSignal(), redirectOnDiscovery: false })
                        .then((rec) => {
                            if (!disposed && gen === socketGen && rec.status === "refreshed") {
                                preOpenFailures = 0;
                                void connectLiveSocket();
                            }
                        })
                        .catch(() => {});
                    return;
                }
                if (preOpenFailures > MAX_PRE_OPEN_RETRIES) {
                    return;
                }
            }
            scheduleReconnect();
        };
    }

    /**
     * @param {string} rawText
     * @param {number} gen
     * @param {(revision: unknown) => void} setReadyRevision
     */
    function handleTextControlFrame(rawText, gen, setReadyRevision) {
        /** @type {unknown} */
        let parsed;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            return;
        }
        if (!isRecord(parsed) || typeof parsed.type !== "string") return;

        if (parsed.type === "ready") {
            const serverEpoch = typeof parsed.epoch === "string" && parsed.epoch !== "" ? parsed.epoch : null;
            if (typeof parsed.actor === "string" && parsed.actor.trim() !== "") {
                localActorName = parsed.actor.trim();
            }
            setReadyRevision(parsed.revision);
            destroyBinding(stagingBinding);
            stagingBinding = null;

            if (activeBinding !== null && serverEpoch !== null && activeBinding.epoch === serverEpoch) {
                applyLocalUserAwareness(activeBinding);
                const step1 = encoding.createEncoder();
                encoding.writeVarUint(step1, MSG_SYNC);
                syncProtocol.writeSyncStep1(step1, activeBinding.doc);
                sendBinaryFrame(encoding.toUint8Array(step1));
            } else {
                stagingBinding = createBinding("", serverEpoch);
            }
            return;
        }

        if (parsed.type === "flushed") {
            pendingFlushBeforeClose = false;
            onFlushed({
                revision: parsed.revision,
                sizeBytes: typeof parsed.sizeBytes === "number" ? parsed.sizeBytes : 0,
            });
            return;
        }

        if (parsed.type === "flush-error") {
            if (isRecord(parsed.problem)) {
                onFlushError(parsed.problem);
            }
            return;
        }

        if (parsed.type === "external-change") {
            const eventName = typeof parsed.event === "string" ? parsed.event : "write";
            const source = typeof parsed.source === "string" ? parsed.source : "external";
            const actor = typeof parsed.actor === "string" && parsed.actor.trim() !== "" ? parsed.actor.trim() : null;
            const nextPath = typeof parsed.nextPath === "string" ? parsed.nextPath : undefined;
            if (eventName === "delete") {
                liveSupported = false;
            }
            onExternalChange({
                event: eventName,
                source,
                actor,
                ...(parsed.revision !== undefined ? { revision: parsed.revision } : {}),
                ...(nextPath !== undefined ? { nextPath } : {}),
            });
            return;
        }

        if (parsed.type === "error" && isRecord(parsed.problem)) {
            if (gen === socketGen) {
                onLiveProblem(parsed.problem);
            }
        }
    }

    /**
     * @param {Uint8Array} bytes
     * @param {unknown} readyRevision
     */
    function handleBinaryProtocolFrame(bytes, readyRevision) {
        if (bytes.byteLength === 0) return;
        const target = stagingBinding ?? activeBinding;
        if (target === null || target.destroyed) return;

        let decoder;
        let msgType;
        try {
            decoder = decoding.createDecoder(bytes);
            msgType = decoding.readVarUint(decoder);
        } catch {
            return;
        }

        if (msgType === MSG_SYNC) {
            let syncSubtype;
            try {
                const peek = decoding.createDecoder(bytes);
                decoding.readVarUint(peek);
                syncSubtype = decoding.readVarUint(peek);
            } catch {
                return;
            }

            const replyEncoder = encoding.createEncoder();
            encoding.writeVarUint(replyEncoder, MSG_SYNC);
            try {
                syncProtocol.readSyncMessage(decoder, replyEncoder, target.doc, REMOTE_ORIGIN);
            } catch {
                return;
            }
            if (encoding.length(replyEncoder) > 1) {
                sendBinaryFrame(encoding.toUint8Array(replyEncoder));
            }

            if (syncSubtype === SYNC_STEP_2 || syncSubtype === SYNC_UPDATE) {
                completeInitialSyncIfNeeded(target, readyRevision);
            }
            return;
        }

        if (msgType === MSG_AWARENESS) {
            try {
                const payload = decoding.readVarUint8Array(decoder);
                awarenessProtocol.applyAwarenessUpdate(target.awareness, payload, REMOTE_ORIGIN);
            } catch { /* ignore malformed awareness frame */ }
        }
    }

    /**
     * @param {EpochBinding} target
     * @param {unknown} readyRevision
     */
    function completeInitialSyncIfNeeded(target, readyRevision) {
        if (target === stagingBinding) {
            const nextBinding = stagingBinding;
            stagingBinding = null;
            const serverText = nextBinding.ytext.toJSON();
            const localDraft = view !== null ? view.state.doc.toString() : serverText;
            const baseText = getBaseText();

            if (localDraft !== baseText && localDraft !== serverText) {
                const merged = mergeThreeWay(baseText, localDraft, serverText);
                if (merged.kind === "conflict") {
                    liveSupported = false;
                    destroyBinding(nextBinding);
                    closeActiveSocket(WS_CLOSE_NORMAL, "epoch-conflict");
                    setConnectionState("offline");
                    emitCollaborators(null);
                    onEpochConflict({ serverText, revision: readyRevision, merged });
                    return;
                }

                const prev = activeBinding;
                activeBinding = nextBinding;
                nextBinding.synced = true;
                setConnectionState("live");
                nextBinding.doc.transact(() => {
                    applyMinimalTextDiff(nextBinding.ytext, merged.text);
                }, "epoch-merge");
                bindViewToEpoch(nextBinding, merged.text, merged.mapCursorLine);
                destroyBinding(prev);

                const step1 = encoding.createEncoder();
                encoding.writeVarUint(step1, MSG_SYNC);
                syncProtocol.writeSyncStep1(step1, nextBinding.doc);
                sendBinaryFrame(encoding.toUint8Array(step1));
                sendBinaryFrame(encodeAwarenessFrame(nextBinding.awareness, [nextBinding.doc.clientID]));
                emitCollaborators(nextBinding);
                onEpochSynced({
                    kind: "merged",
                    text: merged.text,
                    serverText,
                    revision: readyRevision,
                });
                return;
            }

            const prev = activeBinding;
            activeBinding = nextBinding;
            nextBinding.synced = true;
            setConnectionState("live");
            bindViewToEpoch(nextBinding, serverText);
            destroyBinding(prev);

            const step1 = encoding.createEncoder();
            encoding.writeVarUint(step1, MSG_SYNC);
            syncProtocol.writeSyncStep1(step1, nextBinding.doc);
            sendBinaryFrame(encoding.toUint8Array(step1));
            sendBinaryFrame(encodeAwarenessFrame(nextBinding.awareness, [nextBinding.doc.clientID]));
            emitCollaborators(nextBinding);
            onEpochSynced({
                kind: "synced",
                text: serverText,
                serverText,
                revision: readyRevision,
            });
            return;
        }

        if (target === activeBinding && !target.synced) {
            target.synced = true;
            setConnectionState("live");
            sendBinaryFrame(encodeAwarenessFrame(target.awareness, [target.doc.clientID]));
            emitCollaborators(target);
            const currentText = target.ytext.toJSON();
            onEpochSynced({
                kind: "reconnected",
                text: currentText,
                serverText: currentText,
                revision: readyRevision,
            });
        }
    }

    const offs = [
        on(container, "pointerdown", "[data-file-editor]", () => {
            if (connectionState === "resting") {
                wakeFromResting();
            }
        }),
        on(container, "focusin", "[data-file-editor]", () => {
            if (connectionState === "resting" && !restingWhileFocused) {
                wakeFromResting();
            }
        }),
        on(container, "focusout", "[data-file-editor]", () => {
            restingWhileFocused = false;
            if (connectionState === "live" && pendingFlushBeforeClose) {
                sendJsonFrame({ type: "flush" });
            }
        }),
        ...(typeof document !== "undefined"
            ? [on.target(document, "visibilitychange", () => {
                if (document.visibilityState === "hidden" && connectionState === "live" && pendingFlushBeforeClose) {
                    sendJsonFrame({ type: "flush" });
                }
            })]
            : []),
        onOidcGrantChange(() => {
            if (!disposed && liveSupported && connectionState === "offline" && currentPath !== "") {
                preOpenFailures = 0;
                triedAuthRefresh = false;
                void connectLiveSocket();
            }
        }),
        onPageSuspend(() => {
            closeActiveSocket(WS_CLOSE_NORMAL, "page-suspend");
            if (liveSupported && currentPath !== "") {
                setConnectionState("resting");
            }
        }),
        onPageResume(() => {
            if (!disposed && liveSupported && currentPath !== "" && connectionState === "resting" && view?.hasFocus) {
                wakeFromResting();
            }
        }),
    ];

    return {
        /**
         * Open or switch the collaborative editor to a UTF-8 file snapshot.
         * @param {{
         *   readonly workspaceId: number,
         *   readonly path: string,
         *   readonly content: string,
         *   readonly kind: "markdown" | "prose" | "code",
         *   readonly prose: boolean,
         *   readonly live: boolean,
         * }} target
         */
        open({ workspaceId, path, content, kind, prose, live }) {
            if (disposed) return;
            closeActiveSocket();
            currentWorkspaceId = workspaceId;
            currentPath = path;
            currentKind = kind;
            currentProse = prose;
            liveSupported = live;
            reconnectAttempt = 0;
            preOpenFailures = 0;
            triedAuthRefresh = false;
            restingWhileFocused = false;
            pendingFlushBeforeClose = false;

            const prev = activeBinding;
            const initialBinding = createBinding(content, null);
            activeBinding = initialBinding;
            bindViewToEpoch(initialBinding, content);
            destroyBinding(prev);

            emitCollaborators(null);
            if (liveSupported) {
                void connectLiveSocket();
            } else {
                setConnectionState("offline");
            }
        },

        close() {
            liveSupported = false;
            currentPath = "";
            currentWorkspaceId = 0;
            closeActiveSocket();
            setConnectionState("offline");
            emitCollaborators(null);
        },

        /** @returns {string} */
        getValue() {
            if (view !== null) return view.state.doc.toString();
            return activeBinding?.ytext.toJSON() ?? "";
        },

        /**
         * Replace editor text cleanly (preserving cursor/scroll and syncing to Yjs when live).
         * @param {string} nextText
         * @param {{ readonly mapLine?: ((line: number) => number) | null, readonly reconnectLive?: boolean }} [options]
         */
        setValue(nextText, { mapLine = null, reconnectLive = false } = {}) {
            const binding = activeBinding;
            if (binding === null || view === null) return;
            const prevDoc = view.state.doc.toString();
            if (prevDoc !== nextText) {
                const prevPos = offsetToLineColumn(prevDoc, view.state.selection.main.head);
                const prevScroll = view.scrollDOM.scrollTop;
                binding.doc.transact(() => {
                    applyMinimalTextDiff(binding.ytext, nextText);
                }, PROGRAMMATIC_ORIGIN);
                const targetLine = mapLine !== null ? mapLine(prevPos.line) : prevPos.line;
                const nextOffset = lineColumnToOffset(nextText, targetLine, prevPos.column);
                view.dispatch({
                    selection: { anchor: nextOffset },
                    annotations: [programmaticAnnotation.of(true)],
                });
                view.scrollDOM.scrollTop = prevScroll;
            }
            if (reconnectLive && currentPath !== "" && !liveSupported) {
                liveSupported = true;
                reconnectAttempt = 0;
                preOpenFailures = 0;
                void connectLiveSocket();
            }
        },

        focus() {
            view?.focus();
        },

        /** @returns {boolean} */
        isLive() {
            return connectionState === "live" && socket !== null && socket.readyState === WS_READY_OPEN && Boolean(activeBinding?.synced);
        },

        /** @returns {"offline" | "connecting" | "live" | "resting"} */
        getState() {
            return connectionState;
        },

        /** @returns {boolean} */
        hasBufferedFrames() {
            return socket !== null && socket.bufferedAmount > 0;
        },

        /**
         * Request an immediate server-side disk flush when connected to a live room.
         * Returns `false` when not actively connected so the caller can fall back to `workspace.files.write`.
         * @returns {boolean}
         */
        requestFlush() {
            if (!this.isLive()) return false;
            return sendJsonFrame({ type: "flush" });
        },

        /** @param {string} nextPath */
        followMovedPath(nextPath) {
            if (disposed || !nextPath) return;
            currentPath = nextPath;
            if (liveSupported) {
                reconnectAttempt = 0;
                preOpenFailures = 0;
                void connectLiveSocket();
            }
        },

        dispose() {
            if (disposed) return;
            disposed = true;
            closeActiveSocket();
            for (const off of offs) off();
            if (view !== null) {
                view.destroy();
                view = null;
            }
            destroyBinding(stagingBinding);
            stagingBinding = null;
            destroyBinding(activeBinding);
            activeBinding = null;
        },
    };
}
