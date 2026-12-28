import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import type { SQL } from 'drizzle-orm';
import Page from '@/app/(app)/cockpit/privacy/page';

const scopes: unknown[][] = [];
vi.mock('@/infra/auth/session', () => ({getServerSessionUser: async () => ({role:'admin', tenantId:'fixture'})}));
vi.mock('@/infra/db', () => ({getDb: async () => ({
    select: () => ({from: () => Object.assign([{ count:1, totalBlocked:1 }], {
        where: (condition: SQL) => {
            scopes.push(new MySqlDialect().sqlToQuery(condition).params);
            return [{count:1,totalBlocked:1}];
        },
    })}),
})}));

it('scopes every counter and describes the partial transport operation',async () => {
    const html = renderToStaticMarkup(await Page());
    expect.soft(scopes).toHaveLength(4);
    for (const scope of scopes) expect.soft(scope).toContain('fixture');
    expect.soft(html).not.toMatch(/Hard Purge|Purges Executed|forgotten/);
    expect(html).toContain('Excluir mensagens de transporte');
    expect(html).toContain('Minimizar dados vinculados');
    expect(html).toContain('Não certifica exclusão integral');
});

it('keeps identity hashes and renewal commands out of structured context', async () => {
    const { structuredLogger } = await import('@/infra/log/logger');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
        structuredLogger.info('fixture', { fromHash: 'synthetic-key', sessionId: 'synthetic-key', body: 'ACEITO synthetic' });
        expect(log).toHaveBeenCalled();
        expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic');
    } finally {
        log.mockRestore();
    }
});
