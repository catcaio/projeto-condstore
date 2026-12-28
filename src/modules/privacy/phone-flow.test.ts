import { expect, it, vi } from 'vitest';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import type { SQL } from 'drizzle-orm';
import { getDb } from '@/infra/db';
import { encryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { customerResolutionService } from '@/modules/customers/customer-resolution.service';
import { conversationRepository } from '@/modules/conversations/infrastructure/conversation.repository';
import { messageRepository } from '@/infra/repositories/message.repository';
import { endUserConsentRepository } from '@/infra/repositories/end-user-consent.repository';
import { funnelRepository, FunnelStage } from '@/modules/funnel/funnel.repository';
import { tenants, customerContacts, organizations, conversations, messages, freightFunnelEvents, endUserConsents, userConsentsLog } from '@/drizzle/schema';

vi.mock('@/infra/db', () => ({ getDb: vi.fn() }));
vi.mock('@/infra/redis.client', () => ({ redisClient: { isAvailable: () => false } }));
vi.mock('@/modules/finops', () => ({ planEnforcementService: { invalidateCache: vi.fn() } }));
vi.mock('@/infra/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type Row = Record<string, string | boolean | Date>;
function fixture() {
    const tables = new Map<unknown, Row[]>();
    function rows(table: unknown) {
        if (!tables.has(table)) tables.set(table, []);
        return tables.get(table)!;
    }
    let queue = Promise.resolve();
    const lock = vi.fn(async () => [{ id: 'owner' }]);
    const db = {
        transaction(work: (tx: unknown) => Promise<unknown>) {
            const result = queue.then(() => work(db));
            queue = result.then(() => {}, () => {});
            return result;
        },
        insert: (table: unknown) => ({
            values(row: Row) {
                rows(table).push(row);
                return { onDuplicateKeyUpdate: vi.fn() };
            },
        }),
        select: () => ({ from: (table: unknown) => ({
            where(condition: SQL) {
                const { params } = new MySqlDialect().sqlToQuery(condition);
                if (table === tenants) return { for: lock };
                const found = rows(table).filter(r => r.tenantId === params[0] &&
                    (params.includes(r.phoneHash) || params.includes(r.id)));
                if (table === endUserConsents || table === userConsentsLog) return Object.assign(found, { for: async () => [...found] });
                const limit = (n: number) => {
                    const result = found.slice(0, n).map(r => table === customerContacts ? { ...r, contactId: r.id } : r);
                    return Object.assign(result, { for: async () => [...result] });
                };
                return { limit, orderBy: () => ({ limit }) };
            },
        }) }),
    };
    vi.mocked(getDb).mockResolvedValue(db as never);
    return { rows, lock, db };
}

const number = 'whatsapp:+55 (11) 3000-0000';
it('keeps CRM, open conversation, messages, funnel and consent aligned across concurrent deliveries', async () => {
    const { rows, lock } = fixture();
    for (const tenant of ['a', 'b']) {
        const { hash, e164 } = phoneKeys(number, tenant);
        const resolve = () => customerResolutionService.resolveOrCreateCustomer(tenant, e164);
        const [first, second] = await Promise.all([resolve(), resolve()]);
        expect(first.customerId).toEqual(second.customerId);
        expect(second.isNew).toBe(false);
        const open = () => conversationRepository.findOrCreateConversationByPhone(tenant, hash, encryptString(e164), first);
        const [one, two] = await Promise.all([open(), open()]);
        expect(one.id).toBe(two.id);
        await messageRepository.saveInboundMessage({ tenantId: tenant, messageSid: tenant, fromPhone: number,
            body: 'synthetic', rawPayload: '{}', direction: 'inbound', intent: 'unknown' });
        await endUserConsentRepository.recordOptIn(tenant, hash, 'test', {
            phone: number, contactId: first.contactId, receivedAt: Date.now(), isNew: true,
        });
        expect((await endUserConsentRepository.getConsent(tenant, hash))?.consentGiven).toBe(true);
        await funnelRepository.saveEvent({ tenantId: tenant, phoneNumber: '1130000000', sessionId: hash, stage: FunnelStage.FLOW_STARTED });
        for (const table of [customerContacts, conversations, messages, freightFunnelEvents, endUserConsents]) {
            expect(rows(table).filter(r => r.tenantId === tenant)).toEqual([expect.objectContaining({ phoneHash: hash })]);
        }
        expect(rows(organizations).at(-1)?.cnpjHash).toMatch(/^pending:/);
    }
    expect(lock).toHaveBeenCalledTimes(10);
    expect(lock).toHaveBeenCalledWith('update');
    expect(await endUserConsentRepository.getConsent('b', phoneKeys(number, 'a').hash)).toBeNull();
});

it('does not insert after ambiguous contact, failed lookup or invalid input', async () => {
    const { rows, db } = fixture();
    const keys = phoneKeys(number, 'a');
    rows(customerContacts).push(...keys.contact.slice(0, 2).map(phoneHash => ({ tenantId: 'a', phoneHash })));
    const resolve = () => customerResolutionService.resolveOrCreateCustomer('a', number);
    await expect(resolve()).rejects.toThrow('AMBIGUOUS_CONTACT');
    vi.spyOn(db, 'select').mockImplementation(() => { throw new Error('query failed'); });
    await expect(resolve()).rejects.toThrow('query failed');
    await expect(customerResolutionService.resolveOrCreateCustomer('a', 'invalid')).rejects.toThrow();
    expect(rows(organizations)).toHaveLength(0);
});

it('denies a legacy grant alone and preserves revocation across versions', async () => {
    const { rows } = fixture();
    const { hash, conversation } = phoneKeys(number, 'a');
    const read = () => endUserConsentRepository.getConsent('a', hash, conversation);
    rows(endUserConsents).push({ tenantId: 'a', phoneHash: conversation[1], consentGiven: true });
    expect(await read()).toBeNull();
    rows(customerContacts).push({ id: 'c', tenantId: 'a', phoneHash: hash, phoneEncrypted: encryptString(number) });
    expect(await endUserConsentRepository.recordOptIn('a', hash, 'test', {
        phone: number, contactId: 'c', receivedAt: Date.now(), isNew: false,
    })).toBe(true);
    await endUserConsentRepository.revokeConsent('a', conversation[1], 'test');
    expect((await read())?.consentGiven).toBe(false);
});

it('requires a verified newer v1 grant and treats simultaneous or later denials as final', async () => {
    const { rows } = fixture();
    const keys = phoneKeys(number, 'a');
    const legacy = keys.conversation[1];
    const read = () => endUserConsentRepository.getConsent('a', keys.hash, keys.conversation);
    const state = (phoneHash: string, consentGiven: boolean) => ({ tenantId: 'a', phoneHash, consentGiven });
    rows(customerContacts).push({ tenantId: 'a', phoneHash: legacy, phoneEncrypted: encryptString(number) });
    rows(endUserConsents).push(state(legacy, false), { ...state(keys.hash, true), consentTimestamp: new Date(3000) });
    const log = rows(userConsentsLog);
    log.push({ ...state(keys.hash, true), timestamp: new Date(3000), source: 'whatsapp_frank' });
    expect((await read())?.consentGiven).toBe(false);
    log.push({ ...state(legacy, false), timestamp: new Date(2000) });
    expect((await read())?.consentGiven).toBe(true);
    rows(customerContacts).push({ ...rows(customerContacts)[0] });
    expect((await read())?.consentGiven).toBe(false);
    rows(customerContacts).pop();
    log.push({ ...state(legacy, false), timestamp: new Date(3000) });
    expect((await read())?.consentGiven).toBe(false);
    log.push({ ...state(legacy, false), timestamp: new Date(4000) });
    expect((await read())?.consentGiven).toBe(false);
    rows(endUserConsents)[1].consentGiven = false;
    expect((await read())?.consentGiven).toBe(false);
});

it('checks revocation under lock before renewal and preserves prior audit entries', async () => {
    const { rows } = fixture();
    const keys = phoneKeys(number, 'a');
    const original = { tenantId: 'a', phoneHash: keys.conversation[1], consentGiven: false };
    const event = { ...original, timestamp: new Date(2000) };
    rows(customerContacts).push({ id: 'c', tenantId: 'a', phoneHash: keys.hash, phoneEncrypted: encryptString(number) });
    rows(endUserConsents).push(original);
    rows(userConsentsLog).push(event);
    const accept = (verifiedDecisionAt: number | undefined, contactId = 'c') =>
        endUserConsentRepository.recordOptIn('a', keys.hash, 'whatsapp_frank',
            { phone: number, contactId, receivedAt: 4000, verifiedDecisionAt, isNew: false });
    expect(await accept(undefined)).toBe(false);
    expect(await accept(4001)).toBe(false);
    expect(await accept(1999)).toBe(false);
    expect(await accept(2999)).toBe(false);
    expect(await accept(3000, 'changed')).toBe(false);
    expect(rows(userConsentsLog)).toEqual([event]);
    expect(await accept(3000)).toBe(true);
    expect(rows(userConsentsLog)).toEqual([event, expect.objectContaining({ consentGiven: true, phoneHash: keys.hash })]);
    expect((await endUserConsentRepository.getConsent('a', keys.hash))?.consentGiven).toBe(true);
    await endUserConsentRepository.revokeConsent('a', keys.conversation[1], 'test');
    expect((await endUserConsentRepository.getConsent('a', keys.hash))?.consentGiven).toBe(false);
});

it('rejects a missing or foreign organization even if contact and customer agree', async () => {
    const { rows } = fixture();
    const resolve = () => customerResolutionService.resolveOrCreateCustomer('a', number);
    await resolve();
    const [organization] = rows(organizations);
    organization.tenantId = 'b';
    await expect(resolve()).rejects.toThrow('CONTACT_ORGANIZATION_MISMATCH');
    rows(organizations).pop();
    await expect(resolve()).rejects.toThrow('CONTACT_ORGANIZATION_MISMATCH');
    expect(rows(customerContacts)).toHaveLength(1);
    expect(rows(organizations)).toHaveLength(0);
});
