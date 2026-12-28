import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { withRetentionSnapshot, retentionCutoff, retentionPredicate } from '../src/modules/privacy/retention';

async function main() {
    const tenant = process.env.LGPD_TENANT_ID ?? '';
    const cutoff = retentionCutoff(process.env.LGPD_UNCONSENTED_RETENTION_DAYS ?? '30');
    const predicate = retentionPredicate(tenant, cutoff);
    const output = await withRetentionSnapshot(tenant, async db => {
        if (process.argv.includes('--apply')) {
            const [result] = await db.execute(sql`DELETE m FROM messages m WHERE ${predicate}`);
            return { deleted: result.affectedRows };
        }
        const [rows] = await db.execute(sql`SELECT COUNT(*) AS eligible FROM messages m WHERE ${predicate}`);
        return rows;
    });
    console.log(output);
}

main().then(() => process.exit(0)).catch(() => {
    console.error('Retention aborted');
    process.exit(1);
});
