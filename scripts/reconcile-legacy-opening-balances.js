"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const client_1 = require("@prisma/client");
function toNumber(value) {
    return Number(value);
}
async function main() {
    const prisma = new client_1.PrismaClient();
    try {
        const rows = await prisma.$queryRaw `
      SELECT
        pa.id::text AS "accountId",
        pa.tenant_id::text AS "tenantId",
        pa.name AS "accountName",
        pa.legacy_opening_balance::bigint AS "legacyOpeningBalance",
        COALESCE(SUM(
          CASE
            WHEN je.is_void = false AND je.source_type = 'OPENING_BALANCE' THEN jl.debit - jl.credit
            ELSE 0
          END
        ), 0)::bigint AS "ledgerOpeningBalance",
        (
          pa.legacy_opening_balance::bigint - COALESCE(SUM(
            CASE
              WHEN je.is_void = false AND je.source_type = 'OPENING_BALANCE' THEN jl.debit - jl.credit
              ELSE 0
            END
          ), 0)::bigint
        )::bigint AS difference
      FROM payment_accounts pa
      LEFT JOIN journal_entry_lines jl
        ON jl.payment_account_id = pa.id
      LEFT JOIN journal_entries je
        ON je.id = jl.journal_entry_id
       AND je.tenant_id = pa.tenant_id
      GROUP BY pa.id, pa.tenant_id, pa.name, pa.legacy_opening_balance
      ORDER BY pa.tenant_id ASC, pa.name ASC
    `;
        const mismatches = rows.filter((row) => row.difference !== 0n);
        console.log(`Reconciled ${rows.length} payment account(s).`);
        console.log(`Mismatches found: ${mismatches.length}`);
        if (mismatches.length > 0) {
            console.log('\nAccounts with mismatched legacy vs ledger opening balances:\n');
            for (const row of mismatches) {
                console.log([
                    `tenant=${row.tenantId}`,
                    `account=${row.accountName}`,
                    `accountId=${row.accountId}`,
                    `legacy=${toNumber(row.legacyOpeningBalance)}`,
                    `ledger=${toNumber(row.ledgerOpeningBalance)}`,
                    `difference=${toNumber(row.difference)}`,
                ].join(' | '));
            }
            process.exitCode = 1;
            return;
        }
        console.log('\nAll payment accounts match the ledger opening-balance total.');
    }
    finally {
        await prisma.$disconnect();
    }
}
main().catch((error) => {
    console.error('Reconciliation failed:', error);
    process.exit(1);
});
//# sourceMappingURL=reconcile-legacy-opening-balances.js.map