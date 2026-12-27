import { effectiveConsent } from '@/infra/pii/consent';
import { privacyKeys } from '@/modules/privacy/phone-snapshot';
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/infra/db";
import {
    conversations, conversationMessages, messages, freightFunnelEvents, endUserConsents, userConsentsLog
} from "@/drizzle/schema";
import { eq, and, inArray } from "drizzle-orm";
import { errorResponse, ErrorCode } from "@/infra/http/error-response";
import { makeRequestId } from "@/infra/http/request-trace";
import { structuredLogger } from "@/infra/log/logger";
import { requireAdminSession } from "@/infra/auth/tenant-route-guard";

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ tenantId: string }> }
) {
    const requestId = makeRequestId(request);
    const { tenantId } = await params;

    const authResult = await requireAdminSession(request);
    if (!authResult.ok) {
        structuredLogger.warn("lgpd_export_unauthorized", { requestId, tenantId, reason: "no_session_or_not_admin" });
        return authResult.response;
    }
    if (authResult.tenantId !== tenantId) {
        structuredLogger.warn("lgpd_export_tenant_mismatch", { requestId, tenantId, sessionTenant: authResult.tenantId });
        return NextResponse.json({ error: "FORBIDDEN", message: "Tenant mismatch" }, { status: 403 });
    }

    try {
        const body = await request.json();
        const { phoneHash } = body;

        if (!phoneHash) {
            return errorResponse(ErrorCode.VALIDATION_ERROR, 400, requestId, "Missing phoneHash in payload.");
        }

        return await (await getDb()).transaction(async db => {
            const keys = await privacyKeys(tenantId, phoneHash, db);
            if (phoneHash && !keys.length) {
                return NextResponse.json({ error: 'Identity requires review' }, { status: 409 });
            }

            const threads = await db.select({ id: conversations.id }).from(conversations).where(and(
                eq(conversations.tenantId, tenantId), inArray(conversations.phoneHash, keys)));
            const transcript = threads.length ? await db.select({
                id: conversationMessages.id, date: conversationMessages.createdAt,
                direction: conversationMessages.direction, body: conversationMessages.message,
            }).from(conversationMessages).where(and(eq(conversationMessages.tenantId, tenantId),
                inArray(conversationMessages.conversationId, threads.map(row => row.id)))) : [];

            const userMessages = await db.select().from(messages).where(and(eq(messages.tenantId, tenantId), inArray(messages.phoneHash, keys)));
            const userFunnel = await db.select().from(freightFunnelEvents).where(and(eq(freightFunnelEvents.tenantId, tenantId), inArray(freightFunnelEvents.phoneHash, keys)));
            const consent = await db.select().from(endUserConsents).where(and(eq(endUserConsents.tenantId, tenantId), inArray(endUserConsents.phoneHash, keys)));
            const consentLogs = await db.select().from(userConsentsLog).where(and(eq(userConsentsLog.tenantId, tenantId), inArray(userConsentsLog.phoneHash, keys)));

            structuredLogger.info("lgpd_user_exported", {
                requestId,
                tenantId,
                messagesCount: userMessages.length,
                funnelCount: userFunnel.length
            });

            return NextResponse.json({
                status: "ok",
                data: {
                    consent: effectiveConsent(keys[0], consent, consentLogs),
                    conversationMessages: transcript,
                    consentHistory: consentLogs,
                    messages: userMessages.map(m => ({
                        id: m.messageSid,
                        date: m.createdAt,
                        direction: m.direction,
                        intent: m.intent,
                        body: m.body
                    })),
                    funnelEvents: userFunnel.map(f => ({
                        id: f.id,
                        date: f.createdAt,
                        stage: f.stage,
                        source: f.utmSource
                    }))
                }
            });
        }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    } catch {
        structuredLogger.error("lgpd_export_failed", { requestId, tenantId });
        return errorResponse(ErrorCode.UNKNOWN, 500, requestId, "Failed to export user data.");
    }
}
