import { checkPhoneWork, currentPhoneWork } from './phone-work';
import { effectiveConsent } from '../pii/consent';
import { decryptString } from '../pii/crypto';
import { phoneKeys } from '../pii/phone';
import { eq, and, sql, inArray } from 'drizzle-orm';
import { getDb } from '../db';
import { customerContacts, endUserConsents, userConsentsLog, tenants } from '../../drizzle/schema';
import { randomUUID } from 'crypto';

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0];

export const endUserConsentRepository = {
    async getConsent(tenantId: string, phoneHash: string, aliases: string[] = [], transaction?: Transaction, forWrite = false) {
        const db = transaction ?? await getDb();
        // Hash-only readers must not bypass revocations under other versions.
        if (!aliases.length) {
            if (!phoneHash.startsWith('v1:')) return null;
            const contacts = await db.select({ phoneEncrypted: customerContacts.phoneEncrypted })
                .from(customerContacts).where(and(eq(customerContacts.tenantId, tenantId),
                    eq(customerContacts.phoneHash, phoneHash))).limit(2);
            if (contacts.length !== 1 || !contacts[0].phoneEncrypted) return null;
            const keys = phoneKeys(decryptString(contacts[0].phoneEncrypted), tenantId);
            if (keys.hash !== phoneHash) return null;
            aliases = [...keys.contact, ...keys.message];
        }
        const records = await db.select().from(endUserConsents).where(and(
            eq(endUserConsents.tenantId, tenantId),
            inArray(endUserConsents.phoneHash, [phoneHash, ...aliases]),
        ));
        const denial = records.find(row => !row.consentGiven);
        const current = records.find(row => row.phoneHash === phoneHash);
        if (!current?.consentGiven) return denial ?? current ?? null;
        const contacts = await db.select({ phoneEncrypted: customerContacts.phoneEncrypted })
            .from(customerContacts).where(and(eq(customerContacts.tenantId, tenantId),
                inArray(customerContacts.phoneHash, [phoneHash, ...aliases]))).limit(2);
        if (contacts.length !== 1 || !contacts[0].phoneEncrypted) return denial ?? null;
        const keys = phoneKeys(decryptString(contacts[0].phoneEncrypted), tenantId);
        const hashes = [...keys.contact, ...keys.message];
        if (keys.hash !== phoneHash || records.some(row => !hashes.includes(row.phoneHash))) return denial ?? null;
        const history = await db.select().from(userConsentsLog).where(and(
            eq(userConsentsLog.tenantId, tenantId), inArray(userConsentsLog.phoneHash, hashes)));
        if ((forWrite || currentPhoneWork()) && !checkPhoneWork(tenantId, phoneHash, history)) {
            throw Error('STALE_PHONE_WORK');
        }
        return effectiveConsent(phoneHash, records, history);
    },

    async recordOptIn(tenantId: string, phoneHash: string, source: string,
        inbound: {
            phone: string; contactId: string | null; receivedAt: number; isNew: boolean;
            // Only a trusted adapter with independent evidence can supply this.
            verifiedDecisionAt?: number;
        }, transaction?: Transaction, ipHash?: string) {
        const record = async (tx: Transaction) => {
            const keys = phoneKeys(inbound.phone, tenantId);
            if (keys.hash !== phoneHash || !inbound.contactId) return false;
            const [owner] = await tx.select({ id: tenants.id }).from(tenants)
                .where(eq(tenants.id, tenantId)).for('update');
            if (!owner) return false;
            const contacts = await tx.select({ id: customerContacts.id, phoneEncrypted: customerContacts.phoneEncrypted })
                .from(customerContacts).where(and(eq(customerContacts.tenantId, tenantId),
                    inArray(customerContacts.phoneHash, keys.contact))).limit(2).for('update');
            if (contacts.length !== 1 || contacts[0].id !== inbound.contactId || !contacts[0].phoneEncrypted ||
                phoneKeys(decryptString(contacts[0].phoneEncrypted), tenantId).hash !== phoneHash) return false;
            const hashes = [...keys.contact, ...keys.message];
            const records = await tx.select().from(endUserConsents).where(and(
                eq(endUserConsents.tenantId, tenantId), inArray(endUserConsents.phoneHash, hashes))).for('update');
            const history = await tx.select().from(userConsentsLog).where(and(
                eq(userConsentsLog.tenantId, tenantId), inArray(userConsentsLog.phoneHash, hashes))).for('update');
            if (currentPhoneWork() && !checkPhoneWork(tenantId, phoneHash, history)) return false;
            const revocations = history.filter(row => !row.consentGiven);
            // A delayed webhook can arrive after revocation. Receipt is not proof
            // that the user's decision postdates it. Compare at DB precision.
            const decision = inbound.verifiedDecisionAt;
            if (decision !== undefined && (!Number.isSafeInteger(decision) || decision <= 0 ||
                decision > inbound.receivedAt || decision > Date.now())) return false;
            const now = new Date(decision ?? Date.now());
            const decisionSecond = Math.floor(now.getTime() / 1000) * 1000;
            // A blocked-attempt placeholder is not a recorded revocation.
            const denied = records.filter(row => !row.consentGiven &&
                (row.phoneHash !== phoneHash || row.consentSource || !row.blockedAttempts));
            if ((revocations.length && decision === undefined) ||
                (inbound.isNew && (denied.length || revocations.length)) ||
                !denied.every(row => revocations.some(event => event.phoneHash === row.phoneHash)) ||
                !revocations.every(row => row.timestamp.getTime() < decisionSecond)) return false;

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
            return true;
        };
        return transaction ? record(transaction) : (await getDb()).transaction(record);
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
