import { ActionButton } from "@swc-react/action-button";
import { Button } from "@swc-react/button";
import React, { useEffect, useRef, useState } from "react";
import { StatusBanner } from "../shared";
import { useStore } from "../state";

const OPEN_EVENT = "manifold:start-over";

/** Opens the Start over dialog from anywhere in the panel (e.g. the Review screen). */
export function requestStartOver(): void {
    window.dispatchEvent(new Event(OPEN_EVENT));
}

/**
 * Header control for starting a fresh workflow at any step (Adobe review: a Start over / Create new option
 * after generating, plus Reset all, both confirmed first). Generated pages are never removed.
 */
export function StartOver() {
    const store = useStore();
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [done, setDone] = useState<string | null>(null);
    const dialog = useRef<HTMLDivElement>(null);

    const hasWork = Boolean(store.data || store.binding || store.scan || store.doc?.master || store.doc?.generated.length);

    useEffect(() => {
        const onOpen = () => setOpen(true);
        window.addEventListener(OPEN_EVENT, onOpen);
        return () => window.removeEventListener(OPEN_EVENT, onOpen);
    }, []);

    useEffect(() => {
        if (!open) return;
        dialog.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !busy) setOpen(false);
        };
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [open, busy]);

    if (!hasWork && !open && !done) return null;

    const generated = store.doc?.generated.length ?? 0;
    const keepNote = generated
        ? `The ${generated} ${generated === 1 ? "page" : "pages"} you already generated stay in the document unchanged. Delete them in Adobe Express if you don't need them.`
        : "Pages you already generated stay in the document unchanged.";

    const startOver = () => {
        store.startOver();
        setOpen(false);
        setDone("Started over. Choose your data and master page.");
    };

    const resetAll = async () => {
        setBusy(true);
        const res = await store.resetAll();
        setBusy(false);
        setOpen(false);
        setDone(res.ok ? "Everything was reset. Choose your data and master page." : "Reset, but the saved mapping couldn't be removed from the master page. Open the master page and try Reset all again.");
    };

    return (
        <>
            {hasWork ? (
                <ActionButton quiet size="s" onClick={() => setOpen(true)}>
                    Start over
                </ActionButton>
            ) : null}
            {done && !open ? (
                <div className="startover__toast">
                    <StatusBanner kind="info" message={done} onDismiss={() => setDone(null)} />
                </div>
            ) : null}
            {open ? (
                <div className="modal" role="presentation" onClick={() => !busy && setOpen(false)}>
                    <div
                        ref={dialog}
                        className="modal__card"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="startover-title"
                        onClick={event => event.stopPropagation()}
                    >
                        <h2 id="startover-title" className="modal__title">
                            Start over?
                        </h2>
                        <p className="small">
                            <strong>Start over</strong> clears the data and mapping in this panel so you can pick a new master page or
                            dataset. Your saved mapping stays on the master page.
                        </p>
                        <p className="small">
                            <strong>Reset all</strong> also removes the saved mapping (from the master page and our server), the run
                            history and your generation settings.
                        </p>
                        <p className="small muted">{keepNote}</p>
                        <div className="stack">
                            <Button variant="accent" data-autofocus disabled={busy} onClick={startOver}>
                                Start over
                            </Button>
                            <Button variant="negative" treatment="outline" disabled={busy} onClick={() => void resetAll()}>
                                {busy ? "Resetting..." : "Reset all"}
                            </Button>
                            <Button variant="secondary" treatment="outline" disabled={busy} onClick={() => setOpen(false)}>
                                Cancel
                            </Button>
                        </div>
                    </div>
                </div>
            ) : null}
        </>
    );
}
