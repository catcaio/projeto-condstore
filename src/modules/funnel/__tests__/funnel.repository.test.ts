
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { funnelRepository, FunnelStage } from '../funnel.repository';
import { freightFunnelEvents } from '../../../drizzle/schema';
import { redisClient } from '../../../infra/redis.client';

vi.mock('@/infra/repositories/end-user-consent.repository', () => ({
    endUserConsentRepository: { getConsent: async () => ({ consentGiven: true }) },
}));
vi.mock('@/modules/customers/identity-resolver/identity-resolver.service', () => ({
    resolveCustomerByPhone: async () => ({ contactId: 'contact', customerId: 'customer', organizationId: 'org' }),
}));
const mockDb = {
    transaction: (work: (tx: unknown) => Promise<unknown>) => work(mockDb),
    insert: vi.fn(),
    values: vi.fn(),
    onDuplicateKeyUpdate: vi.fn(),
};

// Setup chainable mocks
mockDb.insert.mockReturnValue(mockDb);
mockDb.values.mockReturnValue(mockDb);
mockDb.onDuplicateKeyUpdate.mockResolvedValue(undefined);

vi.mock('../../../infra/db', () => ({
    getDb: vi.fn(() => Promise.resolve(mockDb)),
}));

vi.mock('../../../infra/logger', () => ({
    logger: {
        warn: vi.fn(),
    },
}));

vi.mock('../../../infra/redis.client', () => ({
    redisClient: {
        isAvailable: vi.fn().mockReturnValue(false),
        del: vi.fn().mockResolvedValue(undefined),
    },
}));

describe('FunnelRepository', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should save a funnel event with phone number and session', async () => {
        vi.mocked(redisClient.isAvailable).mockReturnValue(true);

        const input = {
            tenantId: 'tenant-123',
            phoneNumber: '5511999999999',
            stage: FunnelStage.FLOW_STARTED,
            sessionId: 'session-abc-123',
        };

        await funnelRepository.saveEvent(input);

        expect(mockDb.insert).toHaveBeenCalledWith(freightFunnelEvents);
        expect(mockDb.values).toHaveBeenCalledWith(expect.objectContaining({
            tenantId: input.tenantId,
            stage: input.stage,
            phoneNumber: '[redacted]',
            phoneHash: expect.stringMatching(/^v1:[a-f0-9]{60}$/),
            phoneEncrypted: expect.stringMatching(/^v1:/),
            sessionId: input.sessionId,
        }));
        expect(mockDb.onDuplicateKeyUpdate).toHaveBeenCalled();
        expect(redisClient.del).toHaveBeenCalledWith('cockpit:metrics:funnel:tenant-123');
    });

    it('skips events if the organization changed after message processing', async () => {
        await funnelRepository.saveEvent({
            tenantId: 'tenant', phoneNumber: '1130000000', sessionId: 'session',
            stage: FunnelStage.FLOW_STARTED,
            identity: { contactId: 'contact', customerId: 'customer', organizationId: 'old' },
        });
        expect(mockDb.insert).not.toHaveBeenCalled();
        expect(redisClient.del).not.toHaveBeenCalled();
    });

    it('should not throw if database operation fails', async () => {
        mockDb.onDuplicateKeyUpdate.mockRejectedValue(new Error('DB Error'));

        const input = {
            tenantId: 'tenant-123',
            phoneNumber: '5511999999999',
            stage: FunnelStage.FLOW_STARTED,
            sessionId: 'session-error-test',
        };

        await expect(funnelRepository.saveEvent(input)).resolves.not.toThrow();
    });
});
