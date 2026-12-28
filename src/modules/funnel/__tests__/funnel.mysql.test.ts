import { it, vi, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import { customerResolutionService } from '@/modules/customers/customer-resolution.service';
import { endUserConsentRepository as consent } from '@/infra/repositories/end-user-consent.repository';
import { phoneKeys } from '@/infra/pii/phone';
import { FunnelStage, funnelRepository } from '@/modules/funnel/funnel.repository';
import { freightFunnelEvents } from '@/drizzle/schema';
import { eq } from 'drizzle-orm';
vi.mock('@/infra/db', () => ({ getDb: async () => db }));
vi.mock('@/infra/redis.client', () => ({redisClient:{ isAvailable: () => false }}));
const target = process.env.TEST_DATABASE_URL ? new URL(process.env.TEST_DATABASE_URL) : null;
if (target && (target.protocol !== 'mysql:' || target.hostname !== '127.0.0.1' ||
    !target.port || target.pathname !== '/cas_test' || target.search)) throw Error('Disposable MySQL required');
const pool = mysql.createPool({ host: '127.0.0.1', port: Number(target?.port),
    user: target?.username, password: target?.password, database: 'privacy_test' });
const db = drizzle(pool);
it.runIf(!!target)('rejects late funnel analytics after a concurrent purge or revocation', async () => {
    const tenantId = randomUUID();
    const phone = phoneKeys('1130000000', tenantId);
    try {
        await pool.query("insert into tenants(id,name,twilio_number) values(?,'fixture',?)", [tenantId,tenantId.slice(0,20)]);
        const identity = await customerResolutionService.resolveOrCreateCustomer(tenantId, phone.e164);
        expect(await consent.recordOptIn(tenantId,phone.hash,'fixture',{
            ...identity,phone:phone.e164,receivedAt:Date.now(),
        })).toBe(true);
        const save = () => funnelRepository.saveEvent({
            tenantId, phoneNumber: phone.e164, sessionId:randomUUID(), stage:FunnelStage.FLOW_STARTED, identity,
        });
        const rows = () => db.select().from(freightFunnelEvents).where(eq(freightFunnelEvents.tenantId,tenantId));
        await save();
        expect(await rows()).toHaveLength(1);
        expect((await consent.getConsent(tenantId,phone.hash))?.consentGiven).toBe(true);
        let pending: Promise<void> | undefined;
        await db.transaction(async tx => {
            await consent.revokeIdentities(tenantId,[phone.hash],'fixture',tx);
            await tx.delete(freightFunnelEvents).where(eq(freightFunnelEvents.tenantId,tenantId));
            pending = save();
            await new Promise(r=>setTimeout(r,100));
        });
        await pending;
        await save();
        expect((await rows()).length).toBe(0);
    } finally {
        await pool.end();
    }
});
