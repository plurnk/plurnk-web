import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySessionCommands from "../session-commands.js";

test("{§web-session-commands} {§web-workspace-settings} session slash commands and model controls on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifySessionCommands({ t, withDaemon });
});
