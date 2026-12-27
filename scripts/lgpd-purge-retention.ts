import { planTransition } from '../src/modules/privacy/phone-transition';
import { readPhoneSnapshot } from '../src/modules/privacy/phone-snapshot';
import 'dotenv/config';
import { sql } from 'drizzle-orm';
import { getDb } from '../src/infra/db';
import { retentionCutoff, retentionPredicate } from '../src/modules/privacy/retention';

async function main() {
    const tenant = process.env.LGPD_TENANT_ID ?? '';
    const cutoff = retentionCutoff(process.env.LGPD_UNCONSENTED_RETENTION_DAYS ?? '30');
    const predicate = retentionPredicate(tenant, cutoff);
    const db = await getDb();
    const { report } = planTransition(tenant, await readPhoneSnapshot(tenant));
    if (report.conflicts || report.unrecoverable || report.pending) throw new Error("UNRESOLVED_TRANSITION");
    if (process.argv.includes('--apply')) {
        const [result] = await db.execute(sql`DELETE m FROM messages m WHERE ${predicate}`);
        console.log({ deleted: result.affectedRows });
    } else {
        const [rows] = await db.execute(sql`SELECT COUNT(*) AS eligible FROM messages m WHERE ${predicate}`);
        console.log(rows);
    }
}

main().then(() => process.exit(0)).catch(() => {
    console.error('Retention aborted');
    process.exit(1);
});
