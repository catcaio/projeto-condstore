import { eq, and, sql, inArray } from 'drizzle-orm';
import { getDb } from '../db';
import { endUserConsents, userConsentsLog } from '../../drizzle/schema';
import { randomUUID } from 'crypto';

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];

export const endUserConsentRepository = {
    async getConsent(tenantId: string, phoneHash: string, aliases: string[] = []) {
        const db = await getDb();
        const records = await db.select().from(endUserConsents).where(and(
            eq(endUserConsents.tenantId, tenantId),
            inArray(endUserConsents.phoneHash, [phoneHash, ...aliases]),
        ));
        // A legacy grant alone cannot authorize v1. Never discard a conflicting denial.
        return records.find(row => !row.consentGiven) ??
            records.find(row => row.phoneHash === phoneHash) ?? null;
    },

    async recordOptIn(tenantId: string, phoneHash: string, source: string, ipHash?: string) {
        const db = await getDb();
        const now = new Date();

        // Use transaction to update both state and log
        await db.transaction(async (tx) => {
            // Upsert the main consent record
            await tx
                .insert(endUserConsents)
                .values({
                    tenantId,
                    phoneHash,
                    consentGiven: true,
                    consentTimestamp: now,
                    consentSource: source,
                    createdAt: now,
                    updatedAt: now,
                })
                .onDuplicateKeyUpdate({
                    set: {
                        consentGiven: true,
                        consentTimestamp: now,
                        consentSource: source,
                        updatedAt: now,
                    }
                });

            // Insert audit log
            await tx.insert(userConsentsLog).values({
                id: randomUUID(),
                tenantId,
                phoneHash,
                consentGiven: true,
                timestamp: now,
                ipHash: ipHash || null,
                source,
            });
        });
    },

    async revokeConsent(tenantId: string, phoneHash: string, source: string, ipHash?: string) {
        return this.revokeIdentities(tenantId, [phoneHash], source, undefined, ipHash);
    },

    async revokeIdentities(tenantId: string, keys: string[], source: string, transaction?: Transaction, ipHash?: string) {
        const now = new Date();
        const revoke = async (tx: Transaction) => {
            for (const phoneHash of [...new Set(keys)].sort()) {
                await tx.insert(endUserConsents).values({
                    tenantId, phoneHash, consentGiven: false, updatedAt: now, consentSource: source,
                }).onDuplicateKeyUpdate({ set: { consentGiven: false, updatedAt: now, consentSource: source } });
                await tx.insert(userConsentsLog).values({
                    id: randomUUID(), tenantId, phoneHash, consentGiven: false,
                    timestamp: now, ipHash: ipHash || null, source,
                });
            }
        };
        if (transaction) return revoke(transaction);
        return (await getDb()).transaction(revoke);
    },

    async incrementBlockedAttempts(tenantId: string, phoneHash: string) {
        const db = await getDb();
        const now = new Date();

        await db.insert(endUserConsents)
            .values({
                tenantId,
                phoneHash,
                consentGiven: false,
                blockedAttempts: 1,
                createdAt: now,
                updatedAt: now,
            })
            .onDuplicateKeyUpdate({
                set: {
                    blockedAttempts: sql`${endUserConsents.blockedAttempts} + 1`,
                    updatedAt: now,
                }
            });
    }
};
