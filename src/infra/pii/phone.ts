import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { getAuthSecretValue } from '../env/critical-runtime';

import { normalizePhone } from './e164';

export function normalizeE164(input: string): string {
  const value = normalizePhone(input);
  if (!value) throw new Error('INVALID_PHONE_FORMAT');
  return value;
}

export function deriveTenantPhoneSalt(tenantId: string): string {
  const normalizedTenantId = tenantId?.trim();
  if (!normalizedTenantId) {
    throw new Error('INVALID_TENANT_ID_FOR_PHONE_HASH');
  }

  return createHmac('sha256', getAuthSecretValue()).update(normalizedTenantId).digest('hex');
}

export function phoneHash(e164: string, tenantSalt: string): string {
  const normalizedPhone = normalizeE164(e164);
  const salt = tenantSalt?.trim();
  if (!salt) {
    throw new Error('INVALID_TENANT_SALT_FOR_PHONE_HASH');
  }

  return createHash('sha256').update(`${salt}:${normalizedPhone}`).digest('hex');
}

export function hashPhoneForTenant(input: string, tenantId: string): { e164: string; hash: string } {
  const e164 = normalizeE164(input);
  const secret = process.env.PHONE_IDENTITY_SECRET_V1;
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('PHONE_IDENTITY_SECRET_REQUIRED');
  if (!tenantId?.trim() || tenantId !== tenantId.trim()) throw new Error('INVALID_TENANT_ID');
  const key = hkdfSync('sha256', secret, tenantId, 'condstore/phone/v1', 32);
  // 240 bits plus a version marker fit existing 64-character columns.
  const hash = 'v1:' + createHmac('sha256', Buffer.from(key)).update(e164).digest('hex').slice(0, 60);
  return { e164, hash };
}

// Read-only aliases. Restrict each lookup to its original namespace and tenant.
export function phoneKeys(input: string, tenantId: string) {
  const { e164, hash } = hashPhoneForTenant(input, tenantId);
  const legacy = (value: string) => createHash('sha256').update(value).digest('hex');
  const channel = legacy('whatsapp:' + e164);
  const message = phoneHash(e164, deriveTenantPhoneSalt(tenantId));
  const contact = [hash, channel, legacy(e164), legacy(e164.slice(1))];
  if (e164.startsWith('+55')) contact.push(legacy(e164.slice(3)));
  return { e164, hash, contact, conversation: [hash, channel], message: [hash, message] };
}
