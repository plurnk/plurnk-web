import { existsSync } from "node:fs";
import { after } from "node:test";
import { chromium, firefox, webkit } from "playwright";

// {§web-build} The supported browser engines tested across component and installed suites.
export const engines = [chromium, firefox, webkit];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const LOOPBACK_RETRY_DELAYS_MS = [50, 125, 250];
const hardenedPages = new WeakSet();
const hardenedContexts = new WeakSet();

/**
 * @param {string} url
 */
export function isLoopbackUrl(url) {
    if (typeof url !== "string" || !URL.canParse(url)) return false;
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
        && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
}

/**
 * @param {unknown} error
 * @param {string} url
 */
export function isLoopbackNetworkChangeError(error, url) {
    return isLoopbackUrl(url)
        && error instanceof Error
        && error.message.includes("net::ERR_NETWORK_CHANGED");
}

/**
 * Retry transient Linux netlink `net::ERR_NETWORK_CHANGED` aborts on loopback navigations
 * when concurrent host Docker containers cycle `veth` interfaces.
 * @param {import("playwright").Page} page
 */
export function hardenLoopbackPage(page) {
    if (!page || hardenedPages.has(page) || typeof page.goto !== "function" || typeof page.reload !== "function") {
        return page;
    }
    hardenedPages.add(page);
    const rawGoto = page.goto.bind(page);
    const rawReload = page.reload.bind(page);

    page.goto = async (url, gotoOptions) => {
        let attempt = 0;
        for (;;) {
            try {
                return await rawGoto(url, gotoOptions);
            } catch (error) {
                if (attempt >= LOOPBACK_RETRY_DELAYS_MS.length || !isLoopbackNetworkChangeError(error, url)) {
                    throw error;
                }
                const delayMs = LOOPBACK_RETRY_DELAYS_MS[attempt];
                attempt += 1;
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    };

    page.reload = async (reloadOptions) => {
        let attempt = 0;
        for (;;) {
            try {
                return await rawReload(reloadOptions);
            } catch (error) {
                if (attempt >= LOOPBACK_RETRY_DELAYS_MS.length || !isLoopbackNetworkChangeError(error, page.url())) {
                    throw error;
                }
                const delayMs = LOOPBACK_RETRY_DELAYS_MS[attempt];
                attempt += 1;
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
        }
    };

    return page;
}

/**
 * @param {import("playwright").BrowserContext} context
 */
export function hardenLoopbackContext(context) {
    if (!context || hardenedContexts.has(context) || typeof context.pages !== "function" || typeof context.newPage !== "function") {
        return context;
    }
    hardenedContexts.add(context);
    for (const existingPage of context.pages()) {
        hardenLoopbackPage(existingPage);
    }
    context.on("page", (page) => hardenLoopbackPage(page));
    const rawNewPage = context.newPage.bind(context);
    context.newPage = async () => hardenLoopbackPage(await rawNewPage());
    return context;
}

const MESA_EGL = "/usr/share/glvnd/egl_vendor.d/50_mesa.json";
const webkitEnv = existsSync(MESA_EGL)
    ? { ...process.env, __EGL_VENDOR_LIBRARY_FILENAMES: MESA_EGL, LIBGL_ALWAYS_SOFTWARE: "1" }
    : undefined;

/** @type {Map<import("playwright").BrowserType, (options?: import("playwright").LaunchOptions) => Promise<import("playwright").Browser>>} */
const rawLaunch = new Map(engines.map((engine) => {
    const launch = engine.launch.bind(engine);
    return [engine, (options) => launch(
        engine === webkit && webkitEnv ? { ...options, env: { ...webkitEnv, ...options?.env } } : options,
    )];
}));

/** @type {Map<import("playwright").BrowserType, Promise<import("playwright").Browser>>} */
const shared = new Map();
/** @type {Set<import("playwright").Browser>} */
const customBrowsers = new Set();

/**
 * @param {import("playwright").Browser} browser
 */
async function closeBrowserBounded(browser) {
    let timer;
    try {
        await Promise.race([
            browser.close(),
            new Promise((resolve) => {
                timer = setTimeout(resolve, 5_000);
                timer.unref?.();
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Reuse one OS browser process per engine while isolating each caller's contexts so `browser.close()` cleans up only
 * the contexts opened by that test.
 * @param {import("playwright").BrowserType} engine
 * @param {import("playwright").LaunchOptions} [options]
 */
export async function launchBrowser(engine, options) {
    const launch = rawLaunch.get(engine) ?? engine.launch.bind(engine);
    if (options && Object.keys(options).length > 0) {
        const custom = await launch(options);
        customBrowsers.add(custom);
        custom.once("disconnected", () => customBrowsers.delete(custom));
        const rawNewContext = custom.newContext.bind(custom);
        custom.newContext = async (contextOptions) => hardenLoopbackContext(await rawNewContext(contextOptions));
        const rawNewPage = custom.newPage.bind(custom);
        custom.newPage = async (pageOptions) => {
            const page = await rawNewPage(pageOptions);
            hardenLoopbackContext(page.context());
            return hardenLoopbackPage(page);
        };
        return custom;
    }
    let pending = shared.get(engine);
    if (pending) {
        const existing = await pending.catch(() => null);
        if (!existing?.isConnected()) {
            shared.delete(engine);
            pending = undefined;
        }
    }
    if (!pending) {
        pending = launch();
        shared.set(engine, pending);
    }
    const browser = await pending;
    /** @type {Set<import("playwright").BrowserContext>} */
    const contexts = new Set();
    return /** @type {any} */ ({
        browserType: () => engine,
        version: () => browser.version(),
        isConnected: () => browser.isConnected(),
        contexts: () => [...contexts],
        /** @param {import("playwright").BrowserContextOptions} [contextOptions] */
        async newContext(contextOptions) {
            const context = hardenLoopbackContext(await browser.newContext(contextOptions));
            contexts.add(context);
            context.once("close", () => contexts.delete(context));
            return context;
        },
        /** @param {import("playwright").BrowserContextOptions} [pageOptions] */
        async newPage(pageOptions) {
            const context = await this.newContext(pageOptions);
            return context.newPage();
        },
        async close() {
            await Promise.allSettled([...contexts].map((context) => context.close()));
            contexts.clear();
        },
    });
}

for (const engine of engines) {
    engine.launch = (options) => launchBrowser(engine, options);
}

export async function closeSharedBrowsers() {
    const browsers = [...shared.values()];
    const customs = [...customBrowsers];
    shared.clear();
    customBrowsers.clear();
    await Promise.allSettled([
        ...browsers.map(async (pending) => closeBrowserBounded(await pending)),
        ...customs.map((custom) => closeBrowserBounded(custom)),
    ]);
}

after(closeSharedBrowsers);
