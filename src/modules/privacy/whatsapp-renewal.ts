import { createHash, randomBytes } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { queueJobs, userConsentsLog } from '@/drizzle/schema';
import { phoneKeys } from '@/infra/pii/phone';
import { endUserConsentRepository as consent } from '@/infra/repositories/end-user-consent.repository';
import { resolveCustomerByPhone, withIdentityLock } from '@/modules/customers/identity-resolver/identity-resolver.service';

const digest = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const type = 'whatsapp_consent_challenge_v1';
const status = 'awaiting_consent';
const lifetime = 300_000;

// A non-runnable SQL slot per identity. Only the signed webhook receives the plaintext.
export async function renewWhatsAppConsent(tenantId: string, phone: string, response?: string) {
    const keys = phoneKeys(phone, tenantId);
    const hashes = [...keys.contact, ...keys.message];
    return withIdentityLock(tenantId, async tx => {
        const identity = await resolveCustomerByPhone(tenantId, phone, tx);
        if (!identity?.contactId || !identity.customerId || !identity.organizationId) return;
        const history = await tx.select().from(userConsentsLog).where(and(
            eq(userConsentsLog.tenantId, tenantId), inArray(userConsentsLog.phoneHash, hashes))).for('update');
        if (!history.some(event => !event.consentGiven)) return;
        if ((await consent.getConsent(tenantId, keys.hash, hashes, tx))?.consentGiven) return;

        const id = digest([type, tenantId, keys.hash]).slice(0, 36);
        const scope = and(eq(queueJobs.tenantId, tenantId), eq(queueJobs.id, id),
            eq(queueJobs.type, type), eq(queueJobs.status, status));
        const [slot] = await tx.select().from(queueJobs).where(scope).for('update');
        // IDs distinguish two revocations even at identical database timestamps.
        const epoch = digest([tenantId, keys.hash, identity.contactId, identity.customerId,
            identity.organizationId, history.map(event => event.id).sort()]);
        const now = Date.now();
        const expires = slot?.scheduledAt.getTime();
        const live = slot && expires > now && expires <= now + lifetime;
        if (!response) {
            if (live) return;
            const code = randomBytes(12).toString('hex');
            const values = { payload: { proof: digest([epoch, code]) }, attempts: 0,
                scheduledAt: new Date(Math.floor(now / 1000) * 1000 + lifetime) };
            if (slot) await tx.update(queueJobs).set(values).where(scope);
            else await tx.insert(queueJobs).values({ id, type, status, tenantId, ...values });
            return code;
        }
        if (!live || slot.attempts >= 3) return;
        await tx.update(queueJobs).set({ attempts: slot.attempts + 1 }).where(scope);
        if ((slot.payload as { proof?: string })?.proof !== digest([epoch, response])) return;
        // Possession proves a decision after issuance. Never infer it from delivery alone.
        const accepted = await consent.recordOptIn(tenantId, keys.hash, 'whatsapp_challenge', {
            phone, contactId: identity.contactId, isNew: false, receivedAt: now, verifiedDecisionAt: Math.floor(now / 1000) * 1000,
        }, tx);
        if (accepted) {
            if (Date.now() >= expires) throw new Error('CONSENT_CHALLENGE_EXPIRED');
            await tx.delete(queueJobs).where(scope);
        }
    });
}

export async function discardChallenge(tx: import('./phone-snapshot').PrivacyTx, tenantId: string, hash: string) {
    await tx.delete(queueJobs).where(and(eq(queueJobs.tenantId, tenantId), eq(queueJobs.type, type),
        eq(queueJobs.id, digest([type, tenantId, hash]).slice(0, 36)), eq(queueJobs.status, status)));
}
