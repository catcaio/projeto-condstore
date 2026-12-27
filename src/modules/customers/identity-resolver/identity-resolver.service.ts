import { and, eq, inArray } from 'drizzle-orm';
import { customerContacts, customers, tenants } from '@/drizzle/schema';
import { getDb } from '@/infra/db';
import { phoneKeys } from '@/infra/pii/phone';
import { normalizePhone } from '@/infra/pii/e164';
import type { IdentityResolutionResult } from './identity-resolver.types';

export interface IdentityResolution {
    contactId: string | null;
    customerId: string | null;
    organizationId: string | null;
    confidenceScore?: number;
}

type Database = Awaited<ReturnType<typeof getDb>>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

// Serialize creation within the tenant without imposing uniqueness on shared phones.
export async function withIdentityLock<T>(tenantId: string, work: (tx: Transaction) => Promise<T>) {
    const db = await getDb();
    return db.transaction(async tx => {
        const [owner] = await tx.select({ id: tenants.id }).from(tenants)
            .where(eq(tenants.id, tenantId)).for('update');
        if (!owner) throw new Error('TENANT_NOT_FOUND');
        return work(tx);
    });
}

export async function resolveCustomerByPhone(
    tenantId: string, phone: string, tx?: Transaction,
): Promise<IdentityResolutionResult | null> {
    const normalized = normalizePhone(phone);
    if (!normalized) return null;
    const keys = phoneKeys(normalized, tenantId);
    const db = tx ?? await getDb();
    const matches = await db.select({
        contactId: customerContacts.id,
        customerId: customerContacts.customerId,
        organizationId: customerContacts.organizationId,
    }).from(customerContacts).where(and(
        eq(customerContacts.tenantId, tenantId),
        inArray(customerContacts.phoneHash, keys.contact),
    )).limit(2);
    if (!matches.length) return null;
    if (matches.length !== 1) throw new Error('AMBIGUOUS_CONTACT');
    const match = matches[0];
    if (!match.customerId) throw new Error('INCOMPLETE_CONTACT');
    let organizationId = match.organizationId;
    if (!organizationId) {
        const [customer] = await db.select({ organizationId: customers.organizationId })
            .from(customers).where(and(eq(customers.tenantId, tenantId), eq(customers.id, match.customerId))).limit(1);
        organizationId = customer?.organizationId ?? null;
    }
    return { ...match, organizationId, confidenceScore: 1 };
}

export const identityResolverService = {
    async resolveByPhone(tenantId: string, phone: string): Promise<IdentityResolution> {
        return await resolveCustomerByPhone(tenantId, phone) ??
            { contactId: null, customerId: null, organizationId: null };
    },
};
