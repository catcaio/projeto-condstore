import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import type { SQL } from 'drizzle-orm';
import { POST } from '@/app/api/tenants/[tenantId]/privacy/export-user/route';
import { DELETE } from '@/app/api/tenants/[tenantId]/privacy/purge-user/route';
import { getDb } from '@/infra/db';
import { encryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { customerContacts, messages, freightFunnelEvents, endUserConsents, queueJobs, frankEvents } from '@/drizzle/schema';
import { vectorPurgeService } from '@/modules/privacy/vector-purge.service';

vi.mock('@/infra/db', () => ({ getDb: vi.fn() }));
vi.mock('@/infra/auth/tenant-route-guard', () => ({
    requireAdminSession: async () => ({ ok: true, tenantId: 'a' }),
}));
vi.mock('@/modules/privacy/vector-purge.service', () => ({
    vectorPurgeService: { deleteEvents: vi.fn().mockResolvedValue(undefined) },
}));

const keys = phoneKeys('1130000000', 'a');
const ctx = { params: Promise.resolve({ tenantId: 'a' }) };
const headers = { 'Idempotency-Key': '00000000-0000-4000-8000-000000000001' };
const request = () => new NextRequest('http://localhost/', {
    method: 'POST', headers, body: JSON.stringify({ phoneHash: keys.conversation[1] }),
});
const deleted = vi.fn();
const inserted = vi.fn();
let duplicate = false;
let fail = false;
beforeEach(() => {
    vi.clearAllMocks();
    duplicate = false;
    fail = false;
    const encrypted = encryptString(keys.e164);
    const tables = new Map<unknown, Record<string, unknown>[]>([
        [customerContacts, [{ id: 'contact', phoneHash: keys.contact[2], phoneEncrypted: encrypted }]],
        [messages, [{ messageSid: 'old', phoneHash: keys.message[1], phoneEncrypted: encrypted },
            { messageSid: 'new', phoneHash: keys.hash, phoneEncrypted: encrypted }]],
        [freightFunnelEvents, [{ id: 'event', phoneHash: keys.hash, phoneEncrypted: encrypted }]],
        [endUserConsents, [{ phoneHash: keys.conversation[1], consentGiven: false }, { phoneHash: keys.hash, consentGiven: false }]],
    ]);
    function params(where: SQL) {
        const values = new MySqlDialect().sqlToQuery(where).params;
        expect(values[0]).toBe('a');
        return values.slice(1);
    }
    const db = {
        transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
        select: () => ({ from: (table: unknown) => ({ where: (condition: SQL) => {
            if (fail) throw new Error('simulated lookup failure');
            const hashes = params(condition);
            const rows = tables.get(table) ?? [];
            if (table === queueJobs) return rows;
            if (table === frankEvents) {
                expect(hashes).toEqual(expect.arrayContaining([keys.hash, keys.conversation[1]]));
                return [{ id: 'event' }];
            }
            if (duplicate && table === customerContacts) return [...rows, ...rows];
            return rows.filter(r => !hashes.length || hashes.includes(r.phoneHash));
        } }) }),
        insert: (table: unknown) => ({ values: (row: unknown) => {
            inserted(table, row);
            if (table === queueJobs) tables.set(table, [row as Record<string, unknown>]);
            return { onDuplicateKeyUpdate: vi.fn() };
        } }),
        update: () => ({ set: () => ({ where: vi.fn() }) }),
        delete: (table: unknown) => ({ where: (condition: SQL) => {
            const hashes = params(condition);
            deleted(table, hashes);
            return [{ affectedRows: 1 }];
        } }),
    };
    vi.mocked(getDb).mockResolvedValue(db as never);
});

it('exports only verified tenant aliases and revokes all versions before simulated erasure', async () => {
    const response = await POST(request(), ctx);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.messages.map((row: { id: string }) => row.id)).toEqual(['old', 'new']);
    expect(data.consent.consentGiven).toBe(false);
    expect((await DELETE(request(), ctx)).status).toBe(200);
    expect(deleted).toHaveBeenCalledWith(messages, expect.arrayContaining([keys.hash, keys.message[1]]));
    expect(deleted).toHaveBeenCalledWith(freightFunnelEvents, expect.arrayContaining([keys.hash]));
    for (const hash of [keys.hash, keys.conversation[1]]) {
        expect(inserted).toHaveBeenCalledWith(endUserConsents, expect.objectContaining({
            tenantId: 'a', phoneHash: hash, consentGiven: false,
        }));
    }
    expect(vectorPurgeService.deleteEvents).toHaveBeenCalledWith('a', ['event']);
});

it('blocks export and deletion for shared contacts and failed queries', async () => {
    duplicate = true;
    expect((await POST(request(), ctx)).status).toBe(409);
    expect((await DELETE(request(), ctx)).status).toBe(409);
    fail = true;
    expect((await DELETE(request(), ctx)).status).toBe(500);
    expect(deleted).not.toHaveBeenCalled();
    expect(vectorPurgeService.deleteEvents).not.toHaveBeenCalled();
});

it('reports pending vectors and permits a retry', async () => {
    vi.mocked(vectorPurgeService.deleteEvents).mockRejectedValueOnce(Error('fixture'));
    const response = await DELETE(request(), ctx);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ status: 'vector_cleanup_pending' });
    const calls = deleted.mock.calls.length;
    const retry = new NextRequest('http://localhost/', {
        method: 'DELETE', headers, body: JSON.stringify({ phoneHash: keys.conversation[1], retryVectors: true }),
    });
    expect((await DELETE(retry, ctx)).status).toBe(200);
    expect(deleted).toHaveBeenCalledTimes(calls);
});

it('rejects mixed organization and phone requests before changing either scope', async () => {
    const mixed = new NextRequest('http://localhost/', {
        method: 'DELETE', body: JSON.stringify({ phoneHash: keys.hash, organizationId: 'other' }),
    });
    expect((await DELETE(mixed, ctx)).status).toBe(400);
    expect(deleted).not.toHaveBeenCalled();
});

it('refuses unspecific full erasure before SQL or vector work', async () => {
    const full = new NextRequest('http://localhost/', {
        method: 'DELETE', headers, body: JSON.stringify({ phoneHash: keys.hash, scope: 'full' }),
    });
    expect((await DELETE(full, ctx)).status).toBe(400);
    expect(getDb).not.toHaveBeenCalled();
    expect(vectorPurgeService.deleteEvents).not.toHaveBeenCalled();
});
