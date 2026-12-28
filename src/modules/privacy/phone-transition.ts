import { effectiveConsent, type ConsentEvent } from '@/infra/pii/consent';
import { decryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';

type Scope = 'contact' | 'conversation' | 'message' | 'funnel' | 'consent' | 'history';
export type IdentityRow = {
    tenantId: string;
    id: string;
    scope: Scope;
    customerId?: string | null;
    organizationId?: string | null;
    phoneHash: string | null;
    phoneEncrypted?: string | null;
    consentGiven?: boolean;
    consentTimestamp?: Date | null;
    history?: ConsentEvent[];
    createdAt?: Date;
};

// The caller supplies a complete tenant snapshot. No database writes or PII in reports.
export function planTransition(tenantId: string, rows: IdentityRow[]) {
    if (!tenantId.trim()) throw new Error('TENANT_REQUIRED');
    const local = rows.filter(row => row.tenantId === tenantId);
    const groups = new Map<string, IdentityRow[]>();
    const aliases = new Map<string, Set<string>>();
    const conflicts = new Set<string>();
    const report = { current: 0, pending: 0, conflicts: 0, unrecoverable: 0, revoked: 0 };
    for (const row of local) {
        if (!row.phoneEncrypted) {
            if (row.scope !== 'consent' && row.scope !== 'history' && row.phoneHash) conflicts.add(row.phoneHash);
            continue;
        }
        let phone: string;
        try { phone = decryptString(row.phoneEncrypted); }
        catch {
            if (row.phoneHash) conflicts.add(row.phoneHash);
            continue;
        }
        let keys;
        try { keys = phoneKeys(phone, tenantId); }
        catch (error) {
            if (error instanceof Error && error.message === 'INVALID_PHONE_FORMAT') {
                if (row.phoneHash) conflicts.add(row.phoneHash);
                continue;
            }
            throw error;
        }
        if (!row.phoneHash) conflicts.add(keys.hash);
        for (const hash of [...keys.contact, ...keys.message]) {
            const targets = aliases.get(hash) ?? new Set<string>();
            targets.add(keys.hash);
            aliases.set(hash, targets);
        }
        if (row.phoneHash && ![...keys.contact, ...keys.message].includes(row.phoneHash)) {
            conflicts.add(keys.hash);
            conflicts.add(row.phoneHash);
        }
    }
    for (const row of local) {
        const targets = row.phoneHash && aliases.get(row.phoneHash);
        if (!targets || !targets.size) {
            report.unrecoverable++;
            continue;
        }
        if (targets.size > 1 || conflicts.has(row.phoneHash!)) {
            targets.forEach(key => conflicts.add(key));
        }
        for (const key of targets) {
            const group = groups.get(key) ?? [];
            group.push(row);
            groups.set(key, group);
        }
    }
    const verified = new Map<string, IdentityRow[]>();
    for (const [key, group] of groups) {
        const contacts = group.filter(row => row.scope === 'contact');
        const decisions = group.filter(row => row.scope === 'consent');
        const decision = effectiveConsent(key, decisions, group.flatMap(row => row.history ?? []));
        if (decision?.consentGiven === false) report.revoked++;
        const mismatch = group.some(row => row.scope === 'conversation' && (
            (row.customerId && row.customerId !== contacts[0]?.customerId) ||
            (row.organizationId && row.organizationId !== contacts[0]?.organizationId)
        ));
        if (conflicts.has(key) || contacts.length !== 1 || mismatch ||
            (new Set(decisions.map(row => row.consentGiven)).size > 1 && !decision?.consentGiven)) {
            report.conflicts++;
            continue;
        }
        verified.set(key, group);
        for (const row of group) {
            if (row.phoneHash === key && row.scope !== 'history') report.current++;
            else report.pending++;
        }
    }
    return { report, verified };
}

// Only internal identifiers are returned to the simulated data adapter.
export function selectPrivacyRows(tenantId: string, rows: IdentityRow[], phone: string,
    action: 'export' | 'erase' | 'retention', cutoff?: Date) {
    const key = phoneKeys(phone, tenantId).hash;
    const group = planTransition(tenantId, rows).verified.get(key);
    if (!group) return [];
    const decisions = group.filter(row => row.scope === 'consent');
    if (action !== 'export' && (!decisions.length || !decisions.every(row => row.consentGiven === false))) return [];
    return group.filter(row => {
        if (action === 'export') return true;
        if (row.scope !== 'message' && row.scope !== 'funnel') return false;
        if (action === 'erase') return true;
        return row.scope === 'message' && cutoff && row.createdAt && row.createdAt < cutoff;
    }).map(({ scope, id }) => ({ scope, id }));
}
