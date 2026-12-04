import test from "node:test";
import { verifyCodeHighlight, verifyUnavailableCodeHighlight } from "./code-highlight-browser.js";
import verifyContentSecurity from "./content-security-browser.js";
import verifyFootnotes from "./footnotes-browser.js";
import verifyInlineImages from "./inline-images-browser.js";
import { verifyMath, verifyUnavailableMath } from "./math-browser.js";
import { verifyMermaid, verifyUnavailableMermaid } from "./mermaid-browser.js";

test("{§web-footnote-content} native footnotes through the real conversation outlet", { timeout: 60_000 }, verifyFootnotes);
test("{§web-math-content} {§web-content-reflow} math through the real conversation outlet", { timeout: 60_000 }, verifyMath);
test("{§web-math-content} a missing math chunk preserves source, reports failure and leaves ordinary messages usable", verifyUnavailableMath);
test("{§web-code-content} {§web-conversation-content} syntax highlighting through the real conversation outlet", { timeout: 60_000 }, verifyCodeHighlight);
test("{§web-code-content} a missing highlighter chunk preserves literal code, reports failure and leaves ordinary messages usable", verifyUnavailableCodeHighlight);
test("{§web-conversation-content} {§web-browser-security} adversarial content across roles, streaming and replay", { timeout: 60_000 }, verifyContentSecurity);
test("{§web-diagram-content} {§web-content-reflow} static Mermaid images through the real conversation outlet", { timeout: 60_000 }, verifyMermaid);
test("{§web-diagram-content} unavailable diagram compilation preserves source and ordinary messages", verifyUnavailableMermaid);
test("{§web-inline-images} {§web-session-input} {§web-card-disclosure} {§web-operation-summary} {§web-result-bodies} verified raster images across transcript, lazy operation disclosures, and composer attachments", { timeout: 90_000 }, verifyInlineImages);
