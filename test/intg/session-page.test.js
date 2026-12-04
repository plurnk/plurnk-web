import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySessionPage from "../session-browser.js";

test("{§web-session-observer} {§web-session-status} session page observation and lifecycle on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifySessionPage({ t, withDaemon });
});
