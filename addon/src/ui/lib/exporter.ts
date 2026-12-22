import { Range, RenditionFormat, RenditionIntent } from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import { zipSync } from "fflate";
import { chunk, safeFileName } from "./files";
import { ensurePremiumAllowed, isPremiumContentFailure, PremiumContentError, showPremiumContentDialog } from "./premium";
import type { AddOnSdk } from "./sdk";

export type ExportFormat = "png" | "pdf";

export class ExportBlockedError extends Error {}

export function download(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * Renders the given pages and downloads one zip. PNG: one file per page. PDF: one PDF per batch of
 * pages. Needs "allow-downloads" in the manifest.
 */
export async function exportPages(
    sdk: AddOnSdk,
    pages: { id: string; name: string }[],
    format: ExportFormat,
    onProgress: (done: number, total: number) => void,
    signal: AbortSignal
): Promise<number> {
    const doc = sdk.app.document;
    if (!(await doc.exportAllowed())) {
        throw new ExportBlockedError("This document can't be downloaded right now (it may be in review). Ask the owner, then try again.");
    }
    await ensurePremiumAllowed(sdk, pages);
    // Sandbox page ids are expected to match the UI's page ids; if they don't, match by page name.
    let idFor = (page: { id: string; name: string }) => page.id;
    const renderOnce = (batch: { id: string; name: string }[]) =>
        doc.createRenditions(
            {
                range: Range.specificPages,
                pageIds: batch.map(idFor),
                format: format === "pdf" ? RenditionFormat.pdf : RenditionFormat.png
            },
            RenditionIntent.export
        );
    // Fallback for Premium content added after the check above: same dialog, then one more try.
    const render = async (batch: { id: string; name: string }[]) => {
        try {
            return await renderOnce(batch);
        } catch (error) {
            if (!isPremiumContentFailure(error)) throw error;
            if (!(await showPremiumContentDialog(sdk))) throw new PremiumContentError();
            return renderOnce(batch);
        }
    };
    const files: Record<string, Uint8Array> = {};
    const size = format === "pdf" ? 20 : 5;
    const batches = chunk(pages, size);
    let done = 0;
    for (const [b, batch] of batches.entries()) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        let renditions;
        try {
            renditions = await render(batch);
        } catch (error) {
            if (b > 0 || error instanceof PremiumContentError || isPremiumContentFailure(error)) throw error;
            const meta = await doc.getPagesMetadata({ range: Range.entireDocument });
            const byTitle = new Map(meta.map(m => [m.title, m.id]));
            idFor = page => byTitle.get(page.name) ?? page.id;
            renditions = await render(batch);
        }
        if (format === "pdf") {
            const blob = renditions[0]?.blob;
            if (blob) files[`manifold-${String(b + 1).padStart(2, "0")}.pdf`] = new Uint8Array(await blob.arrayBuffer());
        } else {
            for (const [j, r] of renditions.entries()) {
                const page = batch[j];
                const n = String(done + j + 1).padStart(3, "0");
                files[`${n}-${safeFileName(page?.name ?? "page")}.png`] = new Uint8Array(await r.blob.arrayBuffer());
            }
        }
        done += batch.length;
        onProgress(done, pages.length);
    }
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const zip = zipSync(files, { level: 0 });
    download(new Blob([zip], { type: "application/zip" }), `manifold-${format}-${pages.length}-pages.zip`);
    return Object.keys(files).length;
}
