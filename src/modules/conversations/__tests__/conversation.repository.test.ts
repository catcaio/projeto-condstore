import { encryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbInfra from '@/infra/db';
import { conversationRepository } from '@/modules/conversations/infrastructure/conversation.repository';

vi.mock('@/infra/db', () => ({
    getDb: vi.fn(),
}));

describe('conversationRepository.updateConversationStage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('applies compare-and-swap update and increments version when row matches', async () => {
        const whereMock = vi.fn().mockResolvedValue({ affectedRows: 1 });
        const setMock = vi.fn().mockReturnValue({ where: whereMock });
        const updateMock = vi.fn().mockReturnValue({ set: setMock });

        vi.mocked(dbInfra.getDb).mockResolvedValue({
            update: updateMock,
        } as any);

        const updated = await conversationRepository.updateConversationStage(
            'tenant-1',
            'conv-1',
            2,
            'WON'
        );

        expect(updated).toBe(true);
        expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'WON',
            version: expect.anything(),
        }));
        expect(whereMock).toHaveBeenCalledTimes(1);
    });

    it('returns false when compare-and-swap does not affect rows', async () => {
        const whereMock = vi.fn().mockResolvedValue({ affectedRows: 0 });
        const setMock = vi.fn().mockReturnValue({ where: whereMock });
        const updateMock = vi.fn().mockReturnValue({ set: setMock });

        vi.mocked(dbInfra.getDb).mockResolvedValue({
            update: updateMock,
        } as any);

        const updated = await conversationRepository.updateConversationStage(
            'tenant-1',
            'conv-1',
            2,
            'LOST',
            'Price too high'
        );

        expect(updated).toBe(false);
        expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
            stage: 'LOST',
            lostReason: 'Price too high',
            version: expect.anything(),
        }));
    });
});

describe('conversationRepository.findOrCreateConversationByPhone', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each([
        ['other', '1130000000', 'AMBIGUOUS_CONVERSATION'],
        ['org', '1130000001', 'PHONE_IDENTITY_MISMATCH'],
    ])('rejects a conflicting organization or ciphertext %#', async (organizationId, phone, reason) => {
        const keys = phoneKeys('1130000000', 'tenant-1');
        const existing = { id: 'conv', phoneHash: keys.hash, organizationId, phoneEncrypted: encryptString(phone) };
        const update = vi.fn(() => ({ set: () => ({ where: () => [{ affectedRows: 1 }] }) }));
        const db = {
            transaction: async (work: (tx: unknown) => Promise<unknown>) => work(db),
            select: () => ({ from: () => ({ where: () => ({
                for: () => [{ id: 'tenant-1' }],
                limit: () => [existing],
                orderBy: () => ({ limit: () => Object.assign([existing], { for: () => [existing] }) }),
            }) }) }),
            update,
        };
        vi.mocked(dbInfra.getDb).mockResolvedValue(db as never);
        await expect(conversationRepository.findOrCreateConversationByPhone('tenant-1', keys.hash,
            encryptString(keys.e164), { customerId: 'cust', organizationId: 'org' })).rejects.toThrow(reason);
        expect(update).not.toHaveBeenCalled();
    });

    it.each(['sent', 'delivered'])('reuses an existing conversation in %s status for the same phone', async (status) => {
        const keys = phoneKeys('1130000000', 'tenant-1');
        const existingConversation = {
            id: 'conv-1',
            tenantId: 'tenant-1',
            phoneHash: keys.conversation[1],
            phoneEncrypted: encryptString(keys.e164),
            status,
        };

        const limitMock = vi.fn().mockReturnValueOnce({ for: async () => [existingConversation] });
        const orderByMock = vi.fn().mockReturnValue({ limit: limitMock });
        const whereMock = vi.fn().mockReturnValue({ orderBy: orderByMock, for: async () => [{ id: "tenant-1" }] });
        const fromMock = vi.fn().mockReturnValue({ where: whereMock });
        const selectMock = vi.fn().mockReturnValue({ from: fromMock });
        const insertMock = vi.fn();

        vi.mocked(dbInfra.getDb).mockResolvedValue({
            transaction: async function (work: Function) { return work(this); },
            select: selectMock,
            insert: insertMock,
        } as any);

        const result = await conversationRepository.findOrCreateConversationByPhone(
            'tenant-1',
            keys.hash,
            existingConversation.phoneEncrypted
        );

        expect(result).toEqual(existingConversation);
        expect(insertMock).not.toHaveBeenCalled();
    });
});
