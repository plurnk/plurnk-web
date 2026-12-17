// {§web-session-input} Suppress application keyboard shortcuts and Enter/Escape actions during active IME composition, including WebKit's post-compositionend keyCode 229 keydown sentinel.
/** @param {{ readonly isComposing?: boolean, readonly keyCode?: number }} event */
export function isImeComposing(event) {
    return event.isComposing === true || event.keyCode === 229;
}
