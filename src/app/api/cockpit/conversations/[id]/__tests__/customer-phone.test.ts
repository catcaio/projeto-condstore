import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SQL } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { getDb } from '@/infra/db';
import { encryptString, decryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { customerContacts, conversations, tenants, customers, organizations, frankSessionState } from '@/drizzle/schema';
import { publishOperationalEvent } from '@/lib/events/operational-event-bus';
import { GET } from '../route';
import { POST } from '../customer/route';

vi.mock('@/infra/db', () => ({ getDb: vi.fn(), withTenantNotDeleted: (_table: unknown, _tenant: string, condition: SQL) => condition }));
vi.mock('@/modules/conversations/server', () => ({
    conversationService: {
        getConversationById: async () => conversation,
        getConversationMessages: async () => [],
    },
}));
vi.mock('@/infra/auth/guards', () => ({ requireAdmin: async () => ({ ok: true, session: { tenantId: 'a' } }) }));
vi.mock('@/infra/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/events/operational-event-bus', () => ({ publishOperationalEvent: vi.fn() }));

const keys = phoneKeys('1130000000', 'a');
type Row = Record<string, string>;
const contacts: Row[] = [];
let conversation: Row;
let fail: boolean;
const lock = vi.fn();
const params = (sql: SQL) => new MySqlDialect().sqlToQuery(sql).params;
beforeEach(() => {
    vi.clearAllMocks();
    contacts.length = 0;
    fail = false;
    conversation = { id: 'c', tenantId: 'a', phoneHash: keys.conversation[1], phoneEncrypted: encryptString('whatsapp:' + keys.e164) };
    let queue = Promise.resolve();
    const db = {
        transaction(work: (tx: unknown) => Promise<unknown>) {
            const result = queue.then(() => work(db));
            queue = result.then(() => {}, () => {});
            return result;
        },
        select: () => ({ from: (table: unknown) => ({ where: (sql: SQL) => {
            const [tenant, ...ids] = params(sql);
            if (table === tenants) return { for: (mode: string) => { lock(tenant, mode); return [{ id: tenant }]; } };
            if (table === customerContacts && fail) throw new Error('private detail');
            const rows = table === conversations ? [conversation] : table === customerContacts ? contacts : [];
            if (table === customers) return { limit: () => [{ id: 'cust', organizationId: 'one' }] };
            if (table === organizations) return { limit: () => tenant === 'a' && ids.includes('one') ? [{ id: 'one' }] : [] };
            if (table === frankSessionState) return { limit: () => [{ customerId: 'foreign', organizationId: 'two' }] };
            const found = rows.filter(r => r.tenantId === tenant && ids.includes(table === conversations ? r.id : r.phoneHash));
            return { orderBy: () => [], limit: (n: number) => Object.assign(found.slice(0, n), { for: () => found.slice(0, n) }) };
        } }) }),
        insert: (table: unknown) => ({ values: (row: Row) => {
            if (table === customerContacts) contacts.push(row);
        } }),
        update: () => ({ set: (row: Row) => ({ where: (sql: SQL) => {
            expect(params(sql)).toEqual(expect.arrayContaining(['a', 'c']));
            Object.assign(conversation, row);
            return [{ affectedRows: 1 }];
        } }) }),
    };
    vi.mocked(getDb).mockResolvedValue(db as never);
});

const submit = () => POST(new NextRequest('http://localhost/', {
    method: 'POST', body: JSON.stringify({ name: 'Synthetic', tenantId: 'b' }),
}), { params: Promise.resolve({ id: 'c' }) });

it('creates one canonical contact and links both IDs under the tenant lock', async () => {
    contacts.push({ tenantId: 'b', phoneHash: keys.conversation[1] });
    const results = await Promise.all([submit(), submit()]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(lock).toHaveBeenCalledWith('a', 'update');
    expect(contacts).toHaveLength(2);
    expect(contacts[1]).toMatchObject({ tenantId: 'a', phoneHash: keys.hash });
    expect(decryptString(contacts[1].phoneEncrypted)).toBe(keys.e164);
    expect(conversation).toMatchObject({ customerId: contacts[1].customerId, organizationId: contacts[1].organizationId });
    expect(publishOperationalEvent).toHaveBeenCalledTimes(2);
});

it('rejects canonical and shared CRM matches without creating or merging records', async () => {
    contacts.push({ tenantId: 'a', phoneHash: keys.hash, organizationId: 'one' });
    expect((await submit()).status).toBe(400);
    contacts.push({ tenantId: 'a', phoneHash: keys.contact[2], organizationId: 'two' });
    expect((await submit()).status).toBe(409);
    expect(contacts).toHaveLength(2);
    expect(publishOperationalEvent).not.toHaveBeenCalled();
});

it('refuses a foreign conversation, existing link, unverifiable phone or failed lookup', async () => {
    conversation.tenantId = 'b';
    expect((await submit()).status).toBe(404);
    conversation.tenantId = 'a';
    conversation.organizationId = 'other';
    expect((await submit()).status).toBe(409);
    delete conversation.organizationId;
    conversation.phoneHash = 'mismatch';
    expect((await submit()).status).toBe(409);
    conversation.phoneHash = keys.hash;
    fail = true;
    const response = await submit();
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('private detail');
    expect(contacts).toHaveLength(0);
    expect(publishOperationalEvent).not.toHaveBeenCalled();
});

it('does not combine a CRM contact with another organization or stale session', async () => {
    const read = async () => {
        const response = await GET(new NextRequest('http://localhost/'), { params: Promise.resolve({ id: 'c' }) });
        expect(response.status).toBe(200);
        return (await response.json()).data;
    };
    conversation.organizationId = 'two';
    contacts.push({ id: 'contact', tenantId: 'a', phoneHash: keys.hash, phoneEncrypted: encryptString(keys.e164),
        customerId: 'cust', organizationId: 'one' });
    expect((await read()).contact).toBeNull();
    conversation.organizationId = 'one';
    const resolved = await read();
    expect(resolved.contact.id).toBe('contact');
    expect(resolved.frankSession).toBeNull();
    contacts.push({ ...contacts[0], organizationId: 'two', customerId: 'other' });
    expect((await read()).contact).toBeNull();
});
