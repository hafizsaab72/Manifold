// {{column}} token helpers shared by the sandbox (style-preserving replacement) and the panel.

export const TOKEN_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

export interface TokenHit {
    name: string;
    start: number;
    length: number;
}

/** Token occurrences in document order. */
export function findTokens(text: string): TokenHit[] {
    const hits: TokenHit[] = [];
    for (const m of text.matchAll(TOKEN_PATTERN)) {
        hits.push({ name: m[1].trim(), start: m.index ?? 0, length: m[0].length });
    }
    return hits;
}

/** Unique token names. */
export function tokenNames(text: string): string[] {
    return [...new Set(findTokens(text).map(t => t.name))];
}

/** Case- and separator-insensitive key, so {{Product Name}} matches the column product_name. */
export function tokenKey(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Looks up a token value by exact name first, then by normalised name. */
export function tokenValue(name: string, values: Record<string, string>): string | undefined {
    if (name in values) return values[name];
    const key = tokenKey(name);
    for (const [k, v] of Object.entries(values)) if (tokenKey(k) === key) return v;
    return undefined;
}

/**
 * Replacements to apply, last first, so earlier indices stay valid while editing a text model.
 * Unknown tokens are left untouched.
 */
export function tokenEdits(text: string, values: Record<string, string>): { start: number; length: number; value: string }[] {
    return findTokens(text)
        .map(hit => ({ start: hit.start, length: hit.length, value: tokenValue(hit.name, values) }))
        .filter((e): e is { start: number; length: number; value: string } => e.value !== undefined)
        .reverse();
}

/** The text after token replacement (pure string version of what the sandbox does in place). */
export function renderTemplate(text: string, values: Record<string, string>): string {
    let out = text;
    for (const e of tokenEdits(text, values)) out = out.slice(0, e.start) + e.value + out.slice(e.start + e.length);
    return out;
}
