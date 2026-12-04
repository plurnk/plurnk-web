import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySessionApproval from "../session-approval.js";

test("{§web-session-approval} session proposal review and settlement on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifySessionApproval({ t, withDaemon });
});
