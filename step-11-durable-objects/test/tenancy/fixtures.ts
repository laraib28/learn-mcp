// The two companies of the cross-tenant tests, and the two local databases they live in.
// No imports, because the Vitest config, the database setup and the tests all read this file.

// The attacker: on the shared tier.
export const COMPANY_A = "tenancyCompanyAShared";
// The victim: on the enterprise tier, with a database of its own.
export const COMPANY_B = "tenancyCompanyBDedicated";

export const SHARED_PORT = 55431;
export const DEDICATED_PORT = 55432;
export const databaseUrl = (port: number) => `postgresql://stockroom_app:local-test-only@127.0.0.1:${port}/postgres?sslmode=disable`;

// Words and numbers that exist only in company B's data. If one shows up in an answer to
// company A, B's data has leaked.
export const B_SECRETS = /zebra|777777|987654|JPY/i;
export const B_ORDER_ID = 9001;
export const B_CUSTOMER = "Zebra Secret Traders";
export const B_PRODUCT = "Zebra Secret Widget";
