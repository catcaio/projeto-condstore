import { ReviewRequired, subjectPlan } from '@/modules/privacy/minimize-subject';
import { privacyKeys } from '@/modules/privacy/phone-snapshot';
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/infra/db";
import {
    messages, freightFunnelEvents,
    tenants
} from "@/drizzle/schema";
import { eq, and, inArray } from "drizzle-orm";
import { endUserConsentRepository } from "@/infra/repositories/end-user-consent.repository";
import { errorResponse, ErrorCode } from "@/infra/http/error-response";
import { makeRequestId } from "@/infra/http/request-trace";
import { structuredLogger } from "@/infra/log/logger";
import { cleanupScope, previousCleanup, stageCleanup, finishCleanup } from '@/modules/privacy/vector-cleanup';
import { requireAdminSession } from "@/infra/auth/tenant-route-guard";

export async function DELETE(
    request: NextRequest,
    { params }: { params: Promise<{ tenantId: string }> }
) {
    const requestId = makeRequestId(request);
    const { tenantId } = await params;

    // P0 SECURITY: Auth guard — admin + tenant match required for destructive purge
    const authResult = await requireAdminSession(request);
    if (!authResult.ok) {
        structuredLogger.warn("lgpd_purge_unauthorized", { requestId, tenantId, reason: "no_session_or_not_admin" });
        return authResult.response;
    }
    if (authResult.tenantId !== tenantId) {
        structuredLogger.warn("lgpd_purge_tenant_mismatch", { requestId, tenantId, sessionTenant: authResult.tenantId });
        return NextResponse.json({ error: "FORBIDDEN", message: "Tenant mismatch" }, { status: 403 });
    }

    try {
        const body = await request.json();
        const { phoneHash, organizationId } = body;

        if (!phoneHash && !organizationId) {
            return errorResponse(ErrorCode.VALIDATION_ERROR, 400, requestId, "Missing phoneHash in payload.");
        }

        const minimize = body.scope === 'minimize';
        const allowed = minimize ? ['phoneHash', 'scope', 'contactId', 'subjectVerified', 'retryVectors'] : ['phoneHash', 'retryVectors'];
        if (organizationId || (minimize && (body.subjectVerified !== true || typeof body.contactId !== 'string' ||
            !body.contactId.trim() || body.contactId.length > 36)) || Object.keys(body).some(k => !allowed.includes(k)) ||
            ('retryVectors' in body && typeof body.retryVectors !== 'boolean')) {
            return NextResponse.json({ error: 'Unsupported cleanup scope' }, { status: 400 });
        }
        const retryVectors = body.retryVectors === true;
        const operation = request.headers.get('Idempotency-Key') ?? '';
        if (typeof phoneHash !== 'string' ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(operation)) {
            return NextResponse.json({ error: 'Idempotency-Key UUID v4 required' }, { status: 400 });
        }
        const scope = cleanupScope(tenantId, operation.toLowerCase(), minimize
            ? JSON.stringify(['minimize', phoneHash, body.contactId]) : phoneHash);
        const source = 'admin_api';
        const db = await getDb();
        const batch = await db.transaction(async tx => {
            if (minimize) {
                const [owner] = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)).for('update');
                if (!owner) return null;
            }
            const prior = await previousCleanup(tx, scope);
            if (prior !== undefined) return prior;
            if (retryVectors) return null;
            const verified = await privacyKeys(tenantId, phoneHash, tx);
            if (!verified.length || (minimize && verified[0] !== phoneHash)) return null;
            const plan = minimize ? await subjectPlan(tx, tenantId, phoneHash, body.contactId) : null;
            const keys = plan?.aliases ?? verified;
            await endUserConsentRepository.revokeIdentities(tenantId, plan ? [phoneHash] : keys, source, tx);
            const [msgResult] = await tx.delete(messages)
                .where(and(eq(messages.tenantId, tenantId), inArray(messages.phoneHash, keys)));
            const [funnelResult] = await tx.delete(freightFunnelEvents)
                .where(and(eq(freightFunnelEvents.tenantId, tenantId), inArray(freightFunnelEvents.phoneHash, keys)));
            const staged = await stageCleanup(tx, scope, plan?.sessions ?? keys, msgResult.affectedRows, funnelResult.affectedRows);
            await plan?.apply();
            return staged;
        }, { isolationLevel: 'serializable' });
        if (!batch) return NextResponse.json({ error: 'Identity or operation requires review' }, { status: 409 });
        if (!await finishCleanup(scope, batch)) return NextResponse.json({
            status: 'vector_cleanup_pending', sqlCommitted: true, retryVectors: true, completeErasure: false,
        }, { status: 503 });
        const { messages: deletedMessages, funnel: deletedFunnel } = batch;

        structuredLogger.info("lgpd_user_purged", {
            requestId,
            tenantId,
            deletedMessages,
            deletedFunnel,
            source,
        });

        return NextResponse.json({
            status: "ok",
            completeErasure: false,
            message: "Requested SQL cleanup completed",
            scope: minimize ? 'minimize' : 'transport_and_funnel',
            retained: minimize ? ['minimalConsent', 'commercialRecords', 'manualReview', 'externalCopies'] : ['conversationMessages', 'consentHistory', 'contacts'],
            deletedRows: {
                messages: deletedMessages,
                funnelEvents: deletedFunnel
            }
        });
    } catch (error) {
        if (error instanceof ReviewRequired) return NextResponse.json({ error: 'Identity requires review' }, { status: 409 });
        structuredLogger.error("lgpd_purge_failed", { requestId, tenantId });
        return errorResponse(ErrorCode.UNKNOWN, 500, requestId, "Failed to purge user data.");
    }
}
