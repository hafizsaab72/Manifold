import { api, ApiError } from "./api";
import { looksLikeUrl } from "./csv";

// Images are fetched through the backend proxy (allow-list http/https, size and type checks), because
// arbitrary image hosts don't send the CORS headers the Adobe Express iframe needs.

export interface LoadedImage {
    blob: Blob | null;
    error?: string;
}

/** WebP -> PNG in the panel (loadBitmapImage takes PNG or JPEG). */
async function toPngOrJpeg(blob: Blob): Promise<Blob> {
    if (blob.type === "image/png" || blob.type === "image/jpeg") return blob;
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();
    return new Promise((resolve, reject) =>
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error("convert"))), "image/png")
    );
}

/** Caches per URL for one run, so a logo shared by every record is downloaded once. */
export function createImageLoader() {
    const cache = new Map<string, Promise<LoadedImage>>();
    return (url: string, signal: AbortSignal): Promise<LoadedImage> => {
        if (!url) return Promise.resolve({ blob: null, error: "The image cell is empty, so the master image was kept." });
        if (!looksLikeUrl(url)) {
            return Promise.resolve({ blob: null, error: "The image cell isn't a web link, so the master image was kept." });
        }
        let pending = cache.get(url);
        if (!pending) {
            pending = (async (): Promise<LoadedImage> => {
                try {
                    const blob = await api.postBlob("/v1/sources/image", { url }, { signal, timeoutMs: 30_000 });
                    return { blob: await toPngOrJpeg(blob) };
                } catch (error) {
                    if (error instanceof ApiError && error.kind === "aborted") throw error;
                    const message = error instanceof ApiError ? error.message : "That image could not be loaded.";
                    return { blob: null, error: `Image not loaded: ${message}` };
                }
            })();
            cache.set(url, pending);
        }
        return pending;
    };
}
