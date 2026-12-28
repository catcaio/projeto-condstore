import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveCustomerByPhone } from './identity-resolver.service';
import { encryptString } from '@/infra/pii/crypto';
import { getDb } from '@/infra/db';

vi.mock('@/infra/db', () => {
    const mockSelect = vi.fn();
    return {
        getDb: vi.fn().mockResolvedValue({
            select: mockSelect,
        })
    };
});

describe('Identity Resolver Service', () => {
    const tenantId = 'tenant-123';
    const rawPhone = '(48) 99999-9999';

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returns null if normalizer fails', async () => {
        const result = await resolveCustomerByPhone(tenantId, 'invalid');
        expect(result).toBeNull();
        expect(getDb).not.toHaveBeenCalled();
    });

    it('resolves customer ids by exact hash match', async () => {
        const mockWhere = vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
                phoneEncrypted: encryptString(rawPhone),
                contactId: 'contact-1',
                organizationId: 'org-1',
                customerId: 'cust-1'
            }])
        });
        const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
        const dbInstance = await getDb();
        (dbInstance.select as any).mockReturnValue({ from: mockFrom });

        const result = await resolveCustomerByPhone(tenantId, rawPhone);

        expect(result).toEqual({
            contactId: 'contact-1',
            organizationId: 'org-1',
            customerId: 'cust-1',
            confidenceScore: 1.0
        });

        // Ensure db client is correctly accessed
        expect(getDb).toHaveBeenCalled();
    });

    it.each([
        [null, 'org-1'],
        [encryptString('1130000000'), 'org-1'],
        [encryptString(rawPhone), 'org-2'],
        [encryptString(rawPhone), null],
    ])('blocks unverified contact or organization %#', async (phoneEncrypted, organizationId) => {
        const rows = [
            [{ contactId: 'c', customerId: 'cust', organizationId: 'org-1', phoneEncrypted }],
            organizationId ? [{ organizationId }] : [],
        ];
        const db = await getDb();
        vi.mocked(db.select).mockImplementation(() => ({
            from: () => ({ where: () => ({ limit: () => rows.shift() }) }),
        }) as never);
        await expect(resolveCustomerByPhone(tenantId, rawPhone)).rejects.toThrow();
    });

    it('returns null if no record matched', async () => {
        const mockWhere = vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
        });
        const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
        const dbInstance = await getDb();
        (dbInstance.select as any).mockReturnValue({ from: mockFrom });

        const result = await resolveCustomerByPhone(tenantId, rawPhone);

        expect(result).toBeNull();
    });

    it('propagates query failures instead of reporting absence', async () => {
        const mockWhere = vi.fn().mockReturnValue({
            limit: vi.fn().mockRejectedValue(new Error('DB connection failed'))
        });
        const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
        const dbInstance = await getDb();
        (dbInstance.select as any).mockReturnValue({ from: mockFrom });

        await expect(resolveCustomerByPhone(tenantId, rawPhone)).rejects.toThrow('DB connection failed');
    });
});
