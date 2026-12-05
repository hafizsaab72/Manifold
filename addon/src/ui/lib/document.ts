import { Range, RenditionFormat, RenditionIntent } from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import type { AddOnSdk } from "./sdk";

export class ExportNotAllowedError extends Error {
    constructor() {
        super("This document can't be exported, so the add-on can't read it. Ask the owner for edit access.");
        this.name = "ExportNotAllowedError";
    }
}

/**
 * Renders the current page as a PNG blob, e.g. to send to the backend after consent.
 * Checks `exportAllowed()` first, as required for documents under review.
 */
export async function renderCurrentPagePng(sdk: AddOnSdk): Promise<Blob> {
    if (!(await sdk.app.document.exportAllowed())) {
        throw new ExportNotAllowedError();
    }
    const renditions = await sdk.app.document.createRenditions(
        { range: Range.currentPage, format: RenditionFormat.png },
        RenditionIntent.preview
    );
    return renditions[0].blob;
}

/** Adds an image (Blob) to the current page. */
export async function addImageToDocument(sdk: AddOnSdk, image: Blob): Promise<void> {
    await sdk.app.document.addImage(image);
}
