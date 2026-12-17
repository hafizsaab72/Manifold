import { Range, RenditionFormat, RenditionIntent } from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import type { ElementInfo } from "../../models/DocumentSandboxApi";
import { cropRect } from "../../models/geometry";
import type { AddOnSdk } from "./sdk";

const RENDER_WIDTH = 720;
const THUMB_MAX = 96;

/**
 * Small previews of the master page's image slots, so each image field in the mapping list can be
 * recognised. One preview rendition of the master page is made in the panel (stable UI SDK API) and cut
 * into thumbnails here. Nothing leaves the panel. Returns an empty map if rendering isn't possible.
 */
export async function imageThumbnails(
    sdk: AddOnSdk,
    pageId: string,
    isCurrentPage: boolean,
    elements: ElementInfo[]
): Promise<Record<string, string>> {
    const wanted = elements.filter(e => e.kind === "image" && e.box && (e.artboard ?? 0) === 0);
    if (!wanted.length) return {};
    const doc = sdk.app.document;
    const options = {
        format: RenditionFormat.png,
        requestedSize: { width: RENDER_WIDTH }
    } as const;
    let blob: Blob | undefined;
    try {
        const renditions = await doc.createRenditions({ ...options, range: Range.specificPages, pageIds: [pageId] }, RenditionIntent.preview);
        blob = renditions[0]?.blob;
    } catch {
        if (isCurrentPage) {
            const renditions = await doc.createRenditions({ ...options, range: Range.currentPage }, RenditionIntent.preview).catch(() => []);
            blob = renditions[0]?.blob;
        }
    }
    if (!blob) return {};
    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(blob);
    } catch {
        return {};
    }
    const out: Record<string, string> = {};
    for (const el of wanted) {
        const crop = cropRect(el.box!, bitmap.width, bitmap.height);
        const scale = Math.min(1, THUMB_MAX / Math.max(crop.width, crop.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(crop.width * scale));
        canvas.height = Math.max(1, Math.round(crop.height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) continue;
        ctx.drawImage(bitmap, crop.x, crop.y, crop.width, crop.height, 0, 0, canvas.width, canvas.height);
        try {
            out[el.id] = canvas.toDataURL("image/png");
        } catch {
            // A tainted canvas can't be read; the list still shows the position and size.
        }
    }
    bitmap.close?.();
    return out;
}
