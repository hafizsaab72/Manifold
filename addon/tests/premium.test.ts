import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("https://new.express.adobe.com/static/add-on-sdk/sdk.js", () => ({
    ButtonType: { primary: "primary", secondary: "secondary", cancel: "cancel", close: "close" },
    Variant: { error: "error" },
    Range: { entireDocument: "entireDocument" }
}));

import { ensurePremiumAllowed, isPremiumContentFailure, PremiumContentError, usesPremiumContent } from "../src/ui/lib/premium";
import type { AddOnSdk } from "../src/ui/lib/sdk";

const pages = [
    { id: "a", name: "Page A" },
    { id: "b", name: "Page B" }
];
const meta = (premium: string[]) =>
    ["master", "a", "b"].map(id => ({ id, title: `Page ${id.toUpperCase()}`, hasPremiumContent: premium.includes(id) }));

function fakeSdk(opts: { premiumUser?: boolean; premiumPages?: string[]; button?: string; upgraded?: boolean }) {
    const showModalDialog = vi.fn(async () => ({ type: "alert", buttonType: opts.button ?? "cancel" }));
    const startPremiumUpgradeIfFreeUser = vi.fn(async () => opts.upgraded ?? false);
    const sdk = {
        app: {
            showModalDialog,
            startPremiumUpgradeIfFreeUser,
            currentUser: { isPremiumUser: async () => opts.premiumUser ?? false },
            document: { getPagesMetadata: async () => meta(opts.premiumPages ?? []) }
        }
    } as unknown as AddOnSdk;
    return { sdk, showModalDialog, startPremiumUpgradeIfFreeUser };
}

describe("premium content on export", () => {
    beforeEach(() => vi.clearAllMocks());

    it("lets free users export pages without Premium content, even if the master has some", async () => {
        const f = fakeSdk({ premiumPages: ["master"] });
        await expect(ensurePremiumAllowed(f.sdk, pages)).resolves.toBeUndefined();
        expect(f.showModalDialog).not.toHaveBeenCalled();
    });

    it("never asks Premium users", async () => {
        const f = fakeSdk({ premiumUser: true, premiumPages: ["a", "b"] });
        await expect(ensurePremiumAllowed(f.sdk, pages)).resolves.toBeUndefined();
        expect(f.showModalDialog).not.toHaveBeenCalled();
    });

    it("shows the upgrade dialog to free users and stops when they cancel", async () => {
        const f = fakeSdk({ premiumPages: ["b"], button: "cancel" });
        await expect(ensurePremiumAllowed(f.sdk, pages)).rejects.toBeInstanceOf(PremiumContentError);
        expect(f.showModalDialog).toHaveBeenCalledWith(expect.objectContaining({ variant: "error", buttonLabels: { secondary: "Upgrade" } }));
        expect(f.startPremiumUpgradeIfFreeUser).not.toHaveBeenCalled();
    });

    it("continues after an upgrade and stops when the upgrade isn't completed", async () => {
        const done = fakeSdk({ premiumPages: ["a"], button: "secondary", upgraded: true });
        await expect(ensurePremiumAllowed(done.sdk, pages)).resolves.toBeUndefined();
        const abandoned = fakeSdk({ premiumPages: ["a"], button: "secondary", upgraded: false });
        await expect(ensurePremiumAllowed(abandoned.sdk, pages)).rejects.toBeInstanceOf(PremiumContentError);
    });

    it("matches pages by title, then falls back to the whole document", () => {
        const byTitle = [{ id: "x1", title: "Page A", hasPremiumContent: false }, { id: "x2", title: "Page B", hasPremiumContent: true }];
        expect(usesPremiumContent(pages, byTitle)).toBe(true);
        expect(usesPremiumContent(pages, [{ id: "z", title: "Other", hasPremiumContent: true }])).toBe(true);
        expect(usesPremiumContent(pages, meta([]))).toBe(false);
    });

    it("recognises Adobe's entitlement error", () => {
        expect(isPremiumContentFailure(new Error("[RENDITION] USER_NOT_ENTITLED_TO_PREMIUM_CONTENT"))).toBe(true);
        expect(isPremiumContentFailure(new Error("network"))).toBe(false);
    });
});
