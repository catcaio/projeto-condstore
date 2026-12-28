import { getDb } from '../db';
import { endUserConsentRepository } from './end-user-consent.repository';

type Db = Awaited<ReturnType<typeof getDb>>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// Only canonical phone sessions use the consent store. Opaque, non-phone session
// identifiers keep their own lifecycle. Aliases are derived internally, never persisted.
export async function phoneSessionWrite<T>(
    tenantId: string, sessionId: string | null | undefined, aliases: string[] | undefined,
    write: (db: Db | Tx) => Promise<T>,
): Promise<T> {
    const db = await getDb();
    if (!sessionId?.startsWith('v1:')) return write(db);
    return db.transaction(async tx => {
        const grant = await endUserConsentRepository.getConsent(tenantId, sessionId, aliases, tx);
        if (!grant?.consentGiven) throw new Error('INBOUND_CONSENT_CHANGED');
        return write(tx);
    }, { isolationLevel: 'serializable' });
}
