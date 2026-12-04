import { test } from "node:test";
import { getDaemonHarness } from "../daemon-fixture.js";
import verifySessionQuestions from "../session-questions.js";

test("{§web-session-questions} session elicitation questions and settlement on the daemon", { timeout: 240_000 }, async (t) => {
    const { withDaemon } = await getDaemonHarness();
    await verifySessionQuestions({ t, withDaemon });
});
