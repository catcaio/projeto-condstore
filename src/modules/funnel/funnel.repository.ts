import { randomUUID } from 'crypto';
import { getDb } from '../../infra/db';
import { freightFunnelEvents } from '../../drizzle/schema';
import { logger } from '../../infra/logger';
import { sql } from 'drizzle-orm';
import { redisClient } from '../../infra/redis.client';
import type { AttributionSnapshot } from '../../infra/attribution/attribution.types';
import { encryptString } from '../../infra/pii/crypto';
import { endUserConsentRepository } from '@/infra/repositories/end-user-consent.repository';
import { resolveCustomerByPhone } from '@/modules/customers/identity-resolver/identity-resolver.service';
import { phoneKeys } from '../../infra/pii/phone';

export enum FunnelStage {
    FLOW_STARTED = 'FLOW_STARTED',
    INTENT_DETECTED = 'INTENT_DETECTED',
    ASKED_CEP = 'ASKED_CEP',
    CEP_PROVIDED = 'CEP_PROVIDED',
    QUANTITY_PROVIDED = 'QUANTITY_PROVIDED',
    FREIGHT_QUOTED = 'FREIGHT_QUOTED',
    FLOW_ABORTED = 'FLOW_ABORTED',
    REENGAGED = 'REENGAGED',
}

/**
 * Input contract for saving a funnel event.
 *
 * `sessionId` is MANDATORY — must come from `session.sessionId`.
 * `messageSid` is OPTIONAL — used for message-level tracing only.
 * Never generate or fall back to a random UUID for sessionId here.
 */
export interface SaveFunnelEventInput {
    tenantId: string;
    phoneNumber: string;
    sessionId: string;      // Required: always pass session.sessionId explicitly
    stage: FunnelStage;
    identity?: { contactId: string | null; customerId: string; organizationId: string };
    messageSid?: string;    // Optional: Twilio MessageSid for tracing
    attribution?: AttributionSnapshot | null;
}

export class FunnelRepository {
    /**
     * Save a funnel event to the database.
     * Handles idempotency via unique constraint on (sessionId, stage).
     * Swallows errors to avoid blocking the main flow, logging them as warnings.
     */
    async saveEvent(input: SaveFunnelEventInput): Promise<void> {
        try {
            const db = await getDb();
            const keys = phoneKeys(input.phoneNumber, input.tenantId);
            const { e164, hash } = keys;
            const phoneEncrypted = encryptString(e164);

            const written = await db.transaction(async tx => {
                const decision = await endUserConsentRepository.getConsent(input.tenantId, hash,
                    [...keys.contact, ...keys.message], tx, true);
                if (!decision?.consentGiven) return false;
                const current = await resolveCustomerByPhone(input.tenantId, e164, tx);
                const expected = input.identity;
                if (!current || (expected && (current.contactId !== expected.contactId ||
                    current.customerId !== expected.customerId || current.organizationId !== expected.organizationId))) {
                    return false;
                }
                await tx
                    .insert(freightFunnelEvents)
                    .values({
                        id: randomUUID(),
                        tenantId: input.tenantId,
                        phoneNumber: '[redacted]',
                        phoneHash: hash,
                        phoneEncrypted,
                        sessionId: input.sessionId,   // Must be explicit — no fallback
                        stage: input.stage,
                        utmSource: input.attribution?.utmSource ?? null,
                        utmMedium: input.attribution?.utmMedium ?? null,
                        utmCampaign: input.attribution?.utmCampaign ?? null,
                        utmTerm: input.attribution?.utmTerm ?? null,
                        utmContent: input.attribution?.utmContent ?? null,
                        refToken: input.attribution?.refToken ?? null,
                        clickId: input.attribution?.clickId ?? null,
                    })
                    .onDuplicateKeyUpdate({
                        set: {
                            // No-op update to satisfy MySQL syntax while doing nothing on conflict
                            id: sql`id`,
                        },
                    });
                return true;
            }, { isolationLevel: 'serializable' });

            if (written && redisClient.isAvailable()) {
                await redisClient.del(`cockpit:metrics:funnel:${input.tenantId}`);
            }

        } catch {
            // Log warning but do not throw to prevent blocking the user flow
            logger.warn('Failed to persist funnel event', {
                tenantId: input.tenantId,
                stage: input.stage,
                messageSid: input.messageSid,
            });
        }
    }
}

export const funnelRepository = new FunnelRepository();
