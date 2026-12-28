import { privacyKeys } from '@/modules/privacy/phone-snapshot';
import { NextRequest, NextResponse } from 'next/server';
import { effectiveConsent } from '@/infra/pii/consent';
import { makeRequestId } from '@/infra/http/request-trace';
import { requireSessionTenantMatch } from '@/infra/auth/tenant-route-guard';
import { ErrorCode, errorResponse } from '@/infra/http/error-response';
import { endUserConsentRepository } from '@/infra/repositories/end-user-consent.repository';
import { getDb } from '@/infra/db';
import { messages, customerAccounts, endUserConsents, userConsentsLog } from '@/drizzle/schema';
import { eq, and, inArray } from 'drizzle-orm';

export async function POST(req: NextRequest, { params }: { params: Promise<{ tenantId: string, action: string }> }) {
    const requestId = makeRequestId(req);
    const resolvedParams = await params;
    const { tenantId, action } = resolvedParams;

    const guard = await requireSessionTenantMatch(req, tenantId);
    if (!guard.ok) return guard.response;

    if (guard.sessionUser.role !== 'admin') {
        return errorResponse(ErrorCode.FORBIDDEN, 403, requestId, 'Forbidden');
    }

    try {
        const body = await req.json();
        const { phoneHash, organizationId } = body;

        if (action === 'purge' && Object.keys(body).some(key => !['phoneHash', 'organizationId'].includes(key))) {
            return NextResponse.json({ error: 'Unsupported cleanup scope' }, { status: 400 });
        }
        if (!phoneHash && !organizationId) {
            return NextResponse.json({ error: 'Phone hash or organizationId is required' }, { status: 400 });
        }

        if (phoneHash && organizationId) return NextResponse.json({ error: 'Select one scope' }, { status: 400 });
        return await (await getDb()).transaction(async db => {
            const keys = phoneHash ? await privacyKeys(tenantId, phoneHash, db) : [];
            if (phoneHash && !keys.length) return NextResponse.json({ error: 'Identity requires review' }, { status: 409 });

            if (action === 'revoke' || action === 'purge') {
                if (phoneHash) {
                    await endUserConsentRepository.revokeIdentities(tenantId, keys, 'admin_api', db);
                    if (action === 'purge') {
                        await db.delete(messages).where(and(eq(messages.tenantId, tenantId), inArray(messages.phoneHash, keys)));
                    }
                } else {
                    await db.update(customerAccounts).set({ status: 'revoked' })
                        .where(and(eq(customerAccounts.tenantId, tenantId), eq(customerAccounts.organizationId, organizationId)));
                }
                return NextResponse.json({ success: true, completeErasure: false, message: action === 'purge' && phoneHash ?
                    'Consent revoked and message records removed. Transcript, consent history, funnel and vectors retained.' :
                    'Consent/Access revoked' });
            }

            if (action === 'export') {
                if (!phoneHash) return NextResponse.json({ error: 'Export requires phoneHash' }, { status: 400 });
                const states = await db.select().from(endUserConsents).where(and(
                    eq(endUserConsents.tenantId, tenantId), inArray(endUserConsents.phoneHash, keys)));
                const history = await db.select().from(userConsentsLog).where(and(
                    eq(userConsentsLog.tenantId, tenantId), inArray(userConsentsLog.phoneHash, keys)));
                const consent = effectiveConsent(keys[0], states, history);
                if (!consent) {
                    return NextResponse.json({ error: 'Identity not found' }, { status: 404 });
                }

                return new NextResponse(JSON.stringify({
                    tenantId,
                    identity: phoneHash,
                    consentStatus: consent.consentGiven ? 'Active' : 'Revoked/Denied',
                    historyTimestamp: consent.consentTimestamp,
                    blockedInferences: consent.blockedAttempts,
                    exportedAt: new Date().toISOString()
                }, null, 2), {
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Disposition': `attachment; filename="privacy_export_${phoneHash}.json"`
                    }
                });

            }
            return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
        }, { isolationLevel: 'serializable' });
    } catch {
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
}
