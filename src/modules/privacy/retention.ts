import { getDb } from '@/infra/db';
import { readPhoneSnapshot, type PrivacyTx } from './phone-snapshot';
import { planTransition } from './phone-transition';
import { sql } from 'drizzle-orm';

export function retentionCutoff(days: string, now = Date.now()) {
    if (!/^[1-9]\d*$/.test(days)) throw new Error('INVALID_RETENTION_DAYS');
    const date = new Date(now - Number(days) * 86400000);
    if (!Number.isFinite(date.getTime())) throw new Error('INVALID_RETENTION_DAYS');
    return date;
}

// Missing consent is not proof of revocation. Never purge unlinked legacy records.
export function retentionPredicate(tenantId: string, cutoff: Date) {
    if (!tenantId.trim() || !Number.isFinite(cutoff.getTime())) throw new Error('INVALID_RETENTION_SCOPE');
    return sql`m.tenant_id = ${tenantId} AND m.created_at < ${cutoff}
        AND m.phone_hash LIKE 'v1:%' AND length(m.phone_hash) = 63
        AND m.from_phone_hash = m.phone_hash
        AND (SELECT count(*) FROM customer_contacts c
             WHERE c.tenant_id = m.tenant_id AND c.phone_hash = m.phone_hash) = 1
        AND EXISTS (SELECT 1 FROM end_user_consents e
             WHERE e.tenant_id = m.tenant_id AND e.phone_hash = m.phone_hash AND e.consent_given = false)
        AND EXISTS (SELECT 1 FROM user_consents_log l
             WHERE l.tenant_id = m.tenant_id AND l.phone_hash = m.phone_hash AND l.consent_given = false)`;
}

export async function withRetentionSnapshot<T>(tenant: string, work: (tx: PrivacyTx) => Promise<T>) {
    return (await getDb()).transaction(async tx => {
        const { report } = planTransition(tenant, await readPhoneSnapshot(tenant, tx));
        if (report.conflicts || report.unrecoverable || report.pending) throw new Error('UNRESOLVED_TRANSITION');
        return work(tx);
    }, { isolationLevel: 'serializable' });
}
