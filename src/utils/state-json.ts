/** Parse state JSON with comments and trailing commas while preserving strings. */
export function parseStateJson(text: string): unknown {
    const clean: string[] = [];
    let quoted = false;
    for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index++) {
        const char = text[index];
        if (quoted) {
            clean.push(char);
            if (char === '\\' && index + 1 < text.length) clean.push(text[++index]);
            else if (char === '"') quoted = false;
        } else if (char === '"') {
            quoted = true;
            clean.push(char);
        } else if (char === '/' && text[index + 1] === '/') {
            while (index + 1 < text.length && text[index + 1] !== '\r' && text[index + 1] !== '\n') index++;
            clean.push(' ');
        } else if (char === '/' && text[index + 1] === '*') {
            index += 2;
            while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index++;
            if (index === text.length) throw new SyntaxError('Unterminated JSON comment');
            index++;
            clean.push(' ');
        } else clean.push(char);
    }
    const uncommented = clean.join('');
    const json: string[] = [];
    quoted = false;
    for (let index = 0; index < uncommented.length; index++) {
        const char = uncommented[index];
        if (quoted) {
            json.push(char);
            if (char === '\\' && index + 1 < uncommented.length) json.push(uncommented[++index]);
            else if (char === '"') quoted = false;
        } else if (char === '"') {
            quoted = true;
            json.push(char);
        } else if (char === ',') {
            let next = index + 1;
            while (next < uncommented.length && /[\t\r\n ]/.test(uncommented[next])) next++;
            if (uncommented[next] !== '}' && uncommented[next] !== ']') json.push(char);
        } else json.push(char);
    }
    return JSON.parse(json.join(''));
}

/** State member names are matched case-insensitively at every record level. */
export function normalizeStateJsonProperties(value: unknown, propertyNames: readonly string[]): unknown {
    const names = new Map(propertyNames.map(name => [name.toLowerCase(), name]));
    const normalize = (entry: unknown): unknown => {
        if (Array.isArray(entry)) return entry.map(normalize);
        if (!entry || typeof entry !== 'object') return entry;
        return Object.fromEntries(Object.entries(entry as Record<string, unknown>).map(([name, item]) =>
            [names.get(name.toLowerCase()) || name, normalize(item)]));
    };
    return normalize(value);
}
