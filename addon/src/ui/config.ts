// Per-add-on settings. Builders: change these values, not the shared components.
// Every string here is user-facing: say "add-on" (never addon/plugin) and "Adobe Express" in full.

export const ADDON_NAME = "Manifold";

/** Public help page (docs/help.html on GitHub Pages). Opens in a new tab (needs allow-popups). */
export const HELP_URL = "https://hafizsaab72.github.io/Manifold/help.html";

/** Privacy policy shown next to the consent request. */
export const PRIVACY_URL = "https://hafizsaab72.github.io/Manifold/privacy.html";

/** Backend base URL, baked in at build time from the BACKEND_URL env var. */
export const BACKEND_URL: string = __BACKEND_URL__;

export const APP_VERSION: string = __APP_VERSION__;

/**
 * Bump the version suffix whenever what you send to the server changes, so users are asked again.
 */
export const CONSENT_KEY = "consent.manifold.v1";
