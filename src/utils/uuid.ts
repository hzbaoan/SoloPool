/** Guid.TryParse-compatible UUID input, normalized to the usual hyphenated form. */
export function normalizeUuid(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    const dashed = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let hex: string;
    if (/^[0-9a-f]{32}$/i.test(text)) hex = text;
    else if (dashed.test(text)) hex = text.replace(/-/g, '');
    else if (((text.startsWith('{') && text.endsWith('}')) ||
              (text.startsWith('(') && text.endsWith(')'))) && dashed.test(text.slice(1, -1))) {
        hex = text.slice(1, -1).replace(/-/g, '');
    } else {
        // The X format permits whitespace around its hexadecimal components.
        const components = /^\{0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),\{0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+),0x(\+?[0-9a-f]+)\}\}$/i
            .exec(text.replace(/[\s\u0085]/g, ''));
        if (!components) return null;
        const words = components.slice(1).map(component => component.replace(/^\+?0*/, '') || '0');
        if (words.some((word, index) => word.length > (index === 0 ? 8 : index < 3 ? 4 : 2))) return null;
        hex = words.map((word, index) => word.padStart(index === 0 ? 8 : index < 3 ? 4 : 2, '0')).join('');
    }
    hex = hex.toLowerCase();
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
