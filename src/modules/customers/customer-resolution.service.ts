import { customers, customerContacts, organizations } from '@/drizzle/schema';
import { resolveCustomerByPhone, withIdentityLock } from '@/modules/customers/identity-resolver/identity-resolver.service';
import { hashPhoneForTenant } from '@/infra/pii/phone';
import { encryptString } from '@/infra/pii/crypto';
import { randomUUID } from 'crypto';

type IdentityTx = Parameters<Parameters<typeof withIdentityLock>[1]>[0];

export const customerResolutionService = {
    async resolveOrCreateCustomer(tenantId: string, phone: string, nameFallback: string = 'Novo Lead WhatsApp', transaction?: IdentityTx, requireExisting = false): Promise<{ customerId: string, organizationId: string, isNew: boolean, contactId: string | null }> {
        const { hash, e164 } = hashPhoneForTenant(phone, tenantId);
        const resolve = async (db: IdentityTx) => {
            const existing = await resolveCustomerByPhone(tenantId, e164, db);
            if (existing) {
                const { customerId, organizationId, contactId } = existing;
                if (!customerId || !organizationId) throw new Error('INCOMPLETE_CONTACT');
                return { customerId, organizationId, contactId, isNew: false };
            }
            if (requireExisting) throw new Error('INBOUND_IDENTITY_CHANGED');
            const organizationId = randomUUID();
            const customerId = randomUUID();
            const contactId = randomUUID();
            // Required legacy column. A non-document marker cannot match a real CNPJ digest.
            await db.insert(organizations).values({
                id: organizationId, tenantId, legalName: nameFallback, cnpjHash: 'pending:' + organizationId,
            });
            await db.insert(customers).values({
                id: customerId, tenantId, organizationId, segment: 'Lead Novo', status: 'ativo',
            });
            await db.insert(customerContacts).values({
                id: contactId, tenantId, customerId, organizationId, name: nameFallback,
                phoneHash: hash, phoneEncrypted: encryptString(e164), isPrimary: true,
            });
            return { customerId, organizationId, contactId, isNew: true };
        };
        return transaction ? resolve(transaction) : withIdentityLock(tenantId, resolve);
    }
};
