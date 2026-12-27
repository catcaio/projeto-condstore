import 'dotenv/config';
import { readPhoneSnapshot } from '../src/modules/privacy/phone-snapshot';
import { planTransition } from '../src/modules/privacy/phone-transition';

async function main() {
    const tenant = process.env.LGPD_TENANT_ID ?? '';
    const rows = await readPhoneSnapshot(tenant);
    console.log(planTransition(tenant, rows).report);
}

main().then(() => process.exit(0)).catch(() => {
    console.error('Phone transition simulation aborted');
    process.exit(1);
});
