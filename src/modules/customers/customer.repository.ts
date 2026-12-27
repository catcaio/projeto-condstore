import { db } from '@/db/client';
import { eq, and, desc, isNotNull, inArray, ne } from 'drizzle-orm';
import { customers, customerContacts, organizations, orders, freightSimulations } from '@/drizzle/schema';
import { createHash } from 'node:crypto';
import { normalizePhone } from '@/infra/pii/e164';
import { phoneKeys } from '@/infra/pii/phone';
import { decryptString } from '@/infra/pii/crypto';
import { withTenantNotDeleted } from '@/infra/db';

/**
 * Hash phone number using SHA-256 for privacy-safe storage.
 */
export function hashPhone(phone: string): string {
    return createHash('sha256').update(phone.trim()).digest('hex');
}

/**
 * Extract last 4 digits of a phone number for display purposes.
 */
export function phoneLast4(phone: string): string {
    const digits = phone.replace(/\D/g, '');
    return digits.slice(-4);
}

/**
 * Safely decrypt a PII string, returning null if decryption fails
 * (e.g. null input, invalid ciphertext, or key rotation).
 */
function safeDecrypt(encrypted: string | null | undefined): string | null {
    if (!encrypted) return null;
    try {
        return decryptString(encrypted);
    } catch {
        return null;
    }
}

export async function getCustomerWithContext(tenantId: string, customerId: string) {
    const customerRecords = await db
        .select({
            customer: customers,
            organization: organizations,
        })
        .from(customers)
        .innerJoin(organizations, and(
            eq(customers.organizationId, organizations.id),
            eq(organizations.tenantId, tenantId),
        ))
        .where(
            and(
                eq(customers.tenantId, tenantId),
                eq(customers.id, customerId),
                ne(organizations.status, 'merged'),
            )
        )
        .limit(1);

    if (customerRecords.length === 0) {
        return null;
    }

    const rec = customerRecords[0];

    const rawContacts = await db
        .select()
        .from(customerContacts)
        .where(
            and(
                eq(customerContacts.tenantId, tenantId),
                eq(customerContacts.customerId, customerId)
            )
        );

    const contacts = rawContacts.map(c => ({
        ...c,
        phone: safeDecrypt(c.phoneEncrypted),
        email: safeDecrypt(c.emailEncrypted),
    }));

    const recentOrders = await db
        .select()
        .from(orders)
        .where(withTenantNotDeleted(orders, tenantId, eq(orders.customerId, customerId)))
        .orderBy(desc(orders.createdAt))
        .limit(10);

    const recentSimulations = await db
        .select()
        .from(freightSimulations)
        .where(eq(freightSimulations.tenantId, tenantId))
        .orderBy(desc(freightSimulations.createdAt))
        .limit(10);

    return {
        customer: rec.customer,
        organization: rec.organization,
        contacts,
        recentOrders,
        recentSimulations,
    };
}

export async function findCustomerReferenceByPhone(tenantId: string, phone: string) {
    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) return null;
    const keys = phoneKeys(normalizedPhone, tenantId);

    const candidates = await db
        .select({
            customerId: customerContacts.customerId,
            contactOrg: customerContacts.organizationId,
            organizationId: organizations.id,
            phoneEncrypted: customerContacts.phoneEncrypted,
        })
        .from(customerContacts)
        // Keep orphaned matches in the candidate count. Dropping one can hide a shared number.
        .leftJoin(
            customers,
            and(
                eq(customerContacts.customerId, customers.id),
                eq(customers.tenantId, tenantId),
            ),
        )
        .leftJoin(organizations, and(
            eq(organizations.id, customers.organizationId),
            eq(organizations.tenantId, tenantId),
            ne(organizations.status, 'merged'),
        ))
        .where(
            and(
                eq(customerContacts.tenantId, tenantId),
                isNotNull(customerContacts.phoneHash),
                inArray(customerContacts.phoneHash, keys.contact),
            ),
        )
        .limit(2);

    if (candidates.length !== 1) return null;
    const { customerId, contactOrg, organizationId, phoneEncrypted } = candidates[0];
    if (!organizationId || (contactOrg !== null && contactOrg !== organizationId)) return null;
    if (normalizePhone(safeDecrypt(phoneEncrypted)) !== normalizedPhone) return null;
    return { customerId, organizationId };
}
