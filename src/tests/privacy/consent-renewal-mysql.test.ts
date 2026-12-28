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

let adminTenant = '';
vi.mock('@/infra/auth/tenant-route-guard', () => ({
    requireAdminSession: async () => ({ ok: true, tenantId: adminTenant }),
    requireSessionTenantMatch: async () => ({ ok: true, sessionUser: { role: 'admin' } }),
}));
const removePoints = vi.fn();
vi.mock('@/infra/vector/qdrant.client', () => ({
    getQdrantCollectionName: () => 'fixture', deletePointsByFilter: (...args: unknown[]) => removePoints(...args),
}));

async function subject() {
    const { DELETE } = await import('@/app/api/tenants/[tenantId]/privacy/purge-user/route');
    const { POST } = await import('@/app/api/tenants/[tenantId]/privacy/export-user/route');
    const { NextRequest } = await import('next/server');
    const a = await webhookFixture();
    adminTenant = a.tenant;
    const [c] = await a.query('select * from customer_contacts where tenant_id=?');
    const params = Promise.resolve({ tenantId: a.tenant });
    const operation = randomUUID();
    const request = (extra = {}) => new NextRequest('https://fixture.invalid', {
        method: 'DELETE', headers: { 'Idempotency-Key': operation }, body: JSON.stringify({
            phoneHash: a.keys.hash, scope: 'minimize', subjectVerified: true, contactId: c.id, ...extra,
        }),
    });
    const purge = (extra = {}) => DELETE(request(extra), { params });
    const report = () => POST(new NextRequest('https://fixture.invalid', {
        method: 'POST', body: JSON.stringify({ phoneHash: a.keys.hash }),
    }), { params });
    const tid = randomUUID();
    await pool.query('insert into conversations(id,tenant_id,phone_hash,phone_encrypted,customer_id,organization_id) values(?,?,?,?,?,?)',
        [tid,a.tenant,a.keys.hash,c.phone_encrypted,c.customer_id,c.organization_id]);
    await pool.query("insert into conversation_messages(id,tenant_id,conversation_id,direction,source,message) values(uuid(),?,?,'inbound','fixture','synthetic')",[a.tenant,tid]);
    await pool.query("insert into crm_notes(id,tenant_id,customer_id,conversation_id,author_operator_id,content) values(uuid(),?,?,?,uuid(),'synthetic')",[a.tenant,c.customer_id,tid]);
    await pool.query("insert into frank_session_state(id,tenant_id,session_id,customer_id) values(?,?,?,?)",[randomUUID(),a.tenant,a.keys.hash,c.customer_id]);
    await pool.query("insert into frank_events(id,tenant_id,session_id,kind,payload_json,provider,model,latency_ms) values(uuid(),?,?,'fixture','{}','fixture','fixture',1)",[a.tenant,tid]);
    await pool.query("insert into orders(id,tenant_id,conversation_id,customer_id,total_amount) values(uuid(),?,?,?,12)",[a.tenant,tid,c.customer_id]);
    await pool.query("insert into operational_events(id,tenant_id,event_type,event_domain,payload) values(uuid(),?,'message_received','OPERATIONS',json_object('conversationId',?,'text','synthetic'))",[a.tenant,tid]);
    await pool.query("insert into conversation_assignments(id,tenant_id,conversation_id,assigned_to) values(uuid(),?,?,uuid())",[a.tenant,tid]);
    return { ...a, c, purge, report };
}

describe.runIf(!!target)('admin subject minimization', () => {
    it('minimizes only verified personal rows, resumes vectors and requires fresh linkage before renewal', async () => {
        const other = await subject();
        const a = await subject();
        const old = await a.challenge();
        expect((await a.purge({ subjectVerified: false })).status).toBe(400);
        expect((await a.purge({ contactId: other.c.id })).status).toBe(409);
        expect((await a.report()).status).toBe(200);
        removePoints.mockRejectedValueOnce(Error('offline')).mockResolvedValue({ body: { result: { status: 'completed' } } });
        expect((await a.purge()).status).toBe(503);
        expect((await a.report()).status).toBe(409);
        for (const table of ['customer_contacts','conversation_assignments','conversation_messages','conversations','crm_notes','frank_session_state','frank_events']) {
            expect(await a.query('select 1 from '+table+' where tenant_id=?')).toHaveLength(0);
            expect(await other.query('select 1 from '+table+' where tenant_id=?')).toHaveLength(1);
        }
        expect(await a.query('select conversation_id,total_amount from orders where tenant_id=?')).toEqual([{conversation_id:null,total_amount:'12.00'}]);
        expect(await a.query('select payload from operational_events where tenant_id=?')).toEqual([{payload:{}}]);
        expect(await a.query('select legal_name from organizations where tenant_id=?')).toEqual([{legal_name:'[removido]'}]);
        expect(await a.query("select 1 from queue_jobs where tenant_id=? and status='awaiting_consent'")).toHaveLength(0);
        expect(await a.query('select distinct phone_hash,ip_hash from user_consents_log where tenant_id=?')).toEqual([{ phone_hash: a.keys.hash, ip_hash: null }]);
        await a.send(old);
        await a.send('aceito');
        expect(await a.query('select 1 from customer_contacts where tenant_id=?')).toHaveLength(0);
        await customerResolutionService.resolveOrCreateCustomer(a.tenant,a.keys.e164);
        await a.query("update user_consents_log set timestamp='2020-01-01' where tenant_id=?");
        await a.send(old);
        expect(await a.granted()).toBe(false);
        await a.send(await a.challenge());
        expect(await a.granted()).toBe(true);
        expect((await a.purge({ retryVectors: true })).status).toBe(200);
        expect((await a.purge()).status).toBe(200);
        expect(await a.granted()).toBe(true);
        expect((await (await a.report()).json()).data.conversationMessages).toEqual([]);
    });

    it('rolls back before external calls and refuses shared identity', async () => {
        const a = await subject();
        removePoints.mockClear();
        const run = db.transaction.bind(db);
        const spy = vi.spyOn(db,'transaction').mockImplementationOnce((work, config) => run(async tx => {
            await work(tx);
            throw Error('rollback fixture');
        },config));
        expect((await a.purge()).status).toBe(500);
        spy.mockRestore();
        expect(await a.query('select 1 from conversation_messages where tenant_id=?')).toHaveLength(1);
        await a.query("insert into customer_contacts(id,tenant_id,customer_id,name,phone_hash,phone_encrypted) select uuid(),tenant_id,uuid(),'fixture',phone_hash,phone_encrypted from customer_contacts where tenant_id=?");
        expect((await a.purge()).status).toBe(409);
        expect(removePoints).not.toHaveBeenCalled();
    });
});

it.runIf(!!target)('serializes a late Frank writer and challenge reply behind minimization', async () => {
    const a = await subject();
    const command = await a.challenge();
    const [{ id }] = await a.query('select id from conversations where tenant_id=?');
    const { frankEventsRepository } = await import('@/infra/repositories/frank-events.repository');
    const write = (sessionId: string) => frankEventsRepository.insertEvent({
        sessionId, tenantId: a.tenant, kind:'ai.chat', payloadJson:{ text:'synthetic' }, model:'fixture',
        provider:'fixture', latencyMs:1, tokensPrompt:0, tokensCompletion:0, ragUsed:false, ragChunks:0, ragLatencyMs:0,
    });
    await write(id);
    removePoints.mockResolvedValue({ body: { result: { status: 'completed' } } });
    let late: Promise<unknown> | undefined;
    const revoke = consent.revokeIdentities.bind(consent);
    const spy = vi.spyOn(consent,'revokeIdentities').mockImplementationOnce(async (...args) => {
        await revoke(...args);
        late = Promise.all([a.send(command), write(id), write(a.keys.hash)]);
        await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect((await a.purge()).status).toBe(200);
    spy.mockRestore();
    expect(late).toBeDefined();
    await late;
    await write(id);
    await write(a.keys.hash);
    expect(await a.granted()).toBe(false);
    expect(await a.query('select 1 from frank_events where tenant_id=?')).toHaveLength(0);
});

it.runIf(!!target)('aborts inconsistent commercial scope and retires expired challenges without affecting orders', async () => {
    const a = await subject();
    await a.challenge();
    await a.query("update queue_jobs set scheduled_at='2020-01-01' where tenant_id=?");
    await a.query("update orders set organization_id=uuid() where tenant_id=?");
    expect((await a.purge()).status).toBe(409);
    expect(await a.query('select 1 from customer_contacts where tenant_id=?')).toHaveLength(1);
    await a.query('update orders set organization_id=null where tenant_id=?');
    removePoints.mockResolvedValue({ body: { result: { status: 'completed' } } });
    const results = await Promise.all([a.purge(), a.purge()]);
    expect(results.map(r => r.status)).toEqual([200,200]);
    expect(await a.query("select 1 from queue_jobs where tenant_id=? and status='awaiting_consent'")).toHaveLength(0);
    expect(await a.query('select 1 from user_consents_log where tenant_id=?')).toHaveLength(2);
    expect(await a.query('select 1 from orders where tenant_id=?')).toHaveLength(1);
});
