import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import { phoneKeys } from '@/infra/pii/phone';
import { endUserConsentRepository as consent } from '@/infra/repositories/end-user-consent.repository';
import { customerResolutionService } from '@/modules/customers/customer-resolution.service';
import { whatsappInboundOrchestrator } from '@/modules/conversations/application/inbound/whatsapp-inbound-orchestrator.service';

vi.mock('@/infra/db', () => ({ getDb: async () => db }));
vi.mock('@/infra/redis.client', () => ({ redisClient: { isAvailable: () => false } }));
vi.mock('@/infra/repositories/inbound-message-dedup.repository', () => ({
    inboundMessageDedupRepository: { tryAcquire: async () => true },
}));
vi.mock('@/lib/events/operational-event-bus', () => ({ publishOperationalEvent: vi.fn() }));
vi.mock('@/modules/conversations/application/orchestration/conversation.service', () => ({
    conversationService: { findOrCreateConversationByPhone: () => { throw Error('unexpected conversation'); } },
}));

const target = process.env.TEST_DATABASE_URL ? new URL(process.env.TEST_DATABASE_URL) : null;
if (target && (target.protocol !== 'mysql:' || target.hostname !== '127.0.0.1' ||
    !target.port || target.pathname !== '/cas_test' || target.search)) throw Error('Disposable MySQL required');
const pool = mysql.createPool({ host: '127.0.0.1', port: Number(target?.port),
    user: target?.username, password: target?.password, database: 'privacy_test' });
const db = drizzle(pool);
afterAll(() => pool.end());

async function fixture() {
    const tenant = randomUUID();
    const keys = phoneKeys('1130000000', tenant);
    const query = async (sql: string) => (await pool.query<mysql.RowDataPacket[]>(sql, [tenant]))[0];
    await pool.query("insert into tenants(id,name,twilio_number) values(?,'fixture',?)", [tenant, tenant.slice(0, 20)]);
    await consent.revokeConsent(tenant, keys.conversation[1], 'fixture');
    await query("update user_consents_log set timestamp='2020-01-01' where tenant_id=?");
    const receive = (text = 'aceito') => whatsappInboundOrchestrator.process({
        tenantId: tenant, messageSid: randomUUID(), accountSid: 'fixture', fromE164: keys.e164,
        fromHash: keys.hash, toPhone: 'fixture', rawBodyText: text, requestId: randomUUID(),
    });
    return { tenant, keys, query, receive };
}

describe.runIf(!!target)('MySQL consent renewal', () => {
    it('leaves no customer, organization or contact after rejected deliveries', async () => {
        const { receive, query } = await fixture();
        await expect(receive()).resolves.toEqual({ type: 'ACK_ONLY' });
        expect.soft(await query('select id from organizations where tenant_id=?')).toHaveLength(0);
        expect.soft(await query('select id from customers where tenant_id=?')).toHaveLength(0);
        expect.soft(await query('select id from customer_contacts where tenant_id=?')).toHaveLength(0);
        await expect(receive()).resolves.toEqual({ type: 'ACK_ONLY' });
        expect(await query('select id from user_consents_log where tenant_id=?')).toHaveLength(1);
    });

    it('does not infer a new decision from delayed processing', async () => {
        const { receive, tenant, keys, query } = await fixture();
        await customerResolutionService.resolveOrCreateCustomer(tenant, keys.e164);
        await expect(receive('sim')).resolves.toEqual({ type: 'ACK_ONLY' });
        expect(await query('select id from user_consents_log where tenant_id=?')).toHaveLength(1);
    });

    it('accepts only a verified decision strictly after the denial on a known contact', async () => {
        const { tenant, keys, query } = await fixture();
        const identity = await customerResolutionService.resolveOrCreateCustomer(tenant, keys.e164);
        const accept = (verifiedDecisionAt: number) => consent.recordOptIn(tenant, keys.hash, 'fixture', {
            phone: keys.e164, contactId: identity.contactId, isNew: false, receivedAt: Date.now(), verifiedDecisionAt,
        });
        expect(await accept(Date.UTC(2019, 0, 1))).toBe(false);
        expect(await accept(Date.UTC(2021, 0, 1))).toBe(true);
        expect((await consent.getConsent(tenant, keys.hash))?.consentGiven).toBe(true);
        await consent.revokeConsent(tenant, keys.hash, 'fixture');
        expect(await accept(Date.UTC(2021, 0, 1))).toBe(false);
        expect(await query('select id from user_consents_log where tenant_id=?')).toHaveLength(3);
    });
});

vi.mock('@/lib/security/webhook-verifier', () => ({ verifyTwilioSignature: () => true }));
vi.mock('@/infra/repositories/tenant.repository', () => ({
    tenantRepository: { resolveTenantByTwilioNumber: async (id: string) => ({ id }) },
}));
vi.mock('@/infra/security/rate-limiter', () => ({ rateLimiter: { limit: async () => ({ allowed: true }) } }));
vi.mock('@/modules/conversations/server', () => ({ whatsappInboundOrchestrator }));

async function webhookFixture() {
    const { tenant, keys, query } = await fixture();
    await customerResolutionService.resolveOrCreateCustomer(tenant, keys.e164);
    const { POST } = await import('@/app/api/webhooks/whatsapp/incoming/route');
    const send = async (Body: string) => (await POST(new Request('https://fixture.invalid/api/webhooks/whatsapp/incoming', {
        method: 'POST', body: new URLSearchParams({ Body, To: tenant, From: 'whatsapp:' + keys.e164, MessageSid: randomUUID() }),
    }))).text();
    const granted = async () => (await consent.getConsent(tenant, keys.hash))?.consentGiven === true;
    const challenge = async () => {
        const command = (await send('aceito')).match(/ACEITO [0-9a-f]{24}/)?.[0];
        expect(command).toBeDefined();
        expect(await granted()).toBe(false);
        return command!;
    };
    return { tenant, keys, query, send, granted, challenge };
}

describe.runIf(!!target)('WhatsApp renewal via POST', () => {
    it('requires a fresh response from the same tenant and consumes it once under contention', async () => {
        const a = await webhookFixture();
        const b = await webhookFixture();
        const command = await a.challenge();
        await b.challenge();
        await b.send(command);
        expect(await b.granted()).toBe(false);
        await Promise.all([a.send(command), a.send(command)]);
        expect(await a.granted()).toBe(true);
        await a.send(command);
        expect(await a.query('select id from user_consents_log where tenant_id=? and consent_given=1')).toHaveLength(1);
        await consent.revokeConsent(a.tenant, a.keys.hash, 'fixture');
        await a.send(command);
        expect(await a.granted()).toBe(false);
    });

    it('bounds guesses and does not replace a live challenge', async () => {
        const a = await webhookFixture();
        const command = await a.challenge();
        expect(await a.send('aceito')).not.toContain('ACEITO ');
        for (let i = 0; i < 3; i++) await a.send('ACEITO ' + '0'.repeat(24));
        await a.send(command);
        expect(await a.granted()).toBe(false);
    });

    it('rejects expired challenges and changes to the denial epoch', async () => {
        const a = await webhookFixture();
        const command = await a.challenge();
        await a.query("update queue_jobs set scheduled_at='2020-01-01' where tenant_id=?");
        await a.send(command);
        expect(await a.granted()).toBe(false);
        const next = await a.challenge();
        await consent.revokeConsent(a.tenant, a.keys.hash, 'fixture');
        await a.query("update user_consents_log set timestamp='2020-01-01' where tenant_id=?");
        await a.send(next);
        expect(await a.granted()).toBe(false);
    });
});
