import { ButtonType, Range, Variant } from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import type { AddOnSdk } from "./sdk";

/** The user has no Premium plan, the pages use Premium content, and they chose not to upgrade. */
export class PremiumContentError extends Error {
    constructor() {
        super(
            "Nothing was downloaded. These pages use assets that are only included in the Adobe Express Premium plan. Replace them or upgrade, then export again." // wording-ok: Adobe's own plan
        );
        this.name = "PremiumContentError";
    }
}

/** Adobe Express rejects an export with this text when a free user exports Premium content. */
export function isPremiumContentFailure(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return message.includes("USER_NOT_ENTITLED_TO_PREMIUM_CONTENT");
}

/** True when any page about to be exported uses Premium content. */
export function usesPremiumContent(
    pages: { id: string; name: string }[],
    metadata: { id: string; title: string; hasPremiumContent: boolean }[]
): boolean {
    const ids = new Set(pages.map(p => p.id));
    const names = new Set(pages.map(p => p.name));
    let matched = metadata.filter(m => ids.has(m.id));
    if (matched.length < pages.length) matched = metadata.filter(m => ids.has(m.id) || names.has(m.title));
    // Pages that can't be matched one by one: judge by the whole document rather than miss one.
    if (matched.length < pages.length) matched = metadata;
    return matched.some(m => m.hasPremiumContent);
}

/** Adobe's "export failed" dialog with the upgrade option. Resolves true once the user is entitled. */
export async function showPremiumContentDialog(sdk: AddOnSdk): Promise<boolean> {
    const result = await sdk.app.showModalDialog({
        variant: Variant.error,
        title: "Export failed",
        description:
            "Sorry, we weren't able to export your design because some assets are only included in the Premium plan. Try replacing them with other assets, or upgrade to a Premium plan.", // wording-ok: Adobe's own dialog text
        buttonLabels: { secondary: "Upgrade" }
    });
    if (result.buttonType !== ButtonType.secondary) return false;
    return sdk.app.startPremiumUpgradeIfFreeUser();
}

/** Call before exporting: free users with Premium content on these pages get the upgrade dialog. */
export async function ensurePremiumAllowed(sdk: AddOnSdk, pages: { id: string; name: string }[]): Promise<void> {
    if (await sdk.app.currentUser.isPremiumUser()) return;
    const metadata = await sdk.app.document.getPagesMetadata({ range: Range.entireDocument });
    if (!usesPremiumContent(pages, metadata)) return;
    if (!(await showPremiumContentDialog(sdk))) throw new PremiumContentError();
}
