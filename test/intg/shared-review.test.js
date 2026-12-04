import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySharedReview from "../shared-review.js";

test("{§web-session-approval} {§web-session-questions} shared browser and terminal gate settlement on the daemon", { timeout: 300_000 }, async (t) => {
    const { withDaemon, consumer } = await getDaemonHarness();
    await verifySharedReview({ t, withDaemon, consumer });
});
