import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Piscina } from "piscina";
import createModule from "../src/module.js";
import { RequestError, sameOriginRequest } from "../src/http.js";

/**
 * @param {import("node:test").TestContext} t
 * @param {Record<string, string>} [overrides]
 * @param {{ requireAuth?: boolean, scopesSupported?: readonly string[], verify?: (token: string) => Promise<unknown> }} [options]
 */
async function fixture(t, overrides = {}, { requireAuth = false, scopesSupported, verify } = {}) {
    const original = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    const module = createModule();
    for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    const claims = /** @type {const} */ ({ subject: "operator", clientId: "plurnk-web", scopes: ["openid"] });
    const credentials = {
        face: () => requireAuth
            ? {
                issuer: () => "http://test.invalid",
                ...(scopesSupported !== undefined ? { scopesSupported } : {}),
            }
            : null,
        verify: verify ?? (async (token) => token === "valid" ? claims : null),
    };
    let handler;
    await module.setup({ credentials });
    await module.start({
        credentials,
        registerHttpRoute(_prefix, serve) { handler = serve; },
    });
    const errors = [];
    const server = createServer((req, res) => {
        void handler(req, res).catch((error) => { errors.push(error); res.writeHead(500); res.end(); });
    });
    t.after(async () => {
        await module.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        assert.deepEqual(errors, [], "unexpected handler failures");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (source, init = {}) => {
        const headers = { "content-type": "application/json", origin: base, ...init.headers };
        if (init.omitOrigin) delete headers.origin;
        return fetch(`${base}/render/mermaid`, {
            method: "POST",
            body: JSON.stringify({ source }),
            ...init,
            headers,
        });
    };
    return { base, module, post, errors };
}

const simple = "flowchart LR\n A[Client] --> B[Daemon]";
const dense = "flowchart LR\n" + Array.from({ length: 60 }, (_, a) =>
    Array.from({ length: a }, (_, b) => ` N${a} --> N${b}`).join("\n")).join("\n");

async function problem(response, status, message) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get("content-type"), "application/problem+json");
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.status, status);
    assert.match(body.detail, message);
    return response;
}

test("{§web-diagram-service} the module compiles JSON source to a private standalone image", async (t) => {
    const { post } = await fixture(t);
    const image = await post(simple);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/svg+xml");
    assert.equal(image.headers.get("cache-control"), "no-store");
    assert.equal(image.headers.get("x-content-type-options"), "nosniff");
    assert.match(image.headers.get("content-security-policy"), /^sandbox; default-src 'none';/u);
    const svg = await image.text();
    assert.match(svg, /^<svg\b/u);
    assert.match(svg, /@media\(prefers-color-scheme:dark\)\{:root\{--ondine-bg:#181c25;[^}]*--ondine-line:#c2cfe0;/u, "compiled SVG embeds dark-mode --ondine-* contrast variables");
    assert.match(svg, /Client/u);
    assert.match(svg, /Daemon/u);
    assert.equal(Buffer.byteLength(svg), Number(image.headers.get("content-length")));
    for (const [source, expected] of /** @type {const} */ ([
        ["sequenceDiagram\n  Browser->>Daemon: resume", /Browser/u],
        ["stateDiagram-v2\n  [*] --> Running\n  Running --> Completed", /Running/u],
        ["erDiagram\n  WORKSPACE ||--o{ SESSION : owns", /WORKSPACE/u],
        ["classDiagram\n  class SessionAgent {\n    +resume()\n  }", /SessionAgent/u],
        ["xychart-beta\n  x-axis [t1, t2]\n  bar [3, 7]", /<svg\b/u],
    ])) {
        const rendered = await post(source);
        assert.equal(rendered.status, 200, source);
        assert.match(await rendered.text(), expected);
    }
});

test("{§web-diagram-service} HTTP admission enforces same-origin Origin + Sec-Fetch-Site and rejects forms and malformed input", async (t) => {
    const { base, post } = await fixture(t);
    for (const method of ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]) {
        const response = await fetch(`${base}/render/mermaid`, { method });
        assert.equal(response.status, 405);
        assert.equal(response.headers.get("allow"), "POST");
        assert.equal(response.headers.get("access-control-allow-origin"), null);
        if (method === "HEAD") assert.equal(await response.text(), "");
        else await problem(response, 405, /Use POST/u);
    }
    // Missing or mismatched Origin is rejected with 403
    await problem(await post(simple, { omitOrigin: true }), 403, /Same-origin/u);
    await problem(await post(simple, { headers: { origin: "https://evil.example" } }), 403, /Same-origin/u);
    for (const site of ["cross-site", "same-site"]) {
        await problem(await post(simple, { headers: { "sec-fetch-site": site } }), 403, /Same-origin/u);
    }
    for (const allowedSite of ["same-origin", "none"]) {
        const ok = await post(simple, { headers: { "sec-fetch-site": allowedSite } });
        assert.equal(ok.status, 200, allowedSite);
        await ok.text();
    }
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/json; charset=latin1"]) {
        await problem(await post(simple, { headers: { "content-type": type } }), 415, /UTF-8 application\/json/u);
    }
    for (const body of ["{", Buffer.from([0xff])]) await problem(await post(simple, { body }), 400, /Invalid diagram JSON/u);
    for (const body of ["null", "[]", '"a"', "{}", '{"source":2}', '{"source":"a","other":1}']) {
        await problem(await post(simple, { body }), 400, /Expected a source string/u);
    }
    await problem(await post("x".repeat(Number(process.env.PLURNK_WEB_DIAGRAM_INPUT_BYTES))), 413, /source exceeds/u);
    const valid = await post(simple, { headers: { "content-type": 'Application/JSON; charset="UTF-8"', "sec-fetch-site": "same-origin" } });
    assert.equal(valid.status, 200);
    await valid.text();
});

test("{§web-diagram-service} loopback reverse-proxy X-Forwarded-Host admission aligns with @plurnk/plurnk-contracts and rejects non-loopback spoofing", async (t) => {
    const { base, post } = await fixture(t);
    for (const [label, headers] of /** @type {const} */ ([
        ["https default port", { origin: "https://bot.example.com", "x-forwarded-host": "bot.example.com", "sec-fetch-site": "same-origin" }],
        ["multi-hop forwarded host", { origin: "https://bot.example.com", "x-forwarded-host": "bot.example.com, internal.proxy", "sec-fetch-site": "same-origin" }],
        ["case and default :443 normalization", { origin: "https://bot.example.com", "x-forwarded-host": "BOT.Example.COM:443", "sec-fetch-site": "same-origin" }],
        ["explicit custom port", { origin: "https://bot.example.com:8443", "x-forwarded-host": "bot.example.com:8443", "sec-fetch-site": "none" }],
    ])) {
        const res = await post(simple, { headers });
        assert.equal(res.status, 200, label);
        assert.match(await res.text(), /^<svg\b/u, label);
    }

    for (const [label, headers] of /** @type {const} */ ([
        ["mismatched origin against X-Forwarded-Host", { origin: "https://evil.example", "x-forwarded-host": "bot.example.com" }],
        ["loopback origin rejected when X-Forwarded-Host names public host", { origin: base, "x-forwarded-host": "bot.example.com" }],
        ["null origin rejected", { origin: "null", "x-forwarded-host": "bot.example.com" }],
        ["cross-site rejected even with matching X-Forwarded-Host", { origin: "https://bot.example.com", "x-forwarded-host": "bot.example.com", "sec-fetch-site": "cross-site" }],
        ["crafted X-Forwarded-Host path rejected", { origin: "https://bot.example.com", "x-forwarded-host": "bot.example.com/extra" }],
    ])) {
        const rejected = await post(simple, { headers });
        assert.equal(rejected.status, 403, label);
        await problem(rejected, 403, /Same-origin/u);
    }

    for (const remoteAddress of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
        assert.doesNotThrow(() => sameOriginRequest({
            headers: { host: "127.0.0.1:1066", "x-forwarded-host": "bot.example.com", origin: "https://bot.example.com", "sec-fetch-site": "same-origin" },
            socket: { remoteAddress },
        }), `loopback socket ${remoteAddress} honors X-Forwarded-Host`);
    }
    assert.throws(
        () => sameOriginRequest({
            headers: { host: "daemon.example.com:1066", "x-forwarded-host": "evil.example", origin: "https://evil.example", "sec-fetch-site": "same-origin" },
            socket: { remoteAddress: "203.0.113.5" },
        }),
        (error) => error instanceof RequestError && error.status === 403,
        "non-loopback sockets ignore spoofed X-Forwarded-Host",
    );
    assert.doesNotThrow(() => sameOriginRequest({
        headers: { host: "daemon.example.com:1066", "x-forwarded-host": "evil.example", origin: "https://daemon.example.com:1066", "sec-fetch-site": "same-origin" },
        socket: { remoteAddress: "203.0.113.5" },
    }), "non-loopback sockets continue comparing Origin against Host");
});

test("{§web-diagram-service} {§web-oidc} published credential authority enforces admitBearerRequest with WWW-Authenticate challenge and admits files-scoped principals", async (t) => {
    const { post } = await fixture(t, {}, {
        requireAuth: true,
        scopesSupported: ["openid", "acp", "files:read", "files:write"],
        verify: async (token) => {
            if (token === "valid") return { subject: "operator", clientId: "plurnk-web", scopes: ["openid", "acp"] };
            if (token === "files-ro") return { subject: "reader", clientId: "plurnk-web", scopes: ["openid", "files:read:7"] };
            if (token === "files-rw") return { subject: "writer", clientId: "plurnk-web", scopes: ["openid", "files:write:7"] };
            return null;
        },
    });
    for (const authorization of ["", "Basic dXNlcjpwYXNz", "Bearer ", "Bearer invalid"]) {
        const headers = authorization ? { authorization } : {};
        const response = await problem(await post(simple, { headers }), 401, /bearer token/iu);
        assert.equal(response.headers.get("location"), null);
        assert.match(response.headers.get("www-authenticate") ?? "", /^Bearer realm="plurnk"/u);
    }
    for (const token of ["valid", "files-ro", "files-rw"]) {
        const response = await post(simple, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(response.status, 200, token);
        assert.match(await response.text(), /<svg/u);
    }
});

test("{§web-diagram-service} invalid syntax and compiler limits fail explicitly without poisoning later rendering", async (t) => {
    const { post } = await fixture(t, { PLURNK_WEB_DIAGRAM_EDGES: "1" });
    await problem(await post("flowchart WRONG\n A-->B"), 422, /Lexical error on line 1\. Unrecognized text\./u);
    await problem(await post("unsupported\n A-->B"), 422, /No diagram type detected/u);
    await problem(await post("flowchart LR\n A-->B\n B-->C"), 422, /edge/iu);
    const valid = await post(simple);
    assert.equal(valid.status, 200);
    await valid.text();
    const limited = await fixture(t, { PLURNK_WEB_DIAGRAM_OUTPUT_BYTES: "64" });
    await problem(await limited.post(simple), 422, /output|limit/iu);
});

test("{§web-diagram-service} a slow compiler leaves HTTP responsive, times out and frees its admission", { timeout: 10_000 }, async (t) => {
    const { base, post } = await fixture(t, { PLURNK_WEB_DIAGRAM_THREADS: "1", PLURNK_WEB_DIAGRAM_PENDING: "1", PLURNK_WEB_DIAGRAM_TIMEOUT_MS: "250" });
    const started = Promise.withResolvers();
    const run = Piscina.prototype.run;
    t.mock.method(Piscina.prototype, "run", /** @this {any} */ function (input, options) {
        const result = run.call(this, input, input.source === dense ? { ...options, filename: new URL("./stalled-compiler.js", import.meta.url).href } : options);
        started.resolve();
        return result;
    });
    let settled = false;
    const slow = post(dense).then((response) => { settled = true; return response; });
    await started.promise;
    const home = await fetch(base);
    assert.equal(home.status, 200, "ordinary HTTP works while compilation is pending");
    await home.text();
    assert.equal(settled, false);
    await problem(await post(simple), 429, /busy/u);
    await problem(await slow, 408, /timed out/u);
    const next = await post(simple);
    assert.equal(next.status, 200);
    await next.text();
});

test("{§web-diagram-service} concurrent requests queue without sharing output", async (t) => {
    const { post } = await fixture(t, { PLURNK_WEB_DIAGRAM_THREADS: "1" });
    const outputs = await Promise.all(Array.from({ length: 8 }, async (_, index) => {
        const response = await post(`flowchart LR\n A[unique-${index}] --> B[Done]`);
        assert.equal(response.status, 200);
        return response.text();
    }));
    for (const [index, output] of outputs.entries()) {
        assert.match(output, new RegExp(`unique-${index}`, "u"));
        assert.equal((output.match(/unique-\d/gu) ?? []).length, 1);
    }
});

test("{§web-diagram-service} disconnect and shutdown terminate compilation without orphaning requests", { timeout: 10_000 }, async (t) => {
    const { post, module } = await fixture(t, { PLURNK_WEB_DIAGRAM_THREADS: "1", PLURNK_WEB_DIAGRAM_TIMEOUT_MS: "5000" });
    const run = Piscina.prototype.run;
    let started = Promise.withResolvers();
    let cancelled = Promise.withResolvers();
    t.mock.method(Piscina.prototype, "run", /** @this {any} */ function (input, options) {
        const task = run.call(this, input, options);
        void task.then(() => cancelled.resolve(), () => cancelled.resolve());
        started.resolve();
        return task;
    });
    const controller = new AbortController();
    const lost = post(dense, { signal: controller.signal });
    const rejected = assert.rejects(lost, { name: "AbortError" });
    await started.promise;
    controller.abort();
    await rejected;
    await cancelled.promise;
    const valid = await post(simple);
    assert.equal(valid.status, 200);
    await valid.text();
    started = Promise.withResolvers();
    cancelled = Promise.withResolvers();
    const closing = post(dense);
    await started.promise;
    await module.close();
    await problem(await closing, 503, /stopping/u);
    await problem(await post(simple), 503, /The PLURNK service is shutting down\./u);
});

test("{§web-diagram-service} unexpected compiler failures retain their cause and release admission", async (t) => {
    const { post, errors } = await fixture(t, { PLURNK_WEB_DIAGRAM_PENDING: "1" });
    const failure = new Error("compiler fixture failed", { cause: new Error("original failure") });
    t.mock.method(Piscina.prototype, "run", async () => { throw failure; }, { times: 1 });
    const rejected = await post(simple);
    assert.equal(rejected.status, 500);
    await rejected.text();
    assert.equal(errors.shift(), failure, "the host receives the original error, not a syntax error or an empty image");
    const next = await post(simple);
    assert.equal(next.status, 200);
    await next.text();
});

test("{§web-route-settlement} compiler cleanup failure still drains in-flight bearer verification first", async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const order = [];
    const module = createModule();
    let handler;
    await module.start({
        credentials: {
            face: () => ({ issuer: () => "http://test.invalid" }),
            async verify(token) {
                if (token === "warmup") return { sub: "operator" };
                entered.resolve();
                await release.promise;
                order.push("verify.settled");
                return null;
            },
        },
        registerHttpRoute(_prefix, serve) { handler = serve; },
    });
    const server = createServer((req, res) => { void handler(req, res); });
    t.after(() => new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
    }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    const warmup = await fetch(`${base}/render/mermaid`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            origin: base,
            authorization: "Bearer warmup",
        },
        body: JSON.stringify({ source: simple }),
    });
    assert.equal(warmup.status, 200);
    await warmup.text();
    const response = fetch(`${base}/render/mermaid`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            origin: base,
            authorization: "Bearer probe",
        },
        body: JSON.stringify({ source: simple }),
    });
    await entered.promise;
    const failure = new Error("compiler cleanup failed");
    const destroy = Piscina.prototype.destroy;
    t.mock.method(Piscina.prototype, "destroy", /** @this {any} */ async function () {
        await destroy.call(this);
        throw failure;
    }, { times: 1 });
    let closedSettled = false;
    const closed = assert.rejects(async () => { await module.close(); }, (error) => error === failure)
        .then(() => { closedSettled = true; });
    try {
        await setImmediate();
        assert.equal(closedSettled, false, "module.close must wait for admitted verify even after compiler cleanup throws");
        assert.deepEqual(order, []);
    } finally {
        release.resolve();
    }
    assert.equal((await response).status, 401);
    await closed;
    assert.deepEqual(order, ["verify.settled"]);
});

test("{§web-diagram-service} idle compiler threads retire automatically after rendering completes", { timeout: 10_000 }, async (t) => {
    const { post } = await fixture(t, { PLURNK_WEB_DIAGRAM_THREADS: "1" });
    /** @type {Piscina | null} */
    let pool = null;
    const run = Piscina.prototype.run;
    t.mock.method(Piscina.prototype, "run", /** @this {Piscina} */ function (input, options) {
        pool = this;
        return run.call(this, input, options);
    });

    const first = await post(simple);
    assert.equal(first.status, 200);
    await first.text();
    assert.ok(pool !== null, "pool was constructed on first render");

    const deadline = Date.now() + 5_000;
    while (pool.threads.length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(pool.threads.length, 0, "idle diagram worker retired cleanly without leaving a pinned V8 isolate");

    // Subsequent render spawns cleanly after idle retirement.
    const second = await post(simple);
    assert.equal(second.status, 200);
    assert.match(await second.text(), /^<svg\b/u);
});
