// Small file helpers for exports (pure, unit-tested).

/** File-system safe name, max 60 characters. */
export function safeFileName(value: string): string {
    return (
        value
            .normalize("NFKD")
            .replace(/[^\w.-]+/g, "_")
            .replace(/_+/g, "_")
            .replace(/^_|_$/g, "")
            .slice(0, 60) || "page"
    );
}

/** Splits a list into chunks (renditions have no progress callback, so we chunk to show progress). */
export function chunk<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}
