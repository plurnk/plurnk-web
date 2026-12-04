import test from "node:test";
import verifySessionDrafts from "./session-draft-browser.js";
import verifySessionObserve from "./session-observe-browser.js";
import verifySessionReconnect from "./session-reconnect-browser.js";

test("{§web-session-input} {§web-document} unsent prompt drafts survive reload in tab-ephemeral sessionStorage", { timeout: 60_000 }, verifySessionDrafts);
test("{§web-session-observer} {§web-page-shell} passive observation streams auto-recover without retrying mutations or 4xx refusals", { timeout: 90_000 }, verifySessionReconnect);
test("{§web-session-input} {§web-session-status} {§web-session-history} composer YOLO toggle, active YOLO visibility and Reading Slate scroll framing", { timeout: 90_000 }, verifySessionObserve);
