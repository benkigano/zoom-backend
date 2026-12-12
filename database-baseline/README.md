# DBR-01 - Historical Migration Baseline Recovery

## Status

Local technical implementation and functional acceptance completed.
Final consolidated Copilot validation passed. Director acceptance ratified under DBR-01.7-R, with all seven provisions accepted. ID43.1 controlled local integration and local application acceptance are Director-accepted.
No production or staging deployment is authorized by this document.

## Purpose

Provide a reproducible PostgreSQL baseline without rewriting the 26
original migrations or replaying their incomplete historical sequence
against a newly initialized database.

Accepted application revision: 2c45f72968cd0c8a2929a36ec4547b7e3c9df125

Portable baseline: 20261210000000_pr18_portable_baseline

Portable baseline SHA-256: 9d30e7f948a60ae687e5a964540c91a6bc9c01b8b890255d4ba7ec3fbf26321a

## Migration pathways

Existing operational databases retain their original migration ledger
and canonical prisma/migrations deployment pathway.

New portable databases use the verified portable baseline followed
by the same approved forward migrations.

Never insert the portable baseline into the canonical legacy migration
directory. Never rewrite operational migration history to adopt it.

The portable execution utility does not authorize operational deployment.

## Historical integrity

All 26 original migration names and checksums were independently
verified against the accepted Git revision and production evidence.
The historical manifest has a separate pinned SHA-256 digest:

bc4bf08167d2910e4141b1d032dc8ed579452417513bb5ce01ad1154682d0200

Historical migrations remain unchanged and are excluded from portable
execution. The utility recognizes their accepted line-ending forms.

## Preserved database behavior

The baseline preserves all 21 application tables, 13 ordered enums,
103 application indexes and 185 application constraints.

RecordingStatus.PUBLISHED and the production ordering of
CourtStudyRequestStatus and CourtStudyHostMode are retained.

The SQL-only MembershipEnrollment_one_active_per_email_plan partial
unique index must remain intact.

Do not remove these features merely because the Prisma schema cannot
fully express the accepted database state.

## Local prerequisites

- Windows PowerShell and Node.js.
- Prisma CLI 6.19.0 in the designated local ID43 dependencies.
- Isolated PostgreSQL 18.7 cluster at 127.0.0.1:55443.
- Local id43_test credential stored outside Git.
- Correct isolated cluster data directory.
- Explicit Director authorization for database execution.

Do not print, commit or transmit database credentials.

## Prepare portable workspace without connecting to a database

From the repository root:

    node database-baseline/prepare-portable.mjs

The utility validates source integrity and materializes the baseline
and approved forward SQL in a temporary workspace.

Preparation is not authorization to apply migrations.

## Guarded local deployment

The integrated ID43.1 utility accepts only dbr01_test_b.
Database dbr01_test_a is rejected during parameter validation, before any script execution or database connection.
Preserve database A as the baseline-only reference.
The original DBR-01 reference utility remains unchanged.
Any execution against database B requires separate Director authorization.
It verifies database name, user, address, port and data directory.
It requires an empty database or a compatible portable ledger.
It rejects unexpected schemas, objects, extensions and unresolved history.

The utility serializes competing local invocations with a named mutex,
revalidates the destination immediately before Prisma execution, and
verifies the resulting migration ledger.

Environment variables are restored on normal and exceptional exits.

The mutex is local to its Windows session and does not exclude other
database clients. Destination checks and Prisma execution remain separate
connections. Do not execute while another client is changing the cluster
or target schema.

## Future migration development

1. Obtain Director authorization for the proposed schema change.
2. Start from the accepted portable baseline and previously approved
   forward migrations in an isolated development environment.
3. Do not run migration generation against production, staging or
   the incomplete canonical legacy migration replay sequence.
4. Use an isolated disposable development database and, when required,
   an independently isolated shadow database. Verify both destinations.
5. Reconcile the generation schema with the accepted database state.
   Do not allow generation to remove RecordingStatus.PUBLISHED, reorder
   preserved enums or remove the SQL-only membership partial index.
6. Review generated SQL for data loss, unrelated changes and drift.
   Where generation proposes unrelated reconciliation, stop and obtain
   explicit approval rather than silently accepting it.
7. Store the reviewed future migration once in prisma/migrations.
   Its timestamp must be later than the portable baseline and unique.
   Use canonical UTF-8 LF SQL without a BOM.
8. Register its exact name and raw SHA-256 checksum in
   database-baseline/forward-migrations.json as part of the same
   reviewed change. Do not regenerate the inventory to bypass a failure.
9. Run portable preparation and verify identical canonical and
   prepared migration bytes. Test against a compatible portable database.
10. Separately validate the intended operational upgrade pathway
    before authorizing any production or staging deployment.

The exact migration generation command must be selected and reviewed
for the specific approved change and installed Prisma version.
Do not use a generic migrate dev invocation against legacy history.

Future migration inventory approval depends on controlled Git review.
It is not an independent signature against coordinated source tampering.

## Failure handling

On any checksum, destination, history or migration error:

- Stop execution and preserve the terminal output.
- Preserve the target database, migration ledger and temporary workspace.
- Escalate to the Director and Navigator for bounded investigation.
- Do not reset, drop, repair, resolve or retry a failed migration
  without separate authorization.

A failed migration may leave partially applied database objects.
The guarded utility deliberately preserves this evidence.

## Acceptance evidence

| Test category | Result |
| --- | --- |
| Historical migration checksums | 26/26 |
| Independent baseline reconstructions | 2/2 |
| Structural equivalence | 598/598 |
| Membership safeguard assertions | 7/7 |
| Migration integrity acceptance | 14/14 |
| Database execution safeguards | 11/11 |
| ID43 forward migration | Passed |

Structural equivalence covers 297 columns, 13 ordered enums,
103 index definitions and 185 constraint definitions.

The database safeguards include non-public object rejection, incompatible
and incomplete histories, incorrect destinations, concurrent execution,
successful initialization, compatible re-execution, partial failure
preservation, retry rejection and environment restoration.

These results are local acceptance evidence, not proof of operational
deployment readiness.

## Protected evidence

- id43_test: original legacy replay failure.
- dbr01_test_a: accepted PR18 reference database.
- dbr01_test_b: baseline plus the ID43 migration.
- dbr01_neg_*: disposable negative-path acceptance databases.

The original DBR-01 reference branch retains its empty forward inventory.
The integrated ID43.1 branch registers one approved forward migration:
20261211022238_add_court_personal_identity.
Registration does not authorize database execution.
Preserve dbr01_test_a as the baseline-only reference database.
Do not execute the baseline-only inventory against dbr01_test_b.

No acceptance database should be removed without separate authorization.

## Deferred scope

- DBR-02: Recording publication enum reconciliation.
- DBR-03: Wix CMS and PostgreSQL institutional authority.
- DBR-04: Recording distribution authorization.

ID43.1 local application acceptance is complete. Actual Wix assertion issuance,
frontend integration, historical ownership association, administrative deletion,
mandatory profile-first activation, operational releases and all deferred issues
remain subject to their separate approval gates.

## Final approval

DBR-01.6-R(e): Final consolidated Copilot validation PASS.

DBR-01.7-R: Director acceptance ratified, 7/7 provisions.

DBR-01.8: Cumulative closure documented in Revision 1.74.

DBR-R01, DBR-R02 and DBR-R05: RESOLVED.
DBR-R03 and DBR-R04: ACCEPTABLE MITIGATION within local scope.

ID43.1-DBR-I(a): Controlled local integration authorized.
ID43.1-DBR-I(d.2): Forward migration registered.
ID43.1-DBR-I(g.3): Final independent corrective integration audit PASS.
ID43.1-DBR-I(h)-R: Director integration acceptance ratified, 8/8 provisions.
ID43.1-DBR-I(i): Cumulative closure documented in Revision 1.75.
FG-A.3.7-T5(d)-R: Director local application acceptance ratified on
December 11, 2026 Pacific, 12/12 provisions; 94 architectural principles
preserved and 21/21 criteria accepted within their defined local scope.
T1-T5 and COMP-01-B are closed. Cumulative closure: Revision 1.76.
Criterion 15 is supported by source/schema inspection, not a separate
runtime historical ownership test. Criterion 21 candidate-source inspection
passed; the actual staged-source/commit security gate remains outstanding.
Original T2 execution was 8/9, not 9/9; original failure and supplementary
diagnostic evidence are retained. COMP-01-B 7/7 unit and 5/5 live probes,
T3 15/15 HTTP groups and T4 173/173 regressions are accepted in local scope.
Final independent T5 audit: PASS. No operational release is implied.
FG-A.3.8(b): 20 candidate paths, 12 historical hash matches and 8 newly
captured hashes; no staged changes.
FG-A.3.8(c.1): secure local pre-commit recovery archive verified (20/20
source hashes, 23/23 entries, 4/4 diagnostic harnesses); formally accepted
under FG-A.3.8(d)-R. Archive requires the recorded PR18 parent revision
for full reconstruction. Git staging, commit and remote actions remain
separately authorized.
No database execution or operational release is authorized.
