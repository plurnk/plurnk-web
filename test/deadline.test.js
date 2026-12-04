import assert from "node:assert/strict";
import { test } from "node:test";
import {
    boundedFetch,
    createDeadline,
    nextTask,
    raceAbort,
    readBodyBounded,
    settleAcceptedResponse,
} from "../web/deadline.js";
import {
    createPageDepartureError,
    isPageDeparture,
    visitSignal,
} from "../web/page-lifetime.js";

test("{§web-session-observer} createDeadline and raceAbort bound unresponsive promises and clean up listeners", { timeout: 10_000 }, async () => {
    const parent = new AbortController();
    let timedOutCount = 0;
    const deadline = createDeadline([parent.signal], 30, () => {
        timedOutCount += 1;
    });

    const neverSettles = new Promise(() => {});
    await assert.rejects(
        raceAbort(neverSettles, deadline.signal),
        (err) => err instanceof DOMException && err.name === "TimeoutError",
    );
    assert.equal(deadline.timedOut, true);
    assert.equal(timedOutCount, 1);
    deadline.cleanup();

    // Caller abort settles raceAbort without disturbing underlying shared flight.
    let sharedSettled = false;
    const sharedFlight = new Promise((resolve) => {
        const timer = setTimeout(() => {
            sharedSettled = true;
            resolve("shared-ok");
        }, 25);
        void timer;
    });
    const callerAbort = new AbortController();
    callerAbort.abort(new DOMException("Caller cancelled.", "AbortError"));
    await assert.rejects(
        raceAbort(sharedFlight, callerAbort.signal),
        (err) => err instanceof DOMException && err.name === "AbortError",
    );
    assert.equal(await sharedFlight, "shared-ok");
    assert.equal(sharedSettled, true);
});

test("{§web-session-observer} boundedFetch enforces pure-JS openTimeoutMs even when fetchImpl ignores signal.abort()", { timeout: 10_000 }, async () => {
    let signalAborted = false;
    const unresponsiveFetch = /** @type {typeof globalThis.fetch} */ ((_input, init) => {
        init?.signal?.addEventListener("abort", () => {
            signalAborted = true;
        }, { once: true });
        // Deliberately never settles even after signal aborts (simulating wedged IPC).
        return new Promise(() => {});
    });

    await assert.rejects(
        boundedFetch("http://127.0.0.1:1/acp", {}, { fetchImpl: unresponsiveFetch, openTimeoutMs: 30 }),
        (err) => err instanceof DOMException && err.name === "TimeoutError",
    );
    assert.equal(signalAborted, true);
});

test("{§web-result-bodies} readBodyBounded and settleAcceptedResponse bound stalled streams and drain 202/204 bodies", { timeout: 10_000 }, async () => {
    let bodyCancelled = false;
    await assert.rejects(
        readBodyBounded(
            () => new Promise(() => {}),
            {
                timeoutMs: 25,
                onAbort: () => { bodyCancelled = true; },
            },
        ),
        (err) => err instanceof DOMException && err.name === "TimeoutError",
    );
    assert.equal(bodyCancelled, true);

    const accepted = new Response("", { status: 202, headers: { "x-acp": "ok" } });
    const settled = await settleAcceptedResponse(accepted, 100);
    assert.equal(settled.status, 202);
    assert.equal(settled.body, null, "null body prevents SDK response.body.cancel() from resetting WebKit keep-alive sockets");
    assert.equal(settled.headers.get("x-acp"), "ok");

    await nextTask();
    const depErr = createPageDepartureError();
    assert.equal(isPageDeparture(depErr), true);
    assert.equal(isPageDeparture(new DOMException("Not departure", "AbortError")), false);
    assert.equal(visitSignal().aborted, false);
});
