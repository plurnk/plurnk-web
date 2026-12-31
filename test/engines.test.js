import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import browserDiagnostics from "./browser-diagnostics.js";
import {
    hardenLoopbackContext,
    hardenLoopbackPage,
    isLoopbackNetworkChangeError,
    isLoopbackUrl,
} from "./engines.js";

test("{§web-build} loopback navigation retries transient Linux netlink ERR_NETWORK_CHANGED without masking non-loopback or connection failures", async () => {
    assert.equal(isLoopbackUrl("http://127.0.0.1:4123/files/ws"), true);
    assert.equal(isLoopbackUrl("http://localhost:8080/"), true);
    assert.equal(isLoopbackUrl("https://[::1]:9443/~/"), true);
    assert.equal(isLoopbackUrl("http://web.test/~/"), false);
    assert.equal(isLoopbackUrl("about:blank"), false);

    assert.equal(
        isLoopbackNetworkChangeError(new Error("page.goto: net::ERR_NETWORK_CHANGED at http://127.0.0.1:4123/"), "http://127.0.0.1:4123/"),
        true,
    );
    assert.equal(
        isLoopbackNetworkChangeError(new Error("page.goto: net::ERR_CONNECTION_REFUSED"), "http://127.0.0.1:4123/"),
        false,
    );
    assert.equal(
        isLoopbackNetworkChangeError(new Error("page.goto: net::ERR_NETWORK_CHANGED"), "http://web.test/"),
        false,
    );

    let gotoCalls = 0;
    let reloadCalls = 0;
    let currentUrl = "about:blank";
    const fakePage = /** @type {any} */ ({
        url: () => currentUrl,
        async goto(/** @type {string} */ target) {
            gotoCalls += 1;
            if (gotoCalls <= 2) {
                throw new Error(`page.goto: net::ERR_NETWORK_CHANGED\nCall log:\n  - navigating to "${target}"`);
            }
            currentUrl = target;
            return { ok: () => true };
        },
        async reload() {
            reloadCalls += 1;
            if (reloadCalls === 1) {
                throw new Error("page.reload: net::ERR_NETWORK_CHANGED");
            }
            return { ok: () => true };
        },
    });

    hardenLoopbackPage(fakePage);
    hardenLoopbackPage(fakePage);

    const response = await fakePage.goto("http://127.0.0.1:19876/files/demo");
    assert.equal(response.ok(), true);
    assert.equal(gotoCalls, 3);

    const reloaded = await fakePage.reload();
    assert.equal(reloaded.ok(), true);
    assert.equal(reloadCalls, 2);

    let externalCalls = 0;
    const externalPage = hardenLoopbackPage(/** @type {any} */ ({
        url: () => "http://web.test/",
        async goto() {
            externalCalls += 1;
            throw new Error("page.goto: net::ERR_NETWORK_CHANGED");
        },
        async reload() {
            return null;
        },
    }));
    await assert.rejects(() => externalPage.goto("http://web.test/"), /ERR_NETWORK_CHANGED/u);
    assert.equal(externalCalls, 1);
});

test("{§web-browser-security} browserDiagnostics ignores transient loopback ERR_NETWORK_CHANGED console noise while reporting external or real errors", () => {
    const pages = [{ url: () => "http://127.0.0.1:4321/~/demo" }];
    const emitter = new EventEmitter();
    const fakeContext = Object.assign(emitter, {
        browser: () => ({ browserType: () => ({ name: () => "chromium" }) }),
        pages: () => pages,
        async newPage() {
            return pages[0];
        },
    });
    hardenLoopbackContext(/** @type {any} */ (fakeContext));
    const checkBrowser = browserDiagnostics(/** @type {any} */ (fakeContext));

    emitter.emit("console", {
        type: () => "error",
        location: () => ({ url: "http://127.0.0.1:4321/files/demo" }),
        text: () => "Failed to load resource: net::ERR_NETWORK_CHANGED",
    });
    emitter.emit("console", {
        type: () => "error",
        location: () => ({ url: "" }),
        text: () => "Failed to load resource: net::ERR_NETWORK_CHANGED",
    });
    checkBrowser();

    emitter.emit("console", {
        type: () => "error",
        location: () => ({ url: "http://web.test/assets/app.js" }),
        text: () => "Failed to load resource: net::ERR_NETWORK_CHANGED",
    });
    assert.throws(() => checkBrowser(), /unexpected browser warnings, errors or exceptions/u);
});
