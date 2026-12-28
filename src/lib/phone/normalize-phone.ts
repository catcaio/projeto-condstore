import crypto from 'node:crypto';

import { normalizePhone } from '../../infra/pii/e164';
export { normalizePhone };

export function isValidE164(phone: string | null | undefined): boolean {
    if (!phone) return false;
    return /^\+[1-9]\d{7,14}$/.test(phone.trim());
}

export function hashPhone(phone: string): string {
    return crypto.createHash('sha256').update(phone.trim()).digest('hex');
}

export function toWhatsAppPhone(phone: string | null | undefined): string | null {
    const e164 = phone && isValidE164(phone) ? phone.trim() : normalizePhone(phone);
    if (!e164) return null;
    return `whatsapp:${e164}`;
}

export function normalizePhoneNumber(raw: string | null | undefined): string {
    return toWhatsAppPhone(raw) ?? '';
}

export function normalizeWhatsAppPhone(rawPhone: string | null | undefined): string {
    return normalizePhoneNumber(rawPhone);
}
