import { withPhoneWork } from '@/infra/repositories/phone-work';
import { renewWhatsAppConsent } from '@/modules/privacy/whatsapp-renewal';
import { phoneKeys } from '@/infra/pii/phone';
import { inboundMessageDedupRepository } from '@/infra/repositories/inbound-message-dedup.repository';
import { messageRepository } from '@/infra/repositories/message.repository';
import { endUserConsentRepository } from '@/infra/repositories/end-user-consent.repository';
import { webhookEventRepository } from '@/infra/repositories/webhook-event.repository';
import { publishOperationalEvent } from '@/lib/events/operational-event-bus';
import { encryptString } from '@/infra/pii/crypto';
import { sanitizeMessage } from '@/lib/validation';
import { conversationService } from '@/modules/conversations/application/orchestration/conversation.service';
import { catalogService } from '@/modules/catalog/catalog.service';
import { withIdentityLock } from '@/modules/customers/identity-resolver/identity-resolver.service';
import { customerResolutionService } from '@/modules/customers/customer-resolution.service';
import { freightService } from '@/modules/fulfillment/freight/freight.service';
import { funnelRepository, FunnelStage } from '@/modules/funnel/funnel.repository';
import { resolveEntities } from '@/modules/frank/entity-resolver';
import { resolveIntent, resolveContextualIntent, type SessionAnchors, type Intent } from '@/modules/frank/intent-resolver';
import { getSessionState, createSessionState, updateSessionState } from '@/modules/frank/session.repository';
import { resolveConversationMode, isEntitiesCompleteForIntent } from '@/modules/frank/conversation-control';
import { evaluateAutoResponseGuard } from '@/modules/frank/auto-response-guard';
import { messageService } from '@/modules/conversations/application/orchestration/message.service';
import { suggestionService } from '@/modules/frank/suggestions/suggestion.service';
import { findOrderWithShipmentByPrefix } from '@/modules/orders/server';
import { structuredLogger } from '@/infra/log/logger';
import { logger } from '@/infra/logger';
import { resolveInboundReplyPolicy, InboundReplyPolicy } from '@/modules/conversations/domain/whatsapp-reply-policy';
import {
    formatFreightQuoteResponse,
    formatProductInquiryResponse,
    formatProductSuggestionsResponse,
} from '@/lib/formatters/whatsapp-response';

import { extractAttributionTokenFromText } from '@/infra/attribution/token-parser';
import { attributionClickRepository } from '@/infra/repositories/attribution-click.repository';
import { isFrankDevAutonomousEnabled } from '@/config/app.config';
import { handleIncomingMessage } from '@/modules/frank/whatsapp-orchestrator';
import { whatsappOutboundService } from '@/modules/conversations/application/outbound/whatsapp-outbound.service';

export interface WebhookOrchestratorPayload {
    tenantId: string;
    messageSid: string;
    accountSid: string;
    fromE164: string;
    fromHash: string;
    toPhone: string;
    rawBodyText: string;
    requestId: string;
    profileName?: string;
}

function extractCep(message: string): string | null {
    const match = message.match(/\b(\d{5}-?\d{3})\b/);
    return match ? match[1].replace(/\D/g, '') : null;
}

function normalizeText(value: string): string {
    return value
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}

function extractProductQuery(message: string, entities: ReturnType<typeof resolveEntities>['entities']): string {
    if (entities.product?.trim()) {
        return entities.product.trim();
    }
    const normalized = normalizeText(message);
    const nounMatch = normalized.match(
        /\b(carrinho(?:s)?|lixeira(?:s)?|container(?:es)?|contentor(?:es)?|caixa(?:s)?|pallet(?:s)?)\b/,
    );
    if (!nounMatch?.[1]) {
        return '';
    }
    const baseNoun = nounMatch[1].replace(/s$/, '');
    return entities.volume ? `${baseNoun} ${entities.volume}` : baseNoun;
}

function resolveQuantity(message: string, fallback: number | null): { value: number; explicit: boolean } {
    if (fallback && fallback > 0) return { value: fallback, explicit: true };
    const explicitMatch = normalizeText(message).match(
        /\b(\d+)\s+(?:unidade|unidades|peca|pecas|item|itens|carrinho|carrinhos|lixeira|lixeiras|container|containers)\b/,
    );
    if (!explicitMatch) return { value: 1, explicit: false };
    const quantity = Number(explicitMatch[1]);
    return Number.isFinite(quantity) && quantity > 0 ? { value: quantity, explicit: true } : { value: 1, explicit: false };
}

function resolveSuggestionIntent(intent: string, hasSingleProduct: boolean, hasFreightQuote: boolean): string {
    if (hasFreightQuote) return 'FRETE';
    if (hasSingleProduct) {
        return intent === 'OUTRO' || intent === 'GENERIC_QUESTION' ? 'PRODUTO' : intent;
    }
    return intent;
}

export const whatsappInboundOrchestrator = {
    async process(payload: WebhookOrchestratorPayload): Promise<InboundReplyPolicy> {
        return withPhoneWork(payload.tenantId, payload.fromE164, () => processDelivery(payload));
    }
};

async function processDelivery(payload: WebhookOrchestratorPayload): Promise<InboundReplyPolicy> {
        const { tenantId, messageSid, accountSid, fromE164, fromHash, toPhone, rawBodyText, requestId } = payload;
        const processingStartTime = Date.now();

        structuredLogger.info('whatsapp_orchestrator_step', { step: 'entrada_process', tenantId, messageSid, requestId, fromHash });

        // 1. Deduplication Lock
        const dedupAcquired = await inboundMessageDedupRepository.tryAcquire(messageSid, tenantId);
        if (!dedupAcquired) {
            structuredLogger.info('whatsapp_webhook_dedupe_hit', { tenantId, messageSid, requestId });
            return { type: 'ACK_ONLY' };
        }

        // Never route renewal codes (including replays) into CRM or conversation history.
        if (/^aceito\s+[0-9a-f]{24}\b/i.test(rawBodyText.trim())) {
            const code = /^aceito ([a-f0-9]{24})$/i.exec(rawBodyText.trim())?.[1];
            if (code) await renewWhatsAppConsent(tenantId, fromE164, code.toLowerCase());
            return { type: 'ACK_ONLY' };
        }
        const messageText = sanitizeMessage(rawBodyText);

        // 2. LGPD Consent Check
        const keys = phoneKeys(fromE164, tenantId);
        const userConsent = await endUserConsentRepository.getConsent(tenantId, fromHash, [...keys.contact, ...keys.message]);
        const hasConsent = userConsent?.consentGiven === true;

        if (!hasConsent) {
            const messageTextLower = messageText.toLowerCase().trim();
            const isAccepting = ['sim', 'aceito', 'concordo', 'ok', 'sim, eu aceito', 'yes'].includes(messageTextLower);

            if (!isAccepting) {
                await endUserConsentRepository.incrementBlockedAttempts(tenantId, fromHash);
                await messageRepository.saveInboundMessage({
                    messageSid, tenantId, fromPhone: fromE164, toPhone,
                    body: '[CONTEÚDO BLOQUEADO - AGUARDANDO CONSENTIMENTO LGPD]',
                    direction: 'inbound', intent: 'UNKNOWN', intentConfidence: null,
                    rawPayload: JSON.stringify({ MessageSid: messageSid, blocked: true, reason: 'lgpd' }),
                });

                void webhookEventRepository.markProcessed('twilio_frank', messageSid);

                return resolveInboundReplyPolicy({
                    tenantId, phoneHash: fromHash, conversationState: 'new',
                    hasConsent: false, productDetected: false, hasActiveSuggestion: false, intent: 'UNKNOWN'
                });
            }
        }

        // 3. Central Customer Resolution (Find or Create)
        structuredLogger.info('whatsapp_orchestrator_step', { step: 'iniciando_resolucao_customer', tenantId, messageSid, requestId, fromHash });
        const contactName = payload.profileName || 'Novo Lead WhatsApp';
        const denied = new Error('OPT_IN_DENIED');
        const identity = hasConsent
            ? await customerResolutionService.resolveOrCreateCustomer(tenantId, fromE164, contactName, undefined, true)
            : await withIdentityLock(tenantId, async tx => {
                const candidate = await customerResolutionService.resolveOrCreateCustomer(tenantId, fromE164, contactName, tx);
                const accepted = await endUserConsentRepository.recordOptIn(tenantId, fromHash, 'whatsapp_frank', {
                    phone: fromE164, contactId: candidate.contactId, receivedAt: processingStartTime, isNew: candidate.isNew,
                }, tx);
                // Abort the transaction so a rejected attempt cannot create its own proof of identity.
                if (!accepted) throw denied;
                return candidate;
            }).catch(error => {
                if (error === denied) return null;
                throw error;
            });
        if (!identity) {
            if (rawBodyText.trim().toLowerCase() === 'aceito') {
                const code = await renewWhatsAppConsent(tenantId, fromE164);
                if (code) return { type: 'AUTO_REPLY_ALLOWED',
                    text: `Para aceitar novamente a política de privacidade, responda em até 5 minutos com ACEITO ${code}` };
            }
            return { type: 'ACK_ONLY' };
        }
        structuredLogger.info('whatsapp_orchestrator_step', { step: 'customer_resolvido', tenantId, messageSid, requestId, customerId: identity.customerId });

        const aliases = [...keys.contact, ...keys.message];
        const stillAllowed = async () => (await endUserConsentRepository.getConsent(
            tenantId, fromHash, [...keys.contact, ...keys.message],
        ))?.consentGiven === true;
        const publishIdentity = async () => {
            if (identity.isNew) {
                structuredLogger.info('new_lead_captured', {
                    tenantId, phoneHash: fromHash, customerId: identity.customerId, organizationId: identity.organizationId, eventType: 'new_lead_captured',
                });
                await publishOperationalEvent({
                    tenantId, eventType: 'new_lead_captured', eventDomain: 'ACQUISITION',
                    customerId: identity.customerId, sessionId: fromHash,
                    payload: { contactId: identity.contactId, organizationId: identity.organizationId, customerId: identity.customerId, source: 'whatsapp' },
                }, aliases);
            } else {
                structuredLogger.info('customer_matched_to_conversation', {
                    tenantId, phoneHash: fromHash, contactId: identity.contactId, organizationId: identity.organizationId, customerId: identity.customerId, eventType: 'customer_matched_to_conversation',
                });
                await publishOperationalEvent({
                    tenantId, eventType: 'customer_matched_to_conversation', eventDomain: 'OPERATIONS',
                    customerId: identity.customerId, sessionId: fromHash,
                    payload: { contactId: identity.contactId, organizationId: identity.organizationId, customerId: identity.customerId },
                }, aliases);
            }
        };

        structuredLogger.info('whatsapp_orchestrator_step', { step: 'iniciando_resolucao_conversation', tenantId, messageSid, requestId, fromHash });
        const conversation = await conversationService.findOrCreateConversationByPhone(
            tenantId, fromHash, encryptString(fromE164),
            { customerId: identity.customerId, organizationId: identity.organizationId, contactId: identity.contactId }
        );
        structuredLogger.info('whatsapp_orchestrator_step', { step: 'conversation_resolvida', tenantId, messageSid, requestId, conversationId: conversation.id });

        if (conversation.status === 'operator_active') {
            structuredLogger.info('whatsapp_orchestrator_step', { step: 'iniciando_persist_message_operator', tenantId, messageSid, requestId, conversationId: conversation.id });
            await messageService.processInbound({
                tenantId,
                conversationId: conversation.id,
                messageSid,
                fromPhone: fromE164,
                toPhone,
                message: messageText,
                intent: 'UNKNOWN',
                intentConfidence: null,
                rawPayload: JSON.stringify({ MessageSid: messageSid, AccountSid: accountSid, intent: 'UNKNOWN' }),
                metadata: { MessageSid: messageSid, AccountSid: accountSid, contactId: identity?.contactId ?? null, customerId: identity?.customerId ?? null, organizationId: identity?.organizationId ?? null, unidentified: !identity, skippedAi: true },
                customerId: identity?.customerId ?? undefined,
                organizationId: identity?.organizationId ?? undefined,
                contactId: identity?.contactId ?? undefined
            });


            if (!await stillAllowed()) return { type: 'ACK_ONLY' };
            await publishIdentity();
            void webhookEventRepository.markProcessed('twilio_frank', messageSid);
            return resolveInboundReplyPolicy({
                tenantId, phoneHash: fromHash, conversationState: conversation.status as any,
                hasConsent: true, productDetected: false, hasActiveSuggestion: false, intent: 'UNKNOWN'
            });
        }

        // 4. NLP Intent Context & Resolution
        const originalSessionState = await getSessionState(tenantId, fromHash);
        let sessionAnchors: SessionAnchors | null = null;
        let autoResponsesCount = 0;

        if (originalSessionState) {
            autoResponsesCount = originalSessionState.autoResponsesCount;
            sessionAnchors = {
                lastReferencedOrderId: originalSessionState.lastOrderId,
                lastReferencedShipmentId: originalSessionState.lastReferencedShipmentId,
                lastReferencedQuoteId: originalSessionState.lastReferencedQuoteId,
                lastReferencedCustomerId: originalSessionState.lastReferencedCustomerId,
                previousIntent: (originalSessionState.currentIntent as Intent) || null,
                lastToolUsed: originalSessionState.lastToolUsed,
            };
        }

        const intentResult = resolveContextualIntent(messageText, sessionAnchors);

        structuredLogger.info('whatsapp_orchestrator_step', { step: 'iniciando_persist_message_bot', tenantId, messageSid, requestId, conversationId: conversation.id });
        await messageService.processInbound({
            tenantId,
            conversationId: conversation.id,
            messageSid,
            fromPhone: fromE164,
            toPhone,
            message: messageText,
            intent: intentResult.intent,
            intentConfidence: intentResult.confidence > 0 ? intentResult.confidence : null,
            rawPayload: JSON.stringify({ MessageSid: messageSid, AccountSid: accountSid, intent: intentResult.intent, confidence: intentResult.confidence }),
            metadata: { MessageSid: messageSid, AccountSid: accountSid, contactId: identity?.contactId ?? null, customerId: identity?.customerId ?? null, organizationId: identity?.organizationId ?? null, unidentified: !identity },
            customerId: identity?.customerId ?? undefined,
            organizationId: identity?.organizationId ?? undefined,
            contactId: identity?.contactId ?? undefined
        });

        if (!await stillAllowed()) return { type: 'ACK_ONLY' };
        await publishIdentity();

        // Attribution Extraction
        let attributionTokenStr: string | null = null;
        let utmSourceStr: string | null = null;
        let utmMediumStr: string | null = null;
        let utmCampaignStr: string | null = null;
        let hasNewAttribution = false;

        const extractedToken = extractAttributionTokenFromText(messageText);
        if (extractedToken) {
            try {
                const consumeRes = await attributionClickRepository.consumeByToken(extractedToken, { tenantId, requestId });
                if (consumeRes?.attribution) {
                    hasNewAttribution = true;
                    attributionTokenStr = extractedToken;
                    utmSourceStr = consumeRes.attribution.utmSource || null;
                    utmMediumStr = consumeRes.attribution.utmMedium || null;
                    utmCampaignStr = consumeRes.attribution.utmCampaign || null;

                    structuredLogger.info('whatsapp_attribution_consumed', {
                        tenantId,
                        messageSid,
                        requestId,
                        attributionTokenPrefix: extractedToken.substring(0, 6) + '***',
                        utmSource: utmSourceStr,
                        utmCampaign: utmCampaignStr
                    });
                }
            } catch (error) {
                structuredLogger.warn('whatsapp_attribution_consume_failed', {
                    tenantId,
                    messageSid,
                    requestId,
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }

        let sessionState = originalSessionState;
        if (!sessionState) {
            if (!await stillAllowed()) return { type: 'ACK_ONLY' };
            sessionState = await createSessionState(tenantId, fromHash, undefined, aliases);
        }

        const currentAttribution = hasNewAttribution ? {
            utmSource: utmSourceStr,
            utmMedium: utmMediumStr,
            utmCampaign: utmCampaignStr,
            refToken: attributionTokenStr
        } : {
            utmSource: sessionState?.utmSource ?? null,
            utmMedium: sessionState?.utmMedium ?? null,
            utmCampaign: sessionState?.utmCampaign ?? null,
            refToken: sessionState?.attributionToken ?? null,
        };

        void funnelRepository.saveEvent({
            tenantId,
            phoneNumber: fromE164,
            identity,
            sessionId: sessionState.id,
            stage: FunnelStage.FLOW_STARTED,
            attribution: currentAttribution
        });

        if (intentResult.intent) {
            void funnelRepository.saveEvent({
                tenantId,
                phoneNumber: fromE164,
                identity,
                sessionId: sessionState.id,
                stage: FunnelStage.INTENT_DETECTED,
                attribution: currentAttribution
            });
        }

        structuredLogger.info('whatsapp_orchestrator_intent_resolved', {
            tenantId,
            messageSid,
            intent: intentResult.intent,
            confidence: intentResult.confidence,
            hasSessionContext: Boolean(sessionState)
        });

        structuredLogger.info('whatsapp_orchestrator_message_persisted', {
            tenantId,
            conversationId: conversation.id,
            messageSid,
            intent: intentResult.intent
        });

        // 5. Entity Extraction
        const entityResult = resolveEntities(messageText);
        const destinationZip = extractCep(messageText);
        const productQuery = extractProductQuery(messageText, entityResult.entities);
        const quantityResult = resolveQuantity(messageText, entityResult.entities.quantity);
        const quantity = quantityResult.value;

        if (destinationZip) {
            void funnelRepository.saveEvent({
                tenantId,
                phoneNumber: fromE164,
                identity,
                sessionId: sessionState.id,
                stage: FunnelStage.CEP_PROVIDED,
                attribution: currentAttribution
            });
        }

        if (quantityResult.explicit) {
            void funnelRepository.saveEvent({
                tenantId,
                phoneNumber: fromE164,
                identity,
                sessionId: sessionState.id,
                stage: FunnelStage.QUANTITY_PROVIDED,
                attribution: currentAttribution
            });
        }

        // 5.5 Resolve Actual Order and Shipment Anchors
        let validOrderId: string | undefined = undefined;
        let validShipmentId: string | undefined = undefined;

        if (entityResult.entities.orderId) {
            try {
                const orderData = await findOrderWithShipmentByPrefix(
                    tenantId,
                    entityResult.entities.orderId,
                    identity?.customerId || undefined
                );

                if (orderData) {
                    validOrderId = orderData.orderId;
                    if (orderData.shipmentId) {
                        validShipmentId = orderData.shipmentId;
                    }
                }
            } catch (error) {
                logger.warn('whatsapp_orchestrator_order_resolution_failed', {
                    tenantId,
                    orderId: entityResult.entities.orderId,
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }

        let createdSuggestion = false;

        // 6. Supervised AI Routing (Catalog & Freight)
        if (productQuery) {
            const products = await catalogService.searchProductsByName(tenantId, productQuery);
            const primaryProduct = products[0] ?? null;

            if (primaryProduct) {
                if (!await stillAllowed()) return { type: 'ACK_ONLY' };
                await publishOperationalEvent({
                    tenantId, eventType: 'product_detected', eventDomain: 'OPERATIONS',
                    customerId: identity?.customerId ?? null, sessionId: fromHash, entityId: conversation.id,
                    payload: { productId: primaryProduct.productId, matches: products.length, query: productQuery },
                }, aliases);
            }

            let suggestedResponse = products.length === 1
                ? formatProductInquiryResponse(products[0])
                : formatProductSuggestionsResponse(products);

            let freightQuoted = false;
            if (products.length === 1 && destinationZip && quantity > 0 && primaryProduct) {
                try {
                    const freightQuote = await freightService.simulateFreightQuote({
                        tenantId, productId: primaryProduct.productId, quantity,
                        destinationZip, unitWeight: primaryProduct.weight,
                        attribution: currentAttribution
                    });
                    suggestedResponse = `${suggestedResponse}\n\n${formatFreightQuoteResponse({
                        destinationZip, freightPrice: freightQuote.freightPrice, estimatedDays: freightQuote.estimatedDays, carrier: freightQuote.carrier,
                    })}`;
                    freightQuoted = true;

                    void funnelRepository.saveEvent({
                        tenantId,
                        phoneNumber: fromE164,
                        identity,
                        sessionId: sessionState.id,
                        stage: FunnelStage.FREIGHT_QUOTED,
                        attribution: currentAttribution
                    });

                    if (!await stillAllowed()) return { type: 'ACK_ONLY' };
                    await publishOperationalEvent({
                        tenantId, eventType: 'freight_quoted', eventDomain: 'OPERATIONS',
                        customerId: identity?.customerId ?? null, sessionId: fromHash, entityId: conversation.id,
                        payload: { conversationId: conversation.id, productId: primaryProduct.productId, quantity, destinationZip, freightPrice: freightQuote.freightPrice, estimatedDays: freightQuote.estimatedDays, carrier: freightQuote.carrier },
                    }, aliases);
                } catch (error) {
                    logger.warn('whatsapp_freight_simulation_failed', { requestId, tenantId, destinationZip, error: error instanceof Error ? error.message : String(error) });
                    void funnelRepository.saveEvent({
                        tenantId,
                        phoneNumber: fromE164,
                        identity,
                        sessionId: sessionState.id,
                        stage: FunnelStage.FLOW_ABORTED,
                        attribution: currentAttribution
                    });
                }
            }

            if (!await stillAllowed()) return { type: 'ACK_ONLY' };
            const suggestionId = await suggestionService.generateSuggestion(tenantId, fromHash, {
                conversationId: conversation.id,
                intent: resolveSuggestionIntent(intentResult.intent, products.length === 1, freightQuoted),
                entities: { ...entityResult.entities, productQuery, productId: primaryProduct?.productId ?? null, destinationZip, quantity },
                suggestedResponse,
                confidence: Math.max(intentResult.confidence, products.length > 0 ? 0.85 : 0.7),
            }, aliases);

            if (!await stillAllowed()) return { type: 'ACK_ONLY' };
            await publishOperationalEvent({
                tenantId, eventType: 'suggestion_created', eventDomain: 'OPERATIONS',
                customerId: identity?.customerId ?? null, sessionId: fromHash, entityId: conversation.id,
                payload: { conversationId: conversation.id, suggestionId, supervised: true, productMatches: products.length },
            }, aliases);

            if (!destinationZip) {
                void funnelRepository.saveEvent({
                    tenantId,
                    phoneNumber: fromE164,
                    identity,
                    sessionId: sessionState.id,
                    stage: FunnelStage.ASKED_CEP,
                    attribution: currentAttribution
                });
            }

            createdSuggestion = true;
        }

        // 6.5 Persist Contextual Signals
        // Retrieve last explicit handback timestamp so messages sent before release do not block Frank.
        const lastReleaseAt = await conversationService.getLastReleaseTimestamp(tenantId, conversation.id);
        const operatorRespondedRecently = await conversationService.hasRecentOperatorMessage(
            tenantId,
            conversation.id,
            15,
            lastReleaseAt ?? undefined
        );
        if (operatorRespondedRecently) {
            autoResponsesCount = 0;
        }

        const entitiesComplete = isEntitiesCompleteForIntent(intentResult.intent, {
            destinationZip,
            productQuery,
            quantity
        });

        if (!entitiesComplete) {
            logger.info('whatsapp_incomplete_entities', {
                tenantId,
                conversationId: conversation.id,
                intent: intentResult.intent,
                destinationZip,
                productQuery,
                quantity
            });
        }
        const gateResult = resolveConversationMode({
            intent: intentResult.intent,
            entities: entityResult.entities,
            confidence: intentResult.confidence,
            timestamp: new Date(),
            operatorOnline: Boolean(conversation.assignedTo) || operatorRespondedRecently,
            entitiesComplete,
            autoResponsesCount,
            messageBody: messageText
        });

        const guardResult = evaluateAutoResponseGuard(gateResult.mode, {
            autoResponsesCount,
            assignedTo: conversation.assignedTo,
            status: conversation.status,
            operatorRespondedRecently
        });

        if (guardResult.blocked) {
            gateResult.mode = guardResult.forcedMode!;
            gateResult.reason = guardResult.reason!;

            structuredLogger.info('whatsapp_auto_response_blocked', {
                tenantId,
                conversationId: conversation.id,
                reason: guardResult.reason,
                autoResponsesCount,
                requestId
            });
        }

        // 8. Policy Resolution
        const policyResolution = resolveInboundReplyPolicy({
            tenantId,
            phoneHash: fromHash,
            conversationState: conversation.status as any,
            hasConsent: true, // we checked it above
            productDetected: Boolean(productQuery),
            hasActiveSuggestion: createdSuggestion,
            intent: intentResult.intent
        });

        const updateParams: import('@/modules/frank/session.repository').UpdateSessionParams = {
            currentIntent: intentResult.intent,
            lastToolUsed: createdSuggestion ? 'freight_simulation_tool' : undefined,
            ...(validOrderId ? { lastOrderId: validOrderId } : {}),
            ...(validShipmentId ? { lastReferencedShipmentId: validShipmentId } : {}),
            autoResponsesCount,
        };

        if (attributionTokenStr) {
            updateParams.attributionToken = attributionTokenStr;
            updateParams.utmSource = utmSourceStr;
            updateParams.utmMedium = utmMediumStr;
            updateParams.utmCampaign = utmCampaignStr;
        }

        // Since we explicitly call createSessionState early if not found,
        // by this point the session always exists in DB. Update it.
        if (!await stillAllowed()) return { type: 'ACK_ONLY' };
        await updateSessionState(tenantId, fromHash, updateParams, aliases);

        // --- 8.5 Frank Dev Autonomous Handling ---
        // Strictly isolated to development and tenant 'tenant-lojacond-dev' with opt-in
        const devAutonomousActive = isFrankDevAutonomousEnabled(tenantId);
        const conversationStatusStr = String(conversation.status);
        const isOperatorEngaged =
            conversationStatusStr === 'operator_active' ||
            Boolean(conversation.assignedTo) ||
            operatorRespondedRecently;

        // Invariant 1: Policy MUST allow auto-reply (SUPERVISED_NO_REPLY from product/suggestion or operator blocks auto-reply)
        // Invariant 2: Gate mode must not be SUPERVISED
        // Invariant 3: Never auto-dispatch commercial suggestions (catalog/freight quotes) created for supervision
        const isPolicySupervised = policyResolution.type === 'SUPERVISED_NO_REPLY';
        const isGateSupervised = gateResult.mode === 'SUPERVISED';

        if (devAutonomousActive && !isOperatorEngaged && !guardResult.blocked && !isGateSupervised && !isPolicySupervised && !createdSuggestion) {
            try {
                let replyBody = '';

                // Call Frank orchestrator for conversational answer
                const frankResult = await handleIncomingMessage(tenantId, messageText, fromE164);

                // Both gates must agree: If the Frank orchestrator decided SUPERVISED, respect it!
                // Never remove [SUGESTÃO FRANK] to bypass supervised review.
                const isOrchestratorSupervised =
                    frankResult.conversationMode === 'SUPERVISED' ||
                    !frankResult.conversationMode ||
                    frankResult.reply.includes('[SUGESTÃO FRANK]');

                if (!isOrchestratorSupervised) {
                    replyBody = frankResult.reply.trim();
                } else {
                    structuredLogger.info('whatsapp_dev_autonomous_orchestrator_supervised', {
                        tenantId,
                        messageSid,
                        requestId,
                        conversationId: conversation.id,
                        orchestratorMode: frankResult.conversationMode,
                        intent: frankResult.intent,
                    });
                }

                if (replyBody) {
                    const sendRes = await whatsappOutboundService.sendTrackedMessage({
                        tenantId,
                        conversationId: conversation.id,
                        to: fromE164,
                        message: replyBody,
                        source: 'SYSTEM',
                        actorType: 'AI',
                        customerId: identity?.customerId,
                        metadata: {
                            originatingMessageSid: messageSid,
                            requestId,
                            gateMode: gateResult.mode,
                            intent: intentResult.intent,
                            autonomousDev: true,
                        },
                    });

                    if (sendRes.ok) {
                        // Increment autoResponsesCount and record lastAutoResponseAt ONLY on successful dispatch
                        try {
                            await updateSessionState(tenantId, fromHash, {
                                autoResponsesCount: autoResponsesCount + 1,
                                lastAutoResponseAt: new Date(),
                            }, aliases);
                        } catch (persistErr) {
                            structuredLogger.warn('whatsapp_session_counter_persist_failed', {
                                tenantId,
                                fromHash,
                                error: persistErr instanceof Error ? persistErr.message : String(persistErr)
                            });
                        }

                        void webhookEventRepository.markProcessed('twilio_frank', messageSid);

                        structuredLogger.info('whatsapp_dev_autonomous_reply_dispatched', {
                            tenantId,
                            messageSid,
                            requestId,
                            conversationId: conversation.id,
                            actorType: 'AI',
                            sendSuccess: true,
                            providerSid: sendRes.sendResult.sid,
                        });

                        structuredLogger.info('frank_reply_decision', {
                            tenantId,
                            requestId,
                            intent: intentResult.intent,
                            confidence: intentResult.confidence,
                            decision: 'AUTO_REPLY_DISPATCHED',
                            reason: 'dev_autonomous_opt_in',
                            gateMode: gateResult.mode,
                            modelInvoked: Boolean(replyBody),
                            sent: true,
                        });

                        return { type: 'ACK_ONLY' };
                    } else {
                        structuredLogger.warn('whatsapp_dev_autonomous_send_failed_fallback_supervised', {
                            tenantId,
                            messageSid,
                            requestId,
                            conversationId: conversation.id,
                            errorCode: sendRes.sendResult.errorCode,
                            errorMessage: sendRes.sendResult.message,
                        });

                        structuredLogger.info('frank_reply_decision', {
                            tenantId,
                            requestId,
                            intent: intentResult.intent,
                            confidence: intentResult.confidence,
                            decision: 'SUPERVISED_FALLBACK_SEND_ERROR',
                            reason: sendRes.sendResult.errorCode,
                            gateMode: gateResult.mode,
                            modelInvoked: Boolean(replyBody),
                            sent: false,
                        });

                        // Safe fail-closed: Fallback to supervised no reply to avoid duplicate static TwiML
                        void webhookEventRepository.markProcessed('twilio_frank', messageSid);
                        return { type: 'SUPERVISED_NO_REPLY' };
                    }
                }
            } catch (err) {
                structuredLogger.error('whatsapp_dev_autonomous_reply_failed', {
                    tenantId,
                    messageSid,
                    requestId,
                    error: err instanceof Error ? err.message : String(err),
                });

                // Fail-closed on exception after or during dispatch attempt
                void webhookEventRepository.markProcessed('twilio_frank', messageSid);
                return { type: 'SUPERVISED_NO_REPLY' };
            }
        }

        void webhookEventRepository.markProcessed('twilio_frank', messageSid);

        // Override policy if gate mode strictly requires SUPERVISED
        // and policy was going to permit auto-reply.
        if (gateResult.mode === 'SUPERVISED' && policyResolution.type === 'AUTO_REPLY_ALLOWED') {
            const supervisedPolicy: InboundReplyPolicy = { type: 'SUPERVISED_NO_REPLY' };

            structuredLogger.info('frank_reply_decision', {
                tenantId,
                requestId,
                intent: intentResult.intent,
                confidence: intentResult.confidence,
                decision: 'SUPERVISED_NO_REPLY',
                reason: gateResult.reason,
                gateMode: gateResult.mode,
                modelInvoked: false,
                sent: false,
            });

            structuredLogger.info('whatsapp_orchestrator_latency', {
                tenantId,
                messageSid,
                requestId,
                durationMs: Date.now() - processingStartTime,
                intent: intentResult.intent,
                policy: supervisedPolicy.type,
                gateMode: gateResult.mode,
                hasSuggestion: createdSuggestion
            });

            return supervisedPolicy;
        }

        structuredLogger.info('frank_reply_decision', {
            tenantId,
            requestId,
            intent: intentResult.intent,
            confidence: intentResult.confidence,
            decision: policyResolution.type,
            reason: gateResult.reason,
            gateMode: gateResult.mode,
            modelInvoked: false,
            sent: false,
        });

        structuredLogger.info('whatsapp_orchestrator_latency', {
            tenantId,
            messageSid,
            requestId,
            durationMs: Date.now() - processingStartTime,
            intent: intentResult.intent,
            policy: policyResolution.type,
            gateMode: gateResult.mode,
            hasSuggestion: createdSuggestion
        });

        return policyResolution;
}
