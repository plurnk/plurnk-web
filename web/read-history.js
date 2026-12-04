import "./schema-validation.js";
import { SessionTranslator } from "./session-translator.js";
import { z } from "zod/v4";
import { withDaemonRead } from "./daemon-read.js";
import { readBodyBounded } from "./deadline.js";

// {§web-session-history} Page envelopes are daemon-owned; updates project through SessionTranslator.
const UpdateSchema = z.object({ sessionUpdate: z.string().min(1) }).passthrough();
const PageSchema = z.object({
    session: z.string().min(1),
    history: z.object({
        older: z.string().min(1).nullable().optional(),
        newer: z.string().min(1).nullable().optional(),
    }),
    updates: z.array(UpdateSchema),
});

/** @param {string} address @param {AbortSignal} signal */
export default async function readHistory(address, signal) {
    const raw = await withDaemonRead(address, signal, async (response, activeSignal) => {
        const payload = await readBodyBounded(() => response.json(), {
            signals: [activeSignal],
            onAbort: (reason) => { void response.body?.cancel(reason).catch(() => {}); },
        });
        return PageSchema.parse(payload);
    });
    const messages = SessionTranslator.projectMessages(
        /** @type {readonly import("./session-translator.js").AcpSessionUpdate[]} */ (raw.updates),
    );
    if (new Set(messages.map(({ id }) => id)).size !== messages.length) throw new Error("History page has duplicate message identities.");
    const completed = new Set(messages.flatMap((message) => message.role === "tool" && !message._meta?.plurnk ? [message.toolCallId] : []));
    const open = messages.some((message) => message.role === "assistant" && (message.toolCalls ?? []).some(({ toolCallId }) => !completed.has(toolCallId)));
    return { final: !open, older: raw.history.older ?? null, messages };
}
