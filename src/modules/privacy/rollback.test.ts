import { expect, it } from 'vitest';
import { encryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { planTransition, selectPrivacyRows, type IdentityRow } from './phone-transition';

// The production snapshot projects only phoneHash. The rehearsal additionally
// models the transport reference on the same message row.
type FixtureRow = IdentityRow & { fromPhoneHash?: string };
type Change = Pick<FixtureRow, 'tenantId' | 'scope' | 'id' | 'phoneHash' | 'fromPhoneHash'> & { to: string };

function fixture(tenantId: string): FixtureRow[] {
    const keys = phoneKeys('1130000000', tenantId);
    const shared = phoneKeys('1130000001', tenantId);
    const source = { tenantId, phoneEncrypted: encryptString(keys.e164) };
    return [
        { ...source, scope: 'contact', id: 'c', phoneHash: keys.contact[2] },
        { ...source, scope: 'conversation', id: 'chat', phoneHash: keys.conversation[1] },
        { ...source, scope: 'message', id: 'm', phoneHash: keys.message[1], fromPhoneHash: keys.conversation[1] },
        { ...source, scope: 'funnel', id: 'event', phoneHash: keys.hash },
        { tenantId, scope: 'consent', id: keys.conversation[1], phoneHash: keys.conversation[1], consentGiven: false },
        { tenantId, scope: 'contact', id: 's', phoneHash: shared.hash, phoneEncrypted: encryptString(shared.e164) },
        { tenantId, scope: 'contact', id: 's2', phoneHash: shared.contact[2], phoneEncrypted: encryptString(shared.e164) },
        { tenantId, scope: 'message', id: 'bad', phoneHash: 'unknown', fromPhoneHash: 'unknown', phoneEncrypted: 'invalid' },
    ];
}

function simulate(rows: FixtureRow[]) {
    const changes: Change[] = [];
    for (const [to, group] of planTransition('a', rows).verified) {
        for (const row of group as FixtureRow[]) {
            const { tenantId, scope, id, phoneHash, fromPhoneHash } = row;
            if (scope === 'consent' || scope === 'history') continue;
            if (phoneHash === to && (scope !== 'message' || fromPhoneHash === to)) continue;
            changes.push({ tenantId, scope, id, phoneHash, fromPhoneHash, to });
            row.phoneHash = to;
            if (scope === 'message') row.fromPhoneHash = to;
        }
    }
    return changes;
}

function restore(rows: FixtureRow[], changes: Change[]) {
    // Publish the staged copy only after every expected value matched.
    const staged = structuredClone(rows);
    for (const change of changes) {
        const matches = staged.filter(row => row.tenantId === change.tenantId &&
            row.scope === change.scope && row.id === change.id);
        const [row] = matches;
        if (matches.length !== 1 || row.phoneHash !== change.to ||
            (row.scope === 'message' && row.fromPhoneHash !== change.to)) {
            throw new Error('REFERENCE_CHANGED');
        }
        row.phoneHash = change.phoneHash;
        if (row.scope === 'message') row.fromPhoneHash = change.fromPhoneHash;
    }
    rows.splice(0, rows.length, ...staged);
}

it.each(['phoneHash', 'fromPhoneHash'] as const)('aborts the entire reversal on a concurrent %s change', field => {
    const rows = [...fixture('a'), ...fixture('b')];
    const changes = simulate(rows);
    const message = rows.find(row => row.tenantId === 'a' && row.id === 'm')!;
    message[field] = phoneKeys('1130000002', 'a').hash;
    const concurrent = structuredClone(rows);
    expect(() => restore(rows, changes)).toThrow('REFERENCE_CHANGED');
    expect(rows).toEqual(concurrent);
});

it.each([false, true])('rehearses two passes and restores references without reverting later consentGiven=%s', consentGiven => {
    const rows = [...fixture('a'), ...fixture('b')];
    const initial = structuredClone(rows);
    const keys = phoneKeys('1130000000', 'a');
    const before = planTransition('a', rows);
    expect(before.report).toEqual({ current: 1, pending: 4, conflicts: 1, unrecoverable: 1, revoked: 1 });
    expect([...before.verified.keys()]).toEqual([keys.hash]);
    const changes = simulate(rows);
    expect(changes.map(c => c.scope)).toEqual(['contact', 'conversation', 'message']);
    expect(rows.find(row => row.tenantId === 'a' && row.id === 'm')).toMatchObject({
        phoneHash: keys.hash, fromPhoneHash: keys.hash,
    });
    const once = structuredClone(rows);
    expect(simulate(rows)).toEqual([]);
    expect(rows).toEqual(once);
    expect(planTransition('a', rows).report).toEqual({ ...before.report, current: 4, pending: 1 });

    const later: FixtureRow = {
        tenantId: 'a', scope: 'consent', id: keys.hash, phoneHash: keys.hash, consentGiven,
        consentTimestamp: new Date(2000),
        history: [
            { phoneHash: keys.conversation[1], consentGiven: false, timestamp: new Date(1000) },
            { phoneHash: keys.hash, consentGiven, timestamp: new Date(2000) },
        ],
    };
    rows.push(later);
    const expected = structuredClone([...initial, later]);
    restore(rows, changes);
    expect(rows).toEqual(expected);
    expect(planTransition('a', rows).report).toEqual({ ...before.report, current: 2, revoked: consentGiven ? 0 : 1 });
    expect(selectPrivacyRows('a', rows, keys.e164, 'erase')).toEqual(consentGiven ? [] : [
        { scope: 'message', id: 'm' }, { scope: 'funnel', id: 'event' },
    ]);
});
