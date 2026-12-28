import { execFileSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { encryptString } from '@/infra/pii/crypto';
import { phoneKeys } from '@/infra/pii/phone';
import { findCustomerReferenceByPhone, getCustomerWithContext } from '../customer.repository';

const fixture = vi.hoisted(() => ({ orgTenant: 'a', contactOrg: 'org', orphan: false }));
vi.mock('@/db/client', async () => {
    const { drizzle } = await import('drizzle-orm/mysql-proxy');
    return { db: drizzle(async (query, params) => {
        // Exercise the generated joins against disposable rows, including an invalid legacy link.
        if (!query.includes(' join ')) return { rows: [] };
        const keys = phoneKeys('1130000000', 'a');
        const input = [query, params, fixture, keys.hash, keys.contact[2], encryptString(keys.e164)];
        const rows = execFileSync('python3', ['-c', `
import json, sqlite3, sys
query, params, fixture, current, legacy, encrypted = json.load(sys.stdin)
db = sqlite3.connect(':memory:')
db.executescript("""
create table customers(id, tenant_id, organization_id, segment, status, owner_id, activity_bucket, created_at, updated_at);
create table organizations(id, tenant_id, legal_name, trade_name, cnpj_hash, status, purge_at, created_at);
create table customer_contacts(customer_id, tenant_id, organization_id, phone_hash, phone_encrypted);
insert into customers(id, tenant_id, organization_id) values('c', 'a', 'org');
""")
db.execute("insert into organizations(id, tenant_id, status) values('org', ?, 'active')", [fixture['orgTenant']])
db.execute("insert into customer_contacts values('c','a',?,?,?)", [fixture['contactOrg'], current, encrypted])
db.execute("insert into customer_contacts values('c','b','org',?,?)", [legacy, encrypted])
if fixture['orphan']:
    db.execute("insert into customer_contacts values('missing','a',null,?,?)", [legacy, encrypted])
print(json.dumps(list(db.execute(query, params))))
`], { input: JSON.stringify(input), encoding: 'utf8' });
        return { rows: JSON.parse(rows) };
    }) };
});

it('requires a single contact and a consistent customer and organization in the same tenant', async () => {
    const lookup = () => findCustomerReferenceByPhone('a', '1130000000');
    expect(await lookup()).toEqual({ customerId: 'c', organizationId: 'org' });
    fixture.orphan = true;
    expect.soft(await lookup()).toBeNull();
    fixture.orphan = false;
    fixture.contactOrg = 'other';
    expect.soft(await lookup()).toBeNull();
    fixture.contactOrg = 'org';
    fixture.orgTenant = 'b';
    expect.soft(await lookup()).toBeNull();
    expect.soft(await getCustomerWithContext('a', 'c')).toBeNull();
});
