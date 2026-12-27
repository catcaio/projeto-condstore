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
import { tenants, customerContacts, organizations, conversations, messages, freightFunnelEvents, endUserConsents } from '@/drizzle/schema';

vi.mock('@/infra/db', () => ({ getDb: vi.fn() }));
vi.mock('@/infra/redis.client', () => ({ redisClient: { isAvailable: () => false } }));
vi.mock('@/modules/finops', () => ({ planEnforcementService: { invalidateCache: vi.fn() } }));
vi.mock('@/infra/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type Row = Record<string, string | boolean>;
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
                if (table === endUserConsents) return found;
                const limit = async (n: number) => found.slice(0, n)
                    .map(r => table === customerContacts ? { ...r, contactId: r.id } : r);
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
        await funnelRepository.saveEvent({ tenantId: tenant, phoneNumber: '1130000000', sessionId: hash, stage: FunnelStage.FLOW_STARTED });
        await endUserConsentRepository.recordOptIn(tenant, hash, 'test');
        expect((await endUserConsentRepository.getConsent(tenant, hash))?.consentGiven).toBe(true);
        for (const table of [customerContacts, conversations, messages, freightFunnelEvents, endUserConsents]) {
            expect(rows(table).filter(r => r.tenantId === tenant)).toEqual([expect.objectContaining({ phoneHash: hash })]);
        }
        expect(rows(organizations).at(-1)?.cnpjHash).toMatch(/^pending:/);
    }
    expect(lock).toHaveBeenCalledTimes(8);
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
    await endUserConsentRepository.recordOptIn('a', hash, 'test');
    await endUserConsentRepository.revokeConsent('a', conversation[1], 'test');
    expect((await read())?.consentGiven).toBe(false);
});
