import assert from "node:assert/strict";
import test from "node:test";
import { isImeComposing } from "../web/ime.js";

test("{§web-session-input}: isImeComposing detects standard isComposing and WebKit 229 IME keydown events", () => {
    assert.equal(isImeComposing({ isComposing: false, keyCode: 13 }), false);
    assert.equal(isImeComposing({ isComposing: false, keyCode: 27 }), false);
    assert.equal(isImeComposing({ isComposing: true, keyCode: 13 }), true);
    assert.equal(isImeComposing({ isComposing: true, keyCode: 27 }), true);
    assert.equal(isImeComposing({ isComposing: false, keyCode: 229 }), true);
    assert.equal(isImeComposing({ keyCode: 229 }), true);
    assert.equal(isImeComposing({}), false);
});
