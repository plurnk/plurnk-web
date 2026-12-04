import test from "node:test";
import verifyApproval from "./approval-browser.js";
import verifyCommands from "./commands-browser.js";
import verifyHistory from "./history-browser.js";
import verifyInteractions from "./interaction-browser.js";
import verifySessionCards from "./session-cards-browser.js";

test("{§web-session-history} opaque read-only paging through the official SDK", { timeout: 90_000 }, verifyHistory);
test("{§web-session-commands} isolated command delivery and literal results", { timeout: 60_000 }, verifyCommands);
test("{§web-session-approval} native review controls project complete SDK gate sets", { timeout: 60_000 }, verifyApproval);
test("{§web-session-questions} native and JSON answers preserve the full response contract", { timeout: 60_000 }, verifyInteractions);
test("{§web-session-directory} {§web-workspace-archive} {§web-session-archive} two-line cards retain native links, lineage and disclosure without a browser controller", { timeout: 60_000 }, verifySessionCards);
