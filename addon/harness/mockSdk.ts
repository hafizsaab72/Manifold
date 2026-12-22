/**
 * Mock of the Adobe Express UI SDK ("https://new.express.adobe.com/static/add-on-sdk/sdk.js")
 * for the QA harness only. webpack.harness.config.js swaps the real import for this file.
 *
 * URL options:
 *   ?theme=dark            start in dark theme (toggle live with the button, or window.__harness.setTheme)
 *   ?userId=abc            value returned by currentUser.identity().userId (default "harness-user")
 *   ?exportAllowed=false   make document.exportAllowed() resolve false
 *   ?consent=granted       pre-grant the server-processing consent (handy for screenshots)
 *   ?latency=1500          delay (ms) added to createRenditions
 *   ?frame=full            don't constrain the page to the 320px panel width
 *   ?docId=abc             value returned by document.id() (default "harness-document")
 *   ?premium=content       pages use Premium content and the user is on the free plan (tests the upgrade dialog)
 *   ?fresh=1 / ?pages=95   reset the simulated document / start with extra pages (see fakeSandbox.ts)
 *
 * If the add-on starts using another SDK API or enum, add it here so the harness keeps working.
 */
import type * as Sdk from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import { CONSENT_KEY } from "../src/ui/config";
import { fakeSandbox } from "./fakeSandbox";

// ---- Enums (runtime values must match the real SDK) ----
export const Variant = { confirmation: "confirmation", information: "information", warning: "warning", destructive: "destructive", error: "error", input: "input", custom: "custom" };
export const ButtonType = { primary: "primary", secondary: "secondary", cancel: "cancel", close: "close" };
export const AppEvent = {
    themechange: "themechange",
    localechange: "localechange",
    formatchange: "formatchange",
    reset: "reset",
    dragstart: "dragstart",
    dragend: "dragend",
    dragcancel: "dragcancel",
    documentIdAvailable: "documentIdAvailable",
    documentLinkAvailable: "documentLinkAvailable",
    documentPublishedLinkAvailable: "documentPublishedLinkAvailable",
    documentTitleChange: "documentTitleChange",
    documentExportAllowedChange: "documentExportAllowedChange",
    updateReviewSettings: "updateReviewSettings"
} as unknown as typeof Sdk.AppEvent;

export const RuntimeType = {
    panel: "panel",
    dialog: "dialog",
    script: "script",
    documentSandbox: "documentSandbox",
    command: "command"
} as unknown as typeof Sdk.RuntimeType;

export const Range = {
    currentPage: "currentPage",
    entireDocument: "entireDocument",
    specificPages: "specificPages"
} as unknown as typeof Sdk.Range;

export const RenditionFormat = {
    png: "image/png",
    jpg: "image/jpeg",
    mp4: "video/mp4",
    pdf: "application/pdf",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation"
} as unknown as typeof Sdk.RenditionFormat;

export const RenditionIntent = {
    export: "export",
    preview: "preview",
    print: "print"
} as unknown as typeof Sdk.RenditionIntent;

export const RenditionType = { page: "page" } as unknown as typeof Sdk.RenditionType;

// ---- State ----
const params = new URLSearchParams(window.location.search);
type Theme = "light" | "dark";
let theme: Theme = params.get("theme") === "dark" ? "dark" : "light";
const listeners = new Map<string, Set<(data: unknown) => void>>();
const storage = new Map<string, unknown>();
const addedImages: Blob[] = [];
if (params.get("consent") === "granted") {
    storage.set(CONSENT_KEY, { granted: true, at: new Date(0).toISOString() });
}

const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function emit(name: string, data: unknown) {
    listeners.get(name)?.forEach(handler => handler(data));
}

function setTheme(next: Theme) {
    theme = next;
    emit("themechange", { theme });
    updateToggle();
}

/** Draws a simple 540x540 "page" so renditions return a real PNG blob. */
function samplePng(): Promise<Blob> {
    const canvas = document.createElement("canvas");
    canvas.width = 540;
    canvas.height = 540;
    const ctx = canvas.getContext("2d");
    if (ctx) {
        const gradient = ctx.createLinearGradient(0, 0, 540, 540);
        gradient.addColorStop(0, "#5c5ce0");
        gradient.addColorStop(1, "#e05ca8");
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, 540, 540);
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 40px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("Sample page", 270, 280);
    }
    return new Promise((resolve, reject) =>
        canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error("toBlob failed"))), "image/png")
    );
}

// ---- Mock SDK object ----
let premiumUser = false;
const mock = {
    apiVersion: "harness",
    ready: Promise.resolve(),
    constants: {},
    instance: {
        manifest: { name: "Harness", version: "0.0.0" },
        entrypointType: "panel",
        clientStorage: {
            getItem: async (key: string) => clone(storage.get(key)),
            setItem: async (key: string, value: unknown) => void storage.set(key, clone(value)),
            removeItem: async (key: string) => void storage.delete(key),
            keys: async () => [...storage.keys()],
            clear: async () => storage.clear()
        },
        runtime: {
            type: "panel",
            exposeApi: () => undefined,
            apiProxy: async (runtimeType: string) => {
                if (runtimeType !== "documentSandbox") throw new Error(`Harness: no proxy for ${runtimeType}`);
                return fakeSandbox;
            }
        }
    },
    app: {
        ui: {
            get theme() {
                return theme;
            },
            locale: "en-US",
            locales: ["en-US"],
            format: "en-US"
        },
        on(name: string, handler: (data: unknown) => void) {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name)?.add(handler);
        },
        off(name: string, handler: (data: unknown) => void) {
            listeners.get(name)?.delete(handler);
        },
        oauth: {
            authorize: async () => {
                await sleep(300);
                return { id: "harness", code: "harness-code", redirectUri: "https://new.express.adobe.com/static/oauth-redirect.html", result: { status: "POPUP_CLOSED", description: "Harness: sign-in is not simulated." } };
            }
        },
        // window.confirm stands in for the Express dialog: OK = "Upgrade", Cancel = close.
        showModalDialog: async (options: { title: string; description?: string; buttonLabels?: { secondary?: string } }) => {
            console.info("[harness] showModalDialog", options.title);
            const ok = window.confirm(`${options.title}\n\n${options.description ?? ""}\n\nOK = ${options.buttonLabels?.secondary ?? "OK"}`);
            return { type: "alert", buttonType: ok ? "secondary" : "cancel" };
        },
        startPremiumUpgradeIfFreeUser: async () => {
            premiumUser = true;
            return true;
        },
        currentUser: {
            isPremiumUser: async () => premiumUser,
            identity: async () => ({ userId: params.get("userId") ?? "harness-user", legacyIds: [] as string[] }),
            userId: async () => {
                throw new Error("currentUser.userId() is deprecated. Use currentUser.identity().");
            }
        },
        document: {
            exportAllowed: async () => params.get("exportAllowed") !== "false",
            createRenditions: async (options: { range: string; pageIds?: string[]; format?: string }) => {
                await sleep(Number(params.get("latency") ?? 400));
                if (options.format === "application/pdf") {
                    return [{ type: "page", blob: new Blob(["%PDF-1.4\n% harness\n"], { type: "application/pdf" }) }];
                }
                const count = options.range === "specificPages" ? (options.pageIds?.length ?? 1) : 1;
                const blobs = await Promise.all(Array.from({ length: count }, () => samplePng()));
                return blobs.map((blob, i) => ({ type: "page", blob, title: options.pageIds?.[i] ?? "page" }));
            },
            getPagesMetadata: async () => [{ id: "harness", title: "harness", hasPremiumContent: params.get("premium") === "content" }],
            getSelectedPageIds: async () => [],
            addImage: async (blob: Blob) => {
                addedImages.push(blob);
                console.info("[harness] addImage", blob.type, blob.size, "bytes");
            },
            title: async () => "Harness document",
            id: async () => params.get("docId") ?? "harness-document"
        }
    }
};

export default mock as unknown as typeof Sdk.default;

// ---- Harness chrome (outside #root): 320px frame + theme toggle ----
let toggle: HTMLButtonElement | null = null;

function updateToggle() {
    if (toggle) toggle.textContent = `Theme: ${theme} (toggle)`;
}

function installChrome() {
    const style = document.createElement("style");
    style.textContent = `
        html { background: ${"#8a8a8a"}; }
        ${params.get("frame") === "full" ? "" : "#root { width: 320px; margin: 0 auto; min-height: 100vh; box-shadow: 0 0 0 1px rgba(0,0,0,.25); }"}
        #harness-toggle { position: fixed; right: 8px; bottom: 8px; z-index: 10; font: 12px sans-serif;
            padding: 6px 10px; border-radius: 6px; border: 1px solid #444; background: #fff; color: #111; cursor: pointer; }
    `;
    document.head.appendChild(style);
    toggle = document.createElement("button");
    toggle.id = "harness-toggle";
    toggle.type = "button";
    toggle.addEventListener("click", () => setTheme(theme === "dark" ? "light" : "dark"));
    updateToggle();
    document.body.appendChild(toggle);
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", installChrome);
} else {
    installChrome();
}

declare global {
    interface Window {
        __harness?: { setTheme: (t: Theme) => void; storage: Map<string, unknown>; addedImages: Blob[] };
    }
}
window.__harness = { setTheme, storage, addedImages };
