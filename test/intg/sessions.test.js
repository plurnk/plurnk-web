import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySessions from "../sessions-browser.js";

test("{§web-directory-documents} {§web-search} sessions, workspaces, and search directory on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon, consumer, webPackage } = await getDaemonHarness();
    await verifySessions({ t, consumer, withDaemon, webPackage });
});
