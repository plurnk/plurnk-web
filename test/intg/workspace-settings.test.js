import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifyWorkspaceSettings from "../workspace-settings-browser.js";

test("{§web-workspace-settings} workspace and session settings on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifyWorkspaceSettings({ t, withDaemon });
});
