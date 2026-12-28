import { currentPhoneWork } from './phone-work';
import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { queueJobs } from '@/drizzle/schema';
import { getDb } from '../db';
import { endUserConsentRepository } from './end-user-consent.repository';

type Db = Awaited<ReturnType<typeof getDb>>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const type = 'privacy_retired_session_v1';
const marker = (tenant: string, session: string) => createHash('sha256')
    .update(JSON.stringify([type, tenant, session.toLowerCase()])).digest('hex').slice(0, 36);

// A retired opaque session cannot be reopened by a later phone grant.
export async function retireSessions(tx: Tx, tenantId: string, sessions: string[]) {
    const ids = [...new Set(sessions.filter(s => !s.startsWith('v1:')).map(s => marker(tenantId, s)))];
    for (let offset = 0; offset < ids.length; offset += 256) {
        const batch = ids.slice(offset, offset + 256);
        const existing = await tx.select({ id: queueJobs.id }).from(queueJobs).where(and(
            eq(queueJobs.tenantId, tenantId), eq(queueJobs.type, type), inArray(queueJobs.id, batch)));
        const prior = new Set(existing.map(row => row.id));
        const rows = batch.filter(id => !prior.has(id)).map(id => ({ id, tenantId, type, status: 'retired', payload: {} }));
        if (rows.length) await tx.insert(queueJobs).values(rows);
    }
}

export async function assertNotRetired(tx: Tx, tenantId: string, sessionId: string) {
    const [retired] = await tx.select({ id: queueJobs.id }).from(queueJobs).where(and(
        eq(queueJobs.tenantId, tenantId), eq(queueJobs.type, type), eq(queueJobs.id, marker(tenantId, sessionId)))).for('share');
    if (retired) throw new Error('SESSION_RETIRED');
}

// Only canonical phone sessions use the consent store. Opaque, non-phone session
// identifiers are checked against retired sessions.
export async function phoneSessionWrite<T>(
    tenantId: string, sessionId: string | null | undefined, aliases: string[] | undefined,
    write: (db: Db | Tx) => Promise<T>,
): Promise<T> {
    const db = await getDb();
    const scope = currentPhoneWork();
    if (!sessionId && !scope) return write(db);
    return db.transaction(async tx => {
        if (sessionId && !sessionId.startsWith('v1:')) await assertNotRetired(tx, tenantId, sessionId);
        const hash = sessionId?.startsWith('v1:') ? sessionId : scope?.hash;
        if (hash) {
            const grant = await endUserConsentRepository.getConsent(tenantId, hash, aliases, tx, true);
            if (!grant?.consentGiven) throw new Error('INBOUND_CONSENT_CHANGED');
        }
        return write(tx);
    }, { isolationLevel: 'serializable' });
}
