import React, { useEffect } from "react";
import type { RecordStatus } from "../../models/DocumentSandboxApi";
import { CONSENT_KEY } from "../config";
import type { DataTable } from "../lib/csv";
import { ConsentGate } from "../shared";
import { useStore, type Screen } from "../state";

const STEPS: { id: Screen; label: string }[] = [
    { id: "connect", label: "Connect" },
    { id: "map", label: "Map" },
    { id: "generate", label: "Generate" },
    { id: "review", label: "Review" }
];

/** Connect → Map → Generate → Review. */
export function Stepper({ current }: { current: Screen }) {
    const at = STEPS.findIndex(s => s.id === current);
    return (
        <ol className="steps" aria-label="Steps">
            {STEPS.map((step, i) => (
                <li
                    key={step.id}
                    className={`steps__item${i === at ? " is-current" : ""}${i < at ? " is-done" : ""}`}
                    aria-current={i === at ? "step" : undefined}
                >
                    <span className="steps__dot" aria-hidden="true">
                        {i < at ? "✓" : i + 1}
                    </span>
                    <span className="steps__label">{step.label}</span>
                </li>
            ))}
        </ol>
    );
}

export function Section({ title, children, aside }: { title: string; children: React.ReactNode; aside?: React.ReactNode }) {
    return (
        <section className="section">
            <div className="section__head">
                <h3 className="section__title">{title}</h3>
                {aside}
            </div>
            {children}
        </section>
    );
}

/** Label + native control, styled with Spectrum tokens (keeps the bundle small). */
export function Field({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor: string; children: React.ReactNode }) {
    return (
        <div className="field">
            <label className="field__label" htmlFor={htmlFor}>
                {label}
            </label>
            {children}
            {hint ? <p className="field__hint">{hint}</p> : null}
        </div>
    );
}

export function PreviewTable({ table, rows = 5 }: { table: DataTable; rows?: number }) {
    const shown = table.rows.slice(0, rows);
    return (
        <div className="preview">
            <p className="muted small">
                {table.rows.length} {table.rows.length === 1 ? "row" : "rows"} · {table.columns.length} columns · first{" "}
                {shown.length} shown
            </p>
            <div className="preview__scroll" tabIndex={0} role="region" aria-label="Data preview">
                <table className="preview__table">
                    <thead>
                        <tr>
                            {table.columns.map(c => (
                                <th key={c} scope="col">
                                    {c}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {shown.map((row, i) => (
                            <tr key={i}>
                                {table.columns.map(c => (
                                    <td key={c} title={row[c]}>
                                        {row[c]}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

const STATUS_LABEL: Record<RecordStatus, string> = {
    ok: "OK",
    fitted: "Fitted",
    shortened: "Shortened",
    flagged: "Flagged"
};

export function StatusBadge({ status }: { status: RecordStatus }) {
    return <span className={`badge badge--${status}`}>{STATUS_LABEL[status]}</span>;
}

/** Rendered only inside a granted gate: tells the screens they may show actions that use the server. */
function ConsentGranted() {
    const { setConsented } = useStore();
    useEffect(() => setConsented(true), [setConsented]);
    return null;
}

/** One consent for everything Manifold sends to its server. Must match the privacy policy. */
export function ManifoldConsent({ children }: { children: React.ReactNode }) {
    return (
        <ConsentGate
            consentKey={CONSENT_KEY}
            purpose="suggest mappings, load images and data, shorten copy and remember your setup"
            items={[
                "Column names, up to five sample values per column, and the text on your master page (for AI mapping suggestions)",
                "Text that doesn't fit its box, when it needs shortening by AI",
                "Image links from your data, so images can be loaded into Adobe Express",
                "Google Sheet links, and Google or HubSpot requests if you connect them",
                "Your saved mapping, brand rules and run records (hashes, page IDs and status, no row content)"
            ]}
            retention="Mappings, brand rules and the last five runs per template are stored until you delete them or ask us to. Everything else is processed and not stored. AI requests go to our AI provider (Google Gemini, Anthropic or OpenAI, depending on how the server is set up)."
        >
            <ConsentGranted />
            {children}
        </ConsentGate>
    );
}

export function Chips({ items, onRemove, swatch }: { items: string[]; onRemove: (item: string) => void; swatch?: boolean }) {
    if (!items.length) return null;
    return (
        <ul className="chips">
            {items.map(item => (
                <li key={item} className="chip">
                    {swatch ? <span className="chip__swatch" style={{ background: item }} aria-hidden="true" /> : null}
                    <span className="chip__text">{item}</span>
                    <button type="button" className="chip__remove" onClick={() => onRemove(item)} aria-label={`Remove ${item}`}>
                        ×
                    </button>
                </li>
            ))}
        </ul>
    );
}
