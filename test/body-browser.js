import assert from "node:assert/strict";
import { chromium, firefox } from "playwright";
import { engines } from "./engines.js";
import conversationFixture from "./conversation-fixture.js";
import browserDiagnostics, { httpFailure } from "./browser-diagnostics.js";

// {§web-result-bodies} Exercise the actual renderer and request path, never a second message reducer.
export default async function verifyBodies(t) {
    const { server, url } = await conversationFixture(new URL("./body-entry.js", import.meta.url), new Map([
        ["/acp/redirect", (_request, response) => {
            response.writeHead(302, { Location: "https://elsewhere.invalid/body" });
            response.end();
        }],
    ]));
    try {
        for (const engine of engines) {
            await t.test(engine.name(), async () => {
                const browser = await engine.launch();
                try {
                    const context = await browser.newContext();
                    const checkBrowser = browserDiagnostics(context);
                    const origin = new URL(url).origin;
                    await context.addInitScript((acpOrigin) => {
                        if (location.protocol === "about:") return;
                        localStorage.setItem("plurnk_oidc_grant", JSON.stringify({
                            acpOrigin,
                            issuer: "http://idp.test",
                            clientId: "plurnk-web",
                            tokenEndpoint: "http://idp.test/token",
                            accessToken: "body-fixture-credential",
                        }));
                    }, origin);
                    const page = await context.newPage();
                    const reads = [];
                    const redirects = [];
                    page.on("request", (request) => {
                        if (request.url().includes("elsewhere.invalid")) redirects.push(request.url());
                    });
                    await page.goto(url);
                    await page.waitForFunction(() => typeof window.present === "function");
                    const address = new URL("/acp/7/9/entry?target=log%3A%2F%2F%2F1%2F2%2F3%2Fread", url).href;
                    const source = '<script>window.bodyExecuted=true</script><img src="/unasked"><form data-action="read-body">Not controls</form>';
                    let failures = 0;
                    const held = Promise.withResolvers();
                    await page.route("**/acp/**", async (route) => {
                        const request = route.request();
                        assert.equal(request.headers().authorization, "Bearer body-fixture-credential");
                        reads.push(request.url());
                        if (request.url().endsWith("/missing") && failures++ === 0) {
                            await route.fulfill({ status: 404, contentType: "application/problem+json", body: JSON.stringify({
                                type: "https://problems.plurnk.xyz/acp/entry/entry-not-found", title: "Not Found", status: 404, detail: "No entry at this address." }) });
                        } else if (request.url().endsWith("/redirect")) {
                            await route.continue();
                        } else {
                            if (request.url().endsWith("/held")) await held.promise;
                            await route.fulfill({ contentType: "text/html", body: source });
                        }
                    });
                    /** @type {any[]} */
                    const messages = [{ id: "before-result", role: "assistant", content: "Earlier content.\n\n".repeat(80) },
                        { id: "result", role: "user", content: [
                        { type: "resource_link", uri: address, mimeType: "text/html" },
                    ] }];
                    await page.evaluate((messages) => { window.messages = messages; window.present(messages); }, messages);
                    const result = page.locator('[data-message-id="result"]');
                    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
                    assert.equal(await result.locator("button, a, section, div").count(), 0);
                    assert.equal(await result.innerText(), "");
                    assert.doesNotMatch(await result.innerHTML(), /file.html|text\/html|acp\/7|status/u);
                    assert.equal(reads.length, 0, "off-screen history makes no eager entry requests");
                    await result.locator("[data-body-reference]").scrollIntoViewIfNeeded();
                    await result.locator('[data-body-state="loaded"]').waitFor();
                    assert.equal(await result.locator("[data-body-reference]").textContent(), source);
                    assert.equal(await result.locator("script, img, form").count(), 0);
                    assert.deepEqual(await page.evaluate(() => window.messages), messages, "fetched bodies never enter messages sent back to the SDK");
                    await page.evaluate(() => { window.bodyNode = document.querySelector("[data-body-reference]"); window.present(structuredClone(window.messages)); });
                    assert.equal(await page.evaluate(() => window.bodyNode === document.querySelector("[data-body-reference]")), true);
                    assert.equal(reads.length, 1);

                    const presentReference = async (value) => {
                        const replacement = structuredClone(messages);
                        replacement[1].content[0].uri = value;
                        await page.evaluate((messages) => window.present(messages), replacement);
                        await result.locator("[data-body-reference]").scrollIntoViewIfNeeded();
                    };
                    for (const refused of ["https://elsewhere.invalid/body", "javascript:alert(1)", new URL("/body", url).href.replace("://", "://user:pass@")]) {
                        await presentReference(refused);
                        await result.locator('[data-body-state="error"]').waitFor();
                        assert.equal(await result.locator("[data-body-reference]").textContent(), "Read address must be on this daemon's origin.");
                    }
                    assert.equal(reads.length, 1, "an inadmissible address issues no network request");

                    const missing = new URL("/acp/missing", url).href;
                    await presentReference(missing);
                    await result.locator('[data-body-state="error"]').waitFor();
                    assert.equal(await result.locator("[data-body-reference]").textContent(), "No entry at this address.", "the daemon's Problem, not a status line");
                    // Firefox does not log a handled fetch's HTTP refusal to the console.
                    checkBrowser(engine === firefox ? [] : [httpFailure("/acp/missing", 404)]);
                    await result.getByRole("button", { name: "Retry", exact: true }).click();
                    await result.locator('[data-body-state="loaded"]').waitFor();
                    assert.equal(reads.length, 3, "retry is explicit and performs one additional read");

                    await presentReference(new URL("/acp/redirect", url).href);
                    await result.locator('[data-body-state="error"]').waitFor();
                    assert.match(await result.locator("[data-body-reference]").textContent(), /Failed to fetch|NetworkError|Load failed/u);
                    assert.deepEqual(redirects, [], "content hydration never follows a credentialed redirect");
                    checkBrowser(engine === firefox ? [] : engine === chromium ? [
                        /^error \/body: Failed to load resource: net::ERR_FAILED$/u,
                    ] : [
                        /^error \/acp\/redirect: Failed to load resource:.*$/u,
                        /^error : Not allowed to follow a redirection while loading http:\/\/127\.0\.0\.1:\d+\/acp\/redirect$/u,
                        /^(?:exception: |error : Fetch API cannot load http:\/)\/127\.0\.0\.1:\d+\/acp\/redirect due to access control checks\.$/u,
                    ]);

                    const delayed = new URL("/acp/held", url).href;
                    const requested = page.waitForRequest(delayed);
                    const delivered = page.waitForResponse(delayed);
                    await presentReference(delayed);
                    await requested;
                    assert.equal(await result.locator("[data-body-reference]").getAttribute("aria-busy"), "true");
                    assert.equal(await result.getByRole("button").count(), 0);
                    await page.evaluate(() => window.present([{ id: "new-result", role: "tool", toolCallId: "read", content: "New receipt" }]));
                    held.resolve();
                    await (await delivered).finished();
                    await page.waitForFunction(() => !document.querySelector('[data-message-id="result"]'));
                    assert.equal(await page.locator('[data-message-id="new-result"] article').textContent(), "New receipt");
                    assert.equal(await page.locator("[data-body-reference]").count(), 0);
                    checkBrowser();
                } finally { await browser.close(); }
            });
        }
    } finally { await server.close(); }
}
