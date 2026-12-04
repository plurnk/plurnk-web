import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySessionHistory from "../session-history.js";

test("{§web-session-history} session history pagination and gap recovery on the daemon", { timeout: 180_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifySessionHistory({ t, withDaemon });
});
