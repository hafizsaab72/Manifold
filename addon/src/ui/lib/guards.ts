// Keeps panel text from ending up on the canvas. Adobe Express accepts pasted and dropped text, so
// panel labels, previews and help text must not be selectable, copyable or draggable. Form fields keep
// normal text selection and copy/paste, so typing and editing still work.

/** True for elements where the user types: inputs, text areas and contenteditable regions. */
export function isEditable(target: EventTarget | null): boolean {
    const el = target as (Element & { isContentEditable?: boolean }) | null;
    if (!el || typeof el.closest !== "function") return false;
    if (el.isContentEditable) return true;
    return Boolean(el.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']"));
}

/** The element that really received the event, looking inside Spectrum web components' shadow roots. */
function eventTarget(event: Event): EventTarget | null {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    return (path[0] as EventTarget | undefined) ?? event.target;
}

/** True when the current text selection is inside an editable field. */
function selectionIsEditable(doc: Document): boolean {
    const active = doc.activeElement;
    if (active && isEditable(active)) return true;
    const node = doc.getSelection()?.anchorNode ?? null;
    const el = node && (node.nodeType === 1 ? (node as Element) : node.parentElement);
    return isEditable(el);
}

/** Installs the guards once for the panel document. Returns a function that removes them (for tests). */
export function installCopyGuards(doc: Document = document): () => void {
    const onCopy = (event: ClipboardEvent) => {
        if (isEditable(eventTarget(event)) || selectionIsEditable(doc)) return;
        event.preventDefault();
        doc.getSelection()?.removeAllRanges();
    };
    const onDragStart = (event: DragEvent) => {
        if (isEditable(eventTarget(event))) return;
        event.preventDefault();
    };
    const onSelectStart = (event: Event) => {
        if (isEditable(eventTarget(event))) return;
        event.preventDefault();
    };
    const capture = { capture: true };
    doc.addEventListener("copy", onCopy, capture);
    doc.addEventListener("cut", onCopy, capture);
    doc.addEventListener("dragstart", onDragStart, capture);
    doc.addEventListener("selectstart", onSelectStart, capture);
    doc.documentElement.classList.add("no-copy");
    return () => {
        doc.removeEventListener("copy", onCopy, capture);
        doc.removeEventListener("cut", onCopy, capture);
        doc.removeEventListener("dragstart", onDragStart, capture);
        doc.removeEventListener("selectstart", onSelectStart, capture);
        doc.documentElement.classList.remove("no-copy");
    };
}
