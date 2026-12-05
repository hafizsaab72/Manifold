import { api } from "./api";
import type { AddOnSdk } from "./sdk";

// Google Sheets and HubSpot sign-in. The panel runs the Adobe Express OAuth popup with PKCE; the
// backend exchanges the code (client secret stays on the server) and keeps the tokens encrypted.

export type Provider = "google" | "hubspot";

export interface ProviderConfig {
    configured: boolean;
    client_id: string | null;
    authorization_url: string;
    scope: string;
    picker?: boolean;
}

export interface ProvidersResponse {
    google: ProviderConfig;
    hubspot: ProviderConfig;
}

export interface ConnectionStatus {
    google: { connected: boolean; account: string | null };
    hubspot: { connected: boolean; account: string | null };
}

const VERIFIER_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";

/** 64-character PKCE code verifier (RFC 7636 unreserved characters). */
export function randomVerifier(length = 64): string {
    const bytes = crypto.getRandomValues(new Uint8Array(length));
    return Array.from(bytes, b => VERIFIER_CHARS[b % VERIFIER_CHARS.length]).join("");
}

export function base64Url(bytes: Uint8Array): string {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** S256 code challenge for a verifier. */
export async function challengeFor(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return base64Url(new Uint8Array(digest));
}

const POPUP_MESSAGES: Record<string, string> = {
    POPUP_BLOCKED: "The sign-in window was blocked. Allow pop-ups for Adobe Express and try again.",
    POPUP_CLOSED: "The sign-in window was closed before you finished.",
    POPUP_TIMEOUT: "Sign-in took too long. Please try again.",
    RESTRICTED_CLIENT_ID: "This sign-in isn't available right now. Please use another data source.",
    IFRAME_LOAD_FAILED: "The sign-in page couldn't load. Check your connection and try again.",
    FAILED: "Sign-in didn't complete. Please try again."
};

export class ConnectError extends Error {}

/** Opens the provider's sign-in popup and stores the connection on the backend. Call from a click. */
export async function connectProvider(sdk: AddOnSdk, provider: Provider, config: ProviderConfig, signal?: AbortSignal) {
    if (!config.configured || !config.client_id) throw new ConnectError("This connection isn't set up on the server.");
    const codeVerifier = randomVerifier();
    const codeChallenge = await challengeFor(codeVerifier);
    const extra: [string, string][] =
        provider === "google"
            ? [
                  ["access_type", "offline"],
                  ["prompt", "consent"],
                  ["include_granted_scopes", "true"]
              ]
            : [];
    const response = await sdk.app.oauth.authorize({
        authorizationUrl: config.authorization_url,
        clientId: config.client_id,
        scope: config.scope,
        codeChallenge,
        additionalParameters: new Map(extra),
        windowSize: { width: 600, height: 720 }
    });
    if (response.result.status !== "SUCCESS") {
        throw new ConnectError(POPUP_MESSAGES[response.result.status] ?? POPUP_MESSAGES.FAILED);
    }
    return api.post<{ connected: boolean; account: string | null }>(
        `/v1/oauth/${provider}/exchange`,
        { code: response.code, code_verifier: codeVerifier, redirect_uri: response.redirectUri },
        { signal, timeoutMs: 45_000 }
    );
}

export function disconnectProvider(provider: Provider) {
    return api.post<{ connected: boolean }>(`/v1/oauth/${provider}/disconnect`, {});
}

/** Extracts the spreadsheet id from a docs.google.com link, or returns the value if it already looks like an id. */
export function spreadsheetIdFrom(value: string): string | null {
    const trimmed = value.trim();
    const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
    if (match && !trimmed.includes("/d/e/")) return match[1];
    return /^[a-zA-Z0-9_-]{20,}$/.test(trimmed) ? trimmed : null;
}
