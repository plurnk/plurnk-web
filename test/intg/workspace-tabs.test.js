import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifyWorkspaceTabs from "../workspace-tabs-browser.js";

test("{§web-workspace-tabs} live intra-workspace session tabs on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifyWorkspaceTabs({ t, withDaemon });
});
