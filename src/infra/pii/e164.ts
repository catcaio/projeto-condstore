// Channel prefixes belong to transport. Never infer a missing ninth digit.
export function normalizePhone(input: string | null | undefined): string | null {
    if (typeof input !== 'string') return null;
    const raw = input.trim().replace(/^whatsapp:/i, '').replace(/[\s().-]/g, '');
    if (!/^\+?\d+$/.test(raw)) return null;
    const number = raw.startsWith('00') ? '+' + raw.slice(2)
        : raw.startsWith('+') ? raw
        : /^\d{10,11}$/.test(raw) ? '+55' + raw
        : raw.length >= 12 ? '+' + raw : '';
    if (number.startsWith('+55') && !/^\+55[1-9]\d{9,10}$/.test(number)) return null;
    return /^\+[1-9]\d{7,14}$/.test(number) ? number : null;
}
