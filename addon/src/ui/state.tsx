import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type {
    Binding,
    BrandIssue,
    BrandProfile,
    DocState,
    MasterScan,
    RecordStatus
} from "../models/DocumentSandboxApi";
import { AppEvent } from "https://new.express.adobe.com/static/add-on-sdk/sdk.js";
import { DEFAULT_MIN_RATIO } from "../models/fit";
import { api, query } from "./lib/api";
import type { DataTable } from "./lib/csv";
import type { MappingDraft } from "./lib/mapping";
import { useAddOn } from "./lib/sdk";

export type Screen = "connect" | "map" | "generate" | "review";

export interface ReviewRow {
    pageId: string;
    pageName: string;
    pageNumber: number;
    /** Record number in the data (1-based). */
    n: number;
    key: string;
    hash: string;
    status: RecordStatus;
    /** Status from filling and copy fitting, before brand checks. */
    fitStatus?: RecordStatus;
    reasons: string[];
    brand: BrandIssue[];
}

export interface RunRecord {
    key: string;
    hash: string;
    page_id: string;
    status: RecordStatus;
    reason: string | null;
}

export interface Run {
    run_id: string;
    document_id: string;
    page_id: string;
    source_name: string;
    created_at: string;
    updated_at: string;
    records: RunRecord[];
}

export interface Settings {
    minRatio: number;
    aiShorten: boolean;
    brandCheck: boolean;
}

interface Store {
    screen: Screen;
    go: (screen: Screen) => void;
    doc: DocState | null;
    docId: string | null;
    docError: string | null;
    refreshDoc: () => Promise<DocState | null>;
    data: DataTable | null;
    setData: (data: DataTable | null) => void;
    scan: MasterScan | null;
    setScan: (scan: MasterScan | null) => void;
    draft: MappingDraft | null;
    setDraft: (draft: MappingDraft | null) => void;
    binding: Binding | null;
    masterId: string | null;
    setBinding: (binding: Binding | null, masterId: string | null) => void;
    rows: ReviewRow[];
    setRows: (rows: ReviewRow[] | ((rows: ReviewRow[]) => ReviewRow[])) => void;
    brand: BrandProfile;
    setBrand: (brand: BrandProfile) => void;
    settings: Settings;
    setSettings: (settings: Settings) => void;
    run: Run | null;
    setRun: (run: Run | null) => void;
    /** Where the binding was found on load: page data, the backend, or nowhere yet. */
    bindingOrigin: "page" | "server" | null;
    /** True once the server-processing consent is given (set from inside the consent gate). */
    consented: boolean;
    setConsented: (value: boolean) => void;
    /**
     * Start over: forget the loaded data, the scanned master and the draft mapping in the panel, so a new
     * master page or dataset can be used. Pages already generated are never touched.
     */
    startOver: () => void;
    /**
     * Reset all: Start over, plus remove the saved mapping (master page data and the server copy), the run
     * history and the generation settings. Pages already generated are never touched.
     */
    resetAll: () => Promise<{ ok: boolean }>;
}

const StoreContext = createContext<Store | null>(null);

const SETTINGS_KEY = "manifold.settings.v1";
const EMPTY_BRAND: BrandProfile = { colors: [], fonts: [], minFontSize: null };

interface BindingResponse {
    bindings: { page_id: string; binding: Binding; updated_at: string }[];
}

interface BrandResponse {
    colors: string[];
    fonts: string[];
    min_font_size: number | null;
}

/** Rows for the review list from what the document remembers plus the last run's reasons. */
export function rowsFromDoc(doc: DocState, run: Run | null): ReviewRow[] {
    const reasons = new Map((run?.records ?? []).map(r => [r.page_id, r.reason]));
    return doc.generated.map(g => ({
        pageId: g.pageId,
        pageName: g.name,
        pageNumber: g.pageNumber,
        n: g.n,
        key: g.key,
        hash: g.hash,
        status: g.status ?? "ok",
        reasons: reasons.get(g.pageId) ? [String(reasons.get(g.pageId))] : [],
        brand: []
    }));
}

export function StoreProvider({ children }: { children: React.ReactNode }) {
    const { sdk, sandbox } = useAddOn();
    const [screen, setScreen] = useState<Screen>("connect");
    const [doc, setDoc] = useState<DocState | null>(null);
    const [docId, setDocId] = useState<string | null>(null);
    const [docError, setDocError] = useState<string | null>(null);
    const [data, setData] = useState<DataTable | null>(null);
    const [scan, setScan] = useState<MasterScan | null>(null);
    const [draft, setDraft] = useState<MappingDraft | null>(null);
    const [binding, setBindingState] = useState<Binding | null>(null);
    const [masterId, setMasterId] = useState<string | null>(null);
    const [rows, setRows] = useState<ReviewRow[]>([]);
    const [brand, setBrand] = useState<BrandProfile>(EMPTY_BRAND);
    const [settings, setSettingsState] = useState<Settings>({ minRatio: DEFAULT_MIN_RATIO, aiShorten: true, brandCheck: true });
    const [run, setRun] = useState<Run | null>(null);
    const [bindingOrigin, setBindingOrigin] = useState<Store["bindingOrigin"]>(null);
    const [consented, setConsented] = useState(false);
    const loaded = useRef(false);

    const setBinding = useCallback((next: Binding | null, master: string | null) => {
        setBindingState(next);
        setMasterId(master);
    }, []);

    const setSettings = useCallback(
        (next: Settings) => {
            setSettingsState(next);
            sdk.instance.clientStorage.setItem(SETTINGS_KEY, next).catch(() => undefined);
        },
        [sdk]
    );

    const hint = useRef<string | undefined>(undefined);
    const refreshDoc = useCallback(async () => {
        try {
            const state = await sandbox.getDocState(hint.current);
            setDoc(state);
            setDocError(null);
            return state;
        } catch {
            setDocError("Couldn't read this document. Close and reopen the add-on, then try again.");
            return null;
        }
    }, [sandbox]);

    // A brand-new document has no id until Adobe Express saves it for the first time. Pick it up
    // when it arrives, so mappings and run records can still be saved to the server.
    useEffect(() => {
        const onId = (event: { documentId?: string }) => {
            if (event?.documentId) setDocId(event.documentId);
        };
        sdk.app.on(AppEvent.documentIdAvailable, onId);
        return () => sdk.app.off(AppEvent.documentIdAvailable, onId);
    }, [sdk]);

    // On open: detect the saved binding (page data first, backend second) and restore settings.
    useEffect(() => {
        if (loaded.current) return;
        loaded.current = true;
        void (async () => {
            const saved = (await sdk.instance.clientStorage.getItem(SETTINGS_KEY).catch(() => undefined)) as
                | Settings
                | undefined;
            if (saved && typeof saved.minRatio === "number") setSettingsState({ ...settings, ...saved });
            const id = (await sdk.app.document.id().catch(() => undefined)) ?? null;
            setDocId(id);
            const state = await refreshDoc();
            let runForRows: Run | null = null;
            if (state?.master) {
                setBinding(state.master.binding, state.master.pageId);
                setBindingOrigin("page");
                if (id) {
                    runForRows = await api
                        .get<{ run: Run | null }>(`/v1/runs/latest${query({ document_id: id, page_id: state.master.pageId })}`)
                        .then(r => r.run)
                        .catch(() => null);
                    setRun(runForRows);
                }
                setRows(rowsFromDoc(state, runForRows));
            } else if (state && id) {
                // Page data missing (for example, copied into a new document): try the backend copy.
                const res = await api.get<BindingResponse>(`/v1/bindings/document${query({ document_id: id })}`).catch(() => null);
                const match = res?.bindings[0];
                if (match) {
                    setBinding(match.binding, match.page_id);
                    setBindingOrigin("server");
                    hint.current = match.page_id;
                    const withPages = await refreshDoc();
                    const lastRun = await api
                        .get<{ run: Run | null }>(`/v1/runs/latest${query({ document_id: id, page_id: match.page_id })}`)
                        .then(r => r.run)
                        .catch(() => null);
                    setRun(lastRun);
                    if (withPages) setRows(rowsFromDoc(withPages, lastRun));
                }
            }
            const profile = await api.get<BrandResponse>("/v1/brand").catch(() => null);
            if (profile) setBrand({ colors: profile.colors, fonts: profile.fonts, minFontSize: profile.min_font_size });
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const startOver = useCallback(() => {
        setData(null);
        setScan(null);
        setDraft(null);
        setBinding(null, null);
        setRows([]);
        setRun(null);
        setBindingOrigin(null);
        hint.current = undefined;
        setScreen("connect");
        window.scrollTo?.(0, 0);
    }, [setBinding]);

    const resetAll = useCallback(async () => {
        let ok = true;
        const master = masterId ?? doc?.master?.pageId ?? null;
        if (master) {
            const cleared = await sandbox.clearBinding(master).catch(() => ({ ok: false }));
            ok = ok && cleared.ok;
            if (docId) {
                const q = query({ document_id: docId, page_id: master });
                await api.del(`/v1/bindings${q}`).catch(() => undefined);
                await api.del(`/v1/runs${q}`).catch(() => undefined);
            }
        }
        const defaults: Settings = { minRatio: DEFAULT_MIN_RATIO, aiShorten: true, brandCheck: true };
        setSettingsState(defaults);
        await sdk.instance.clientStorage.removeItem(SETTINGS_KEY).catch(() => undefined);
        startOver();
        await refreshDoc();
        return { ok };
    }, [masterId, doc, docId, sandbox, sdk, startOver, refreshDoc]);

    const value = useMemo<Store>(
        () => ({
            screen,
            go: (next: Screen) => {
                setScreen(next);
                window.scrollTo?.(0, 0);
            },
            doc,
            docId,
            docError,
            refreshDoc,
            data,
            setData,
            scan,
            setScan,
            draft,
            setDraft,
            binding,
            masterId,
            setBinding,
            rows,
            setRows,
            brand,
            setBrand,
            settings,
            setSettings,
            run,
            setRun,
            bindingOrigin,
            consented,
            setConsented,
            startOver,
            resetAll
        }),
        [screen, doc, docId, docError, refreshDoc, data, scan, draft, binding, masterId, setBinding, rows, brand, settings, setSettings, run, bindingOrigin, consented, startOver, resetAll]
    );

    return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
    const value = useContext(StoreContext);
    if (!value) throw new Error("useStore must be used inside <StoreProvider>.");
    return value;
}
