import { describe, it, expect, vi, afterAll } from 'vitest';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { NextRequest } from 'next/server';
import { phoneKeys } from '@/infra/pii/phone';
import { encryptString } from '@/infra/pii/crypto';
import { POST } from '@/app/api/tenants/[tenantId]/privacy/export-user/route';
import { POST as admin } from '@/app/api/tenants/[tenantId]/privacy/[action]/route';
import { DELETE } from '@/app/api/tenants/[tenantId]/privacy/purge-user/route';
import { endUserConsentRepository as consent } from '@/infra/repositories/end-user-consent.repository';
import { sql } from 'drizzle-orm';
import { withRetentionSnapshot, retentionPredicate } from '@/modules/privacy/retention';
import { randomUUID } from 'node:crypto';

vi.mock('@/infra/db', () => ({ getDb: async () => db }));
vi.mock('@/infra/auth/tenant-route-guard', () => ({
    requireSessionTenantMatch: async () => ({ ok: true, sessionUser: {role:'admin'} }),
    requireAdminSession: async () => ({ ok: true, tenantId: sessionTenant }),
}));
const vector = vi.fn().mockResolvedValue(true);
vi.mock('@/infra/vector/qdrant.client', () => ({
    getQdrantCollectionName: () => 'fixture', deletePointsByFilter: (...args: unknown[]) => vector(...args),
}));
// Only the disposable loopback server provisioned alongside the CAS tests.
const target = process.env.TEST_DATABASE_URL ? new URL(process.env.TEST_DATABASE_URL) : null;
if (target && (target.protocol !== 'mysql:' || target.hostname !== '127.0.0.1' ||
    !target.port || target.pathname !== '/cas_test' || target.search)) throw Error('Disposable MySQL required');
const pool = mysql.createPool({ host: '127.0.0.1', port: Number(target?.port),
    user: target?.username, password: target?.password, database: 'privacy_test' });
const db = drizzle(pool);
const tenant = randomUUID();
let sessionTenant = tenant;
const keys = phoneKeys('1130000000',tenant);
const cipher = encryptString(keys.e164);
const ctx = { params: Promise.resolve({ tenantId: tenant }) };
const request = () => new NextRequest('http://localhost/', { method:'POST', headers: {'Idempotency-Key': randomUUID()}, body:JSON.stringify({phoneHash: keys.hash}) });
const query = async (sql:string, args: string[] = []) => (await pool.query<mysql.RowDataPacket[]>(sql,args))[0];
const add = () => query("insert into customer_contacts(id,tenant_id,customer_id,name,phone_hash,phone_encrypted) values(uuid(),?,?,'fixture',?,?)",[tenant,tenant,keys.hash,cipher]);
afterAll(()=>pool.end());
describe.runIf(!!target)('MySQL privacy lifecycle', () => {
    it('isolates transcript and consent history and rolls back SQL before vectors', async ()=>{
        await add();
        await query('insert into conversations(id,tenant_id,phone_hash,phone_encrypted) values(?,?,?,?)',[tenant,tenant,keys.hash,cipher]);
        for(const t of [tenant,randomUUID()]){
            await query("insert into conversation_messages(id,tenant_id,conversation_id,direction,source,message) values(uuid(),?,?,'inbound','fixture',?)",[t,tenant,t]);
            await query("insert into messages(message_sid,tenant_id,phone_hash,from_phone_hash,phone_encrypted,body,raw_payload,created_at) values(uuid(),?,?,?,?,'fixture','{}','2020-01-01')",[t,keys.hash,keys.hash,cipher]);
            await consent.revokeConsent(t,keys.hash,'fixture');
        }
        await query("update conversations set organization_id='other' where tenant_id=?",[tenant]);
        expect.soft((await POST(request(),ctx)).status).toBe(409);
        await query('update conversations set organization_id=null where tenant_id=?',[tenant]);
        const {data} = await (await POST(request(),ctx)).json();
        expect.soft(data?.conversationMessages?.map((m:{body:string})=>m.body)).toEqual([tenant]);
        expect.soft(data?.consentHistory).toHaveLength(1);
        const original = db.transaction.bind(db);
        const rollback = vi.spyOn(db,'transaction').mockImplementation(async (work,config)=> original(async tx=>{
            const result = await work(tx);
            if(config?.accessMode !== 'read only') throw Error('rollback fixture');
            return result;
        },config));
        expect((await DELETE(request(),ctx)).status).toBe(500);
        rollback.mockRestore();
        expect.soft(vector).not.toHaveBeenCalled();
        expect(await query('select 1 from messages where phone_hash=?',[keys.hash])).toHaveLength(2);
    });
    it('protects retention against a change of encrypted source',async ()=>{
        let update: ReturnType<typeof query> | undefined;
        await withRetentionSnapshot(tenant, async tx => {
            update = query("update customer_contacts set phone_encrypted='invalid' where tenant_id=?",[tenant]);
            const state = await Promise.race([update.then(()=> 'updated'),new Promise(resolve=>setTimeout(()=>resolve('waiting'),150))]);
            expect.soft(state).toBe('waiting');
            const [rows] = await tx.execute(sql`select count(*) as eligible from messages m where ${retentionPredicate(tenant,new Date())}`);
            expect(rows).toMatchObject([{eligible:1}]);
        });
        await update;
        await expect(withRetentionSnapshot(tenant, async () => true)).rejects.toThrow('UNRESOLVED_TRANSITION');
        await query('update customer_contacts set phone_encrypted=? where tenant_id=?',[cipher,tenant]);
    });
    it('includes verified consent logs whose state row is missing', async () => {
        await query("insert into user_consents_log(id,tenant_id,phone_hash,consent_given) values(uuid(),?,?,0)",[tenant,keys.contact[2]]);
        const response = await POST(request(),ctx);
        expect((await response.json()).data.consentHistory).toHaveLength(2);
    });
    it('serializes administrative revocation and rejects an older opt-in', async () => {
        await query("insert into tenants(id,name,twilio_number) values(?,'fixture',?)",[tenant,tenant.slice(0,20)]);
        const [contact] = await query("select id from customer_contacts where tenant_id=?",[tenant]);
        const inbound = { phone: keys.e164, contactId:contact.id, receivedAt:Date.now()-5000, isNew:false };
        const action = (action:string) => admin(request(),{params:Promise.resolve({tenantId:tenant,action})});
        expect((await action('revoke')).status).toBe(200);
        expect((await action('revoke')).status).toBe(200);
        expect(await consent.recordOptIn(tenant,keys.hash,'fixture',inbound)).toBe(false);
        expect((await (await action('export')).json()).consentStatus).toBe('Revoked/Denied');
    });
    it('prevents concurrent associations during erasure',async ()=>{
        const revoke = consent.revokeIdentities.bind(consent);
        let pending: ReturnType<typeof add> | undefined;
        const spy = vi.spyOn(consent,'revokeIdentities').mockImplementationOnce(async (...args)=>{
            const result = await revoke(...args);
            pending = add();
            const state = await Promise.race([pending.then(()=> 'inserted'),new Promise(resolve=>setTimeout(()=>resolve('waiting'),150))]);
            expect.soft(state).toBe('waiting');
            return result;
        });
        expect((await DELETE(request(),ctx)).status).toBe(200);
        spy.mockRestore();
        await pending;
        expect((await DELETE(request(),ctx)).status).toBe(409);
        expect(await query('select 1 from messages where phone_hash=?',[keys.hash])).toHaveLength(1);
    });
});

vi.mock('@/modules/crm/server', () => ({ crmService: { projectMessageActivity: vi.fn() } }));
vi.mock('@/services/ecosystem-events.service', () => ({ ecosystemEventsService: { emitEvent: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('@/infra/redis.client', () => ({ redisClient: { isAvailable: () => false } }));
vi.mock('@/modules/finops', () => ({ planEnforcementService: { invalidateCache: vi.fn() } }));

it.runIf(!!target)('rechecks a revocation committed while inbound is in flight before either write', async () => {
    const { messageService } = await import('@/modules/conversations/application/orchestration/message.service');
    const { customerResolutionService } = await import('@/modules/customers/customer-resolution.service');
    const { conversationRepository } = await import('@/modules/conversations/infrastructure/conversation.repository');
    const t = randomUUID();
    const phone = phoneKeys('1130000000', t);
    await query("insert into tenants(id,name,twilio_number) values(?,'fixture',?)",[t,t.slice(0,20)]);
    const identity = await customerResolutionService.resolveOrCreateCustomer(t,phone.e164);
    const thread = await conversationRepository.findOrCreateConversationByPhone(t,phone.hash,cipher,identity);
    expect(await consent.recordOptIn(t,phone.hash,'fixture',{
        ...identity,phone:phone.e164,receivedAt:Date.now(),
    })).toBe(true);
    const receive = () => messageService.processInbound({
        ...identity,contactId:identity.contactId!,tenantId:t,conversationId:thread.id,messageSid:randomUUID(),
        fromPhone:phone.e164,toPhone:'fixture',message:'fixture',intent:'UNKNOWN',intentConfidence:null,rawPayload:'{}',
    });
    await receive();
    expect((await consent.getConsent(t,phone.hash))?.consentGiven).toBe(true);
    let inbound: Promise<string> | undefined;
    await db.transaction(async tx => {
        await consent.revokeIdentities(t, [phone.hash], 'fixture', tx);
        inbound = receive().then(() => 'stored', (err: Error) => err.message);
        await new Promise(resolve=>setTimeout(resolve,100));
    });
    expect.soft(await inbound).toBe('INBOUND_CONSENT_CHANGED');
    // Simulate the analytics mirror resuming after a committed revocation.
    const { messageRepository } = await import('@/infra/repositories/message.repository');
    await messageRepository.saveInboundMessage({
        tenantId: t, messageSid: randomUUID(), fromPhone: phone.e164, body: 'fixture', rawPayload: '{}',
    }, true);
    expect.soft(await query('select 1 from messages where tenant_id=?',[t])).toHaveLength(1);
    expect(await query('select 1 from conversation_messages where tenant_id=?',[t])).toHaveLength(1);
});

it.runIf(!!target)('freezes the vector set at SQL commit and resumes after failure without repeating erasure', async () => {
    const t = randomUUID();
    const key = phoneKeys('1130000000', t).hash;
    const operation = randomUUID();
    sessionTenant = t;
    const local = { params: Promise.resolve({ tenantId: t }) };
    const call = (retryVectors = false, id = operation) => DELETE(new NextRequest('http://localhost/', {
        method: 'DELETE', headers: { 'Idempotency-Key': id }, body: JSON.stringify({ phoneHash:key, retryVectors }),
    }), local);
    await query("insert into customer_contacts(id,tenant_id,customer_id,name,phone_hash,phone_encrypted) values(uuid(),?,?,'fixture',?,?)",[t,t,key,cipher]);
    const event = (id: string) => query("insert into frank_events(id,tenant_id,session_id,kind,payload_json,provider,model,latency_ms) values(?,?,?,'fixture','{}','fixture','fixture',1)",[id,t,key]);
    const before = randomUUID();
    await event(before);
    vector.mockClear();
    vector.mockRejectedValueOnce(Error('interrupted')).mockResolvedValue({body:{result:{status:'completed'}}});
    const run = db.transaction.bind(db);
    const barrier = vi.spyOn(db,'transaction').mockImplementationOnce(async (work, config) => {
        const result = await run(work,config);
        // Separate connection after commit, before the first request to the vector store.
        await query("update end_user_consents set consent_given=1,consent_timestamp=now() where tenant_id=?",[t]);
        await query("insert into user_consents_log(id,tenant_id,phone_hash,consent_given) values(uuid(),?,?,1)",[t,key]);
        await event(randomUUID());
        return result;
    });
    expect((await call()).status).toBe(503);
    barrier.mockRestore();
    expect.soft((await call(true, randomUUID())).status).toBe(409);
    expect.soft((await call(true)).status).toBe(200);
    expect.soft((await call()).status).toBe(200);
    expect.soft(vector).toHaveBeenCalledTimes(2);
    for (const [,filter] of vector.mock.calls) {
        expect.soft(filter.must).toEqual([{key:'tenant_id',match:{value:t}}, {key:'event_id',match:{any:[before]}}]);
    }
    expect(await query('select 1 from end_user_consents where tenant_id=? and consent_given=1',[t])).toHaveLength(1);
});

it.runIf(!!target)('refuses full erasure on the legacy route', async () => {
    const req = new NextRequest('http://localhost/', {
        method: 'POST', body: JSON.stringify({ phoneHash: keys.hash, scope: 'full' }),
    });
    const response = await admin(req, {params:Promise.resolve({tenantId:tenant,action:'purge'})});
    expect(response.status).toBe(400);
});

it.runIf(!!target)('recovers the committed operation after process loss and a partially completed vector batch', async () => {
    const t = randomUUID();
    sessionTenant = t;
    const key = phoneKeys('1130000000', t).hash;
    const id = randomUUID();
    const call = (retryVectors: boolean) => DELETE(new NextRequest('http://localhost/', {
        method: 'DELETE', headers: { 'Idempotency-Key': id }, body: JSON.stringify({ phoneHash:key, retryVectors }),
    }), {params:Promise.resolve({tenantId:t})});
    await query("insert into customer_contacts(id,tenant_id,customer_id,name,phone_hash,phone_encrypted) values(uuid(),?,?,'fixture',?,?)",[t,t,key,cipher]);
    const ids = Array.from({length:257}, () => randomUUID());
    await pool.query('insert into frank_events(id,tenant_id,session_id,kind,payload_json,provider,model,latency_ms) values ?',
        [ids.map(event => [event,t,key,'fixture','{}','fixture','fixture',1])]);
    vector.mockClear();
    const run = db.transaction.bind(db);
    const crash = vi.spyOn(db,'transaction').mockImplementationOnce(async (work, config) => {
        await run(work,config);
        throw Error('lost response after commit');
    });
    expect((await call(false)).status).toBe(500);
    crash.mockRestore();
    expect(vector).not.toHaveBeenCalled();
    const jobs = () => query("select status,json_length(payload,'$.ids') as size from queue_jobs where tenant_id=?",[t]);
    expect(await jobs()).toMatchObject([{status:'awaiting_vectors',size:257}]);
    const completed = {body:{result:{status:'completed'}}};
    vector.mockResolvedValue(completed).mockResolvedValueOnce(completed).mockRejectedValueOnce(Error('partial'));
    expect((await call(true)).status).toBe(503);
    expect((await call(true)).status).toBe(200);
    expect(await jobs()).toMatchObject([{status:'completed',size:0}]);
    expect(vector).toHaveBeenCalledTimes(4);
    const targets = vector.mock.calls.flatMap(([,filter]) => filter.must[1].match.any);
    expect(new Set(targets)).toEqual(new Set(ids));
    expect(await query('select 1 from user_consents_log where tenant_id=?',[t])).toHaveLength(1);
});

it.runIf(!!target)('holds session, suggestion and operational writes behind an in-flight revocation', async () => {
    const { createSessionState, updateSessionState } = await import('@/modules/frank/session.repository');
    const { suggestionRepository } = await import('@/modules/frank/suggestions/suggestion.repository');
    const { publishOperationalEvent } = await import('@/lib/events/operational-event-bus');
    const { customerResolutionService } = await import('@/modules/customers/customer-resolution.service');
    const t = randomUUID();
    const phone = phoneKeys('1130000000', t);
    await query("insert into tenants(id,name,twilio_number) values(?,'fixture',?)",[t,t.slice(0,20)]);
    const identity = await customerResolutionService.resolveOrCreateCustomer(t,phone.e164);
    expect(await consent.recordOptIn(t,phone.hash,'fixture',{
        ...identity,phone:phone.e164,receivedAt:Date.now(),
    })).toBe(true);
    const write = (label: string) => Promise.allSettled([
        updateSessionState(t,phone.hash,{currentIntent:label}),
        suggestionRepository.create({tenantId:t,sessionId:phone.hash,conversationId:randomUUID(),suggestedResponse:label}),
        publishOperationalEvent({tenantId:t,sessionId:phone.hash,eventType:'customer_matched_to_conversation',eventDomain:'OPERATIONS'}),
    ]);
    await createSessionState(t, phone.hash);
    expect((await write('initial')).every(r => r.status === 'fulfilled')).toBe(true);
    let late: ReturnType<typeof write> | undefined;
    await db.transaction(async tx => {
        await consent.revokeIdentities(t,[phone.hash],'fixture',tx);
        late = write('late');
        await new Promise(resolve => setTimeout(resolve,100));
    });
    await late;
    expect.soft(await query('select current_intent from frank_session_state where tenant_id=?',[t])).toMatchObject([{current_intent:'initial'}]);
    expect.soft(await query('select 1 from frank_suggestions where tenant_id=?',[t])).toHaveLength(1);
    expect(await query('select 1 from operational_events where tenant_id=?',[t])).toHaveLength(1);
});
