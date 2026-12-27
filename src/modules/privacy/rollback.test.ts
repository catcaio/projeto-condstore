import { expect, it } from 'vitest';
import { encryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { planTransition, selectPrivacyRows, type IdentityRow } from './phone-transition';

function fixture(tenantId: string): IdentityRow[] {
    const keys = phoneKeys('1130000000', tenantId);
    const shared = phoneKeys('1130000001', tenantId);
    const source = { tenantId, phoneEncrypted: encryptString(keys.e164) };
    return [
        { ...source, scope: 'contact', id: 'c', phoneHash: keys.contact[2] },
        { ...source, scope: 'conversation', id: 'chat', phoneHash: keys.conversation[1] },
        { ...source, scope: 'message', id: 'm', phoneHash: keys.message[1] },
        { ...source, scope: 'funnel', id: 'event', phoneHash: keys.hash },
        { tenantId, scope: 'consent', id: keys.conversation[1], phoneHash: keys.conversation[1], consentGiven: false },
        { tenantId, scope: 'contact', id: 's', phoneHash: shared.hash, phoneEncrypted: encryptString(shared.e164) },
        { tenantId, scope: 'contact', id: 's2', phoneHash: shared.contact[2], phoneEncrypted: encryptString(shared.e164) },
        { tenantId, scope: 'message', id: 'bad', phoneHash: 'unknown', phoneEncrypted: 'invalid' },
    ];
}

it('rehearses two passes and restores only verified references without undoing subsequent revocations', () => {
    const rows = [...fixture('a'), ...fixture('b')];
    const initial = structuredClone(rows);
    const keys = phoneKeys('1130000000', 'a');
    const before = planTransition('a', rows);
    expect(before.report).toEqual({ current: 1, pending: 4, conflicts: 1, unrecoverable: 1, revoked: 1 });
    expect([...before.verified.keys()]).toEqual([keys.hash]);

    // In-memory journal only. Consent decisions keep their original keys throughout.
    const changes: { tenantId: string; scope: string; id: string; from: string | null; to: string }[] = [];
    function simulate() {
        for (const [to, group] of planTransition('a', rows).verified) {
            for (const row of group) {
                if (row.scope === 'consent' || row.phoneHash === to) continue;
                const { tenantId, scope, id, phoneHash: from } = row;
                changes.push({ tenantId, scope, id, from, to });
                row.phoneHash = to;
            }
        }
    }
    simulate();
    expect(changes.map(c => c.scope)).toEqual(['contact', 'conversation', 'message']);
    const once = structuredClone(rows);
    simulate();
    expect(changes).toHaveLength(3);
    expect(rows).toEqual(once);
    expect(planTransition('a', rows).report).toEqual({ ...before.report, current: 4, pending: 1 });

    const later = { tenantId: 'a', scope: 'consent', id: keys.hash, phoneHash: keys.hash, consentGiven: false } as const;
    rows.push(later);
    for (const change of changes) {
        const matches = rows.filter(row => row.tenantId === change.tenantId && row.scope === change.scope &&
            row.id === change.id && row.phoneHash === change.to);
        expect(matches).toHaveLength(1);
        matches[0].phoneHash = change.from;
    }
    expect(rows).toEqual([...initial, later]);
    expect(planTransition('a', rows).report).toEqual({ ...before.report, current: 2 });
    expect(selectPrivacyRows('a', rows, keys.e164, 'erase')).toEqual([
        { scope: 'message', id: 'm' }, { scope: 'funnel', id: 'event' },
    ]);
});
