import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySessionInput from "../session-input.js";

test("{§web-session-input} session composer, attachments, and input lifecycle on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifySessionInput({ t, withDaemon });
});
