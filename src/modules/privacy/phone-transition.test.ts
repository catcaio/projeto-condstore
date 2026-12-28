import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { encryptString } from '@/infra/pii/crypto';
import { hashPhoneForTenant, phoneKeys } from '@/infra/pii/phone';
import { planTransition, selectPrivacyRows, type IdentityRow } from './phone-transition';
import { retentionCutoff, retentionPredicate } from './retention';

const phone = '+551130000000';
const cutoff = retentionCutoff('30', Date.UTC(2026, 3, 1));
const keys = phoneKeys(phone, 'a');

function snapshot(tenantId: string): IdentityRow[] {
    const k = phoneKeys(phone, tenantId);
    const source = { tenantId, phoneEncrypted: encryptString(phone) };
    return [
        { ...source, scope: 'contact', id: 'c', phoneHash: k.contact[2] },
        { ...source, scope: 'conversation', id: 'chat', phoneHash: k.conversation[1] },
        { ...source, scope: 'message', id: 'old', phoneHash: k.message[1], createdAt: new Date(+cutoff - 1) },
        { ...source, scope: 'message', id: 'recent', phoneHash: k.hash, createdAt: cutoff },
        { ...source, scope: 'funnel', id: 'event', phoneHash: k.hash },
        { tenantId, scope: 'consent', id: 'decision', phoneHash: k.conversation[1], consentGiven: false },
    ];
}

describe('phone transition', () => {
    it('separates channel, contact and message legacy keys and converges on one tenant key', () => {
        expect(new Set([keys.contact[2], keys.message[1], keys.conversation[1]]).size).toBe(3);
        for (const format of ['whatsapp:+55 (11) 3000-0000', '1130000000', '00551130000000', '551130000000']) {
            expect(hashPhoneForTenant(format, 'a').hash).toBe(keys.hash);
        }
        expect(phoneKeys(phone, 'b').hash).not.toBe(keys.hash);
        expect(phoneKeys('11980000000', 'a').hash).not.toBe(phoneKeys('1180000000', 'a').hash);
        expect(() => phoneKeys('abc1130000000', 'a')).toThrow();
        vi.stubEnv('PHONE_IDENTITY_SECRET_V1', '');
        try { expect(() => phoneKeys(phone, 'a')).toThrow('PHONE_IDENTITY_SECRET_REQUIRED'); }
        finally { vi.unstubAllEnvs(); }
    });

    it('simulates export, erase and re-execution without crossing tenant or losing revocation', () => {
        const rows = [...snapshot('a'), ...snapshot('b').map(r => ({ ...r, id: 'foreign' }))];
        const first = planTransition('a', rows).report;
        expect(first).toEqual({ current: 2, pending: 4, revoked: 1, conflicts: 0, unrecoverable: 0 });
        expect(planTransition('a', rows).report).toEqual(first);
        const ids = (action: 'export' | 'erase' | 'retention') =>
            selectPrivacyRows('a', rows, phone, action, cutoff).map(r => r.id);
        expect(ids('export')).toEqual(['c', 'chat', 'old', 'recent', 'event', 'decision']);
        expect(ids('erase')).toEqual(['old', 'recent', 'event']);
        expect(ids('retention')).toEqual(['old']);
        const after = rows.filter(r => r.id !== 'old');
        expect(selectPrivacyRows('a', after, phone, 'retention', cutoff)).toEqual([]);
        const migrated = snapshot('a').map(row => ({ ...row, phoneHash: keys.hash }));
        expect(planTransition('a', migrated).report).toMatchObject({ pending: 0, revoked: 1 });
    });

    it('holds conflicting decisions, missing sources, shared phones and absent consent', () => {
        const rows = snapshot('a');
        const shared = [...rows, { ...rows[0], id: 'second' }];
        const conflict = [...rows, { ...rows[5], phoneHash: keys.hash, consentGiven: true }];
        for (const group of [shared, conflict]) {
            expect(planTransition('a', group).report.conflicts).toBe(1);
            expect(selectPrivacyRows('a', group, phone, 'export')).toEqual([]);
            expect(selectPrivacyRows('a', group, phone, 'erase')).toEqual([]);
        }
        expect(planTransition('a', [rows[5]]).report.unrecoverable).toBe(1);
        expect(selectPrivacyRows('a', rows.slice(0, 5), phone, 'erase')).toEqual([]);
        rows[5].consentGiven = true;
        expect(selectPrivacyRows('a', rows, phone, 'retention', cutoff)).toEqual([]);
    });

    it('executes the production predicate against synthetic SQLite rows', () => {
        expect(() => retentionCutoff('0')).toThrow();
        expect(() => retentionPredicate('', cutoff)).toThrow();
        const { sql, params } = new MySqlDialect().sqlToQuery(retentionPredicate('a', cutoff));
        const result = execFileSync('python3', ['-c', `
import json, sqlite3, sys
predicate, params, key = json.load(sys.stdin)
db = sqlite3.connect(':memory:')
db.executescript("""
create table messages (id, tenant_id, phone_hash, from_phone_hash, created_at);
create table customer_contacts (tenant_id, phone_hash);
create table end_user_consents (tenant_id, phone_hash, consent_given);
create table user_consents_log (tenant_id, phone_hash, consent_given);
""")
for tenant in ['a','b']:
    for name, time in [('old','2020'),('boundary',params[1]),('new','2030')]:
        db.execute("insert into messages values(?,?,?,?,?)", (name,tenant,key,key,time))
    db.execute("insert into customer_contacts values(?,?)",(tenant,key))
    db.execute("insert into end_user_consents values(?,?,1)",(tenant,key))
    db.execute("insert into user_consents_log values(?,?,0)",(tenant,key))
def selected():
    return list(db.execute('select id from messages m where '+predicate,params))
out = [selected()]
db.execute('update end_user_consents set consent_given=0')
out.append(selected())
db.execute("insert into customer_contacts values('a',?)",(key,))
out.append(selected())
db.execute("delete from customer_contacts where tenant_id='a'")
out.append(selected())
db.execute("insert into customer_contacts values('a',?)",(key,))
db.execute("delete from end_user_consents where tenant_id='a'")
out.append(selected())
print(json.dumps(out))
`], { input: JSON.stringify([sql, params, keys.hash]), encoding: 'utf8' });
        expect(JSON.parse(result)).toEqual([[], [['old']], [], [], []]);
    });
});

it('reopens only a uniquely linked identity with a strictly newer audited v1 decision', () => {
    const rows = snapshot('a');
    const denial = { phoneHash: keys.conversation[1], consentGiven: false, timestamp: new Date(1000) };
    const grant = { phoneHash: keys.hash, consentGiven: true, timestamp: new Date(2000) };
    rows[5].history = [denial];
    rows.push({ tenantId: 'a', scope: 'consent', id: 'v1', phoneHash: keys.hash,
        consentGiven: true, consentTimestamp: grant.timestamp, history: [grant] });
    expect(planTransition('a', rows).report).toMatchObject({ conflicts: 0, revoked: 0 });
    expect(selectPrivacyRows('a', rows, phone, 'erase')).toEqual([]);
    rows[5].history.push({ ...denial, timestamp: grant.timestamp });
    expect(planTransition('a', rows).report).toMatchObject({ conflicts: 1, revoked: 1 });
});
