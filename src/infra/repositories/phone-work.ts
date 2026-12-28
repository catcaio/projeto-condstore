import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { userConsentsLog } from '@/drizzle/schema';
import { getDb } from '../db';
import { phoneKeys } from '../pii/phone';

type Decision = { id: string; consentGiven: boolean };
type Scope = { tenantId: string; hash: string; epoch: string };
type Db = Awaited<ReturnType<typeof getDb>>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
const work = new AsyncLocalStorage<Scope>();

// Immutable denial IDs survive timestamp ties, alias consolidation and renewed grants.
function epoch(tenant: string, hash: string, history: Decision[]) {
    const ids = history.filter(row => !row.consentGiven).map(row => row.id).sort();
    return createHash('sha256').update(JSON.stringify([tenant, hash, ids])).digest('hex');
}

async function decisions(db: Db | Tx, tenant: string, hashes: string[]) {
    return db.select({ id: userConsentsLog.id, consentGiven: userConsentsLog.consentGiven })
        .from(userConsentsLog).where(and(eq(userConsentsLog.tenantId, tenant),
            inArray(userConsentsLog.phoneHash, hashes), eq(userConsentsLog.consentGiven, false)));
}

export const currentPhoneWork = () => work.getStore();

export function checkPhoneWork(tenant: string, hash: string, history: Decision[]) {
    const scope = currentPhoneWork();
    // Legacy synchronous callers have no generation. Never let them cross a denial.
    if (!scope) return !history.some(row => !row.consentGiven);
    return scope.tenantId === tenant && scope.hash === hash && scope.epoch === epoch(tenant, hash, history);
}

export async function checkTransportWork(tx: Tx, tenant: string, phone: string) {
    const keys = phoneKeys(phone, tenant);
    return checkPhoneWork(tenant, keys.hash, await decisions(tx, tenant, [...keys.contact, ...keys.message]));
}

// Only at ingress. Descendants (including detached promises) inherit the original epoch.
export async function withPhoneWork<T>(tenantId: string, phone: string, run: () => Promise<T>) {
    const keys = phoneKeys(phone, tenantId);
    if (currentPhoneWork()) {
        if (currentPhoneWork()?.tenantId !== tenantId || currentPhoneWork()?.hash !== keys.hash) throw Error('IDENTITY_CHANGED');
        return run();
    }
    const history = await decisions(await getDb(), tenantId, [...keys.contact, ...keys.message]);
    return work.run({ tenantId, hash: keys.hash, epoch: epoch(tenantId, keys.hash, history) }, run);
}

// A queue consumer must use the persisted origin, never mint a fresh epoch at dequeue.
export function resumePhoneWork<T>(tenantId: string, hash: string, value: unknown, run: () => Promise<T>) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw Error('WORK_ORIGIN_REQUIRED');
    return work.run({ tenantId, hash, epoch: value }, run);
}
