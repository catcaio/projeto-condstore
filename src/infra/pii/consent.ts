type State = { phoneHash: string | null; consentGiven?: boolean; consentTimestamp?: Date | null };
export type ConsentEvent = { phoneHash: string; consentGiven: boolean; timestamp: Date };

// The caller scopes both sets to one tenant and one verified identity.
// MySQL stores seconds. An indistinguishable order must favor the denial.
export function effectiveConsent<T extends State>(key: string, states: T[], history: ConsentEvent[]): T | null {
    const current = states.find(row => row.phoneHash === key);
    const denials = states.filter(row => row.consentGiven === false);
    const revoked = history.filter(row => !row.consentGiven);
    if (!denials.length && !revoked.length) return current ?? null;
    if (!current?.consentGiven || !key.startsWith('v1:')) return denials[0] ?? null;
    const granted = current.consentTimestamp?.getTime();
    if (granted == null || !history.some(row => row.phoneHash === key && row.consentGiven &&
        row.timestamp.getTime() === granted)) return denials[0] ?? null;
    if (!denials.every(state => revoked.some(row => row.phoneHash === state.phoneHash)) ||
        !revoked.every(row => row.timestamp.getTime() < granted)) return denials[0] ?? null;
    return current;
}
