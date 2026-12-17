param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("dbr01_test_b")]
    [string]$Database
)

$ErrorActionPreference = "Stop"

# Serialize local utility invocations for the same database.
$mutexName = "Local\CourtOfCompassion-DBR01-$Database"
$executionMutex = [System.Threading.Mutex]::new(
    $false,
    $mutexName
)
$mutexAcquired = $false

try {
    try {
        $mutexAcquired = $executionMutex.WaitOne(0)
    }
    catch [System.Threading.AbandonedMutexException] {
        $mutexAcquired = $true
        throw "STOP: Previous execution was abandoned. Investigate before retrying."
    }

    if (-not $mutexAcquired) {
        throw "STOP: Another local migration execution is active for this database."
    }

    Write-Output "LOCAL EXECUTION MUTEX ACQUIRED"


$repo = Split-Path $PSScriptRoot -Parent
$root = Split-Path $repo -Parent

$testRoot = Join-Path $env:LOCALAPPDATA "CourtOfCompassion-ID43-TestDB-v2"
$dataDir = Join-Path $testRoot "data"
$passwordFile = Join-Path $testRoot "test-password.txt"

$psql = Join-Path $root "tools\postgresql-18.7\pgsql\bin\psql.exe"

$prismaRoot = Join-Path $root "zoom-backend-id43\node_modules"
$prisma = Join-Path $prismaRoot ".bin\prisma.cmd"

$prepare = Join-Path $PSScriptRoot "prepare-portable.mjs"

foreach ($file in @(
    $psql,
    $prisma,
    $passwordFile,
    $prepare,
    (Join-Path $dataDir "PG_VERSION")
)) {
    if (-not (Test-Path $file -PathType Leaf)) {
        throw "STOP: Required local resource missing."
    }
}

$package = Get-Content `
    (Join-Path $prismaRoot "prisma\package.json") `
    -Raw | ConvertFrom-Json

if ($package.version -ne "6.19.0") {
    throw "STOP: Unexpected Prisma CLI version."
}

$password = [System.IO.File]::ReadAllText($passwordFile).Trim()

if ($password -notmatch '^[a-fA-F0-9]{64}$') {
    throw "STOP: Invalid local test credential."
}

$previousDatabaseUrl = $env:DATABASE_URL
$previousPassword = $env:PGPASSWORD
$previousOptions = $env:PGOPTIONS
$previousService = $env:PGSERVICE

Push-Location $repo

try {
    Write-Output "`n===== PREPARE VERIFIED MIGRATION WORKSPACE ====="

    $preparedOutput = @(node $prepare)

    if ($LASTEXITCODE -ne 0) {
        throw "STOP: Portable workspace preparation failed."
    }

    $preparedOutput | Write-Output

    $workspaceLines = @(
        $preparedOutput |
            Where-Object { $_ -like "Prepared workspace: *" }
    )

    if ($workspaceLines.Count -ne 1) {
        throw "STOP: Prepared workspace is ambiguous."
    }

    $workspace = $workspaceLines[0].Substring(
        "Prepared workspace: ".Length
    ).Trim()

    $schema = Join-Path $workspace "schema.prisma"

    $manifest = Get-Content `
        (Join-Path $workspace "prepared-manifest.json") `
        -Raw | ConvertFrom-Json

    if ($manifest.pathway -ne "PORTABLE" -or
        $manifest.historicalMigrationsExcluded -ne 26 -or
        $manifest.migrations.Count -lt 1) {
        throw "STOP: Unexpected prepared migration manifest."
    }

    if ($manifest.migrations[0].name -ne
        "20261210000000_pr18_portable_baseline") {
        throw "STOP: Unexpected portable baseline."
    }

    if ((Get-FileHash $schema -Algorithm SHA256).Hash -ne
        $manifest.schemaSha256) {
        throw "STOP: Prepared schema checksum mismatch."
    }

    $schemaSource = [System.IO.File]::ReadAllText($schema)

    $datasources = [regex]::Matches(
        $schemaSource,
        '(?s)\bdatasource\s+\w+\s*\{([^}]+)\}'
    )

    if ($datasources.Count -ne 1 -or
        $datasources[0].Groups[1].Value -cnotmatch
        '^\s*provider\s*=\s*"postgresql"\s+url\s*=\s*env\("DATABASE_URL"\)\s*$') {
        throw "STOP: Unexpected Prisma datasource configuration."
    }

    foreach ($migration in $manifest.migrations) {
        if ($migration.name -notmatch '^\d{14}_[A-Za-z0-9_]+$') {
            throw "STOP: Invalid migration name."
        }

        $file = Join-Path $workspace `
            "migrations\$($migration.name)\migration.sql"

        if ((Get-FileHash $file -Algorithm SHA256).Hash -ne
            $migration.sha256) {
            throw "STOP: Prepared migration checksum mismatch."
        }
    }

    $env:PGPASSWORD = $password
    $env:PGOPTIONS = "-c default_transaction_read_only=on -c statement_timeout=30000"
    $env:PGSERVICE = $null

    $connection = "host=127.0.0.1 hostaddr=127.0.0.1 port=55443 dbname=$Database user=id43_test sslmode=disable connect_timeout=5"

    function Invoke-ReadOnlyQuery {
        param([string]$Sql)

        $result = @(
            & $psql -X -w `
                -d $connection `
                -v ON_ERROR_STOP=1 `
                -A -t `
                -c $Sql
        )

        if ($LASTEXITCODE -ne 0) {
            throw "STOP: Database verification query failed."
        }

        return $result
    }

    Write-Output "`n===== VERIFY LOCAL DATABASE DESTINATION ====="

    $actualData = Invoke-ReadOnlyQuery "SHOW data_directory;"

    if ($actualData.Trim().Replace("/", "\") -ne
        $dataDir.Replace("/", "\")) {
        throw "STOP: Unexpected database cluster."
    }

    $identity = Invoke-ReadOnlyQuery `
        "SELECT current_database(), current_user, inet_server_addr(), inet_server_port();"

    if ($identity -ne "$Database|id43_test|127.0.0.1|55443") {
        throw "STOP: Incorrect database destination."
    }

    if ((Invoke-ReadOnlyQuery "SHOW transaction_read_only;") -ne "on") {
        throw "STOP: Read-only preflight not established."
    }

    Write-Output "Verified local destination: $identity"

    Write-Output "`n===== CLASSIFY DATABASE MIGRATION HISTORY ====="

    $hasHistory = Invoke-ReadOnlyQuery `
        "SELECT to_regclass('public._prisma_migrations') IS NOT NULL;"

    if ($hasHistory -eq "f") {

        $objects = Invoke-ReadOnlyQuery `
            "SELECT (SELECT COUNT(*) FROM pg_namespace  WHERE nspname NOT IN  ('public','pg_catalog','information_schema','pg_toast')) + (SELECT COUNT(*) FROM pg_class c  JOIN pg_namespace n ON n.oid=c.relnamespace  WHERE n.nspname='public') + (SELECT COUNT(*) FROM pg_type t  JOIN pg_namespace n ON n.oid=t.typnamespace  WHERE n.nspname='public') + (SELECT COUNT(*) FROM pg_proc p  JOIN pg_namespace n ON n.oid=p.pronamespace  WHERE n.nspname='public') + (SELECT COUNT(*) FROM pg_depend d  JOIN pg_namespace n ON n.oid=d.refobjid  WHERE d.refclassid='pg_namespace'::regclass  AND n.nspname='public') + (SELECT COUNT(*) FROM pg_extension  WHERE extname <> 'plpgsql');"

        if ($objects -ne "0") {
            throw "STOP: Database is not empty: existing schemas, objects or extensions without portable migration history."
        }

        Write-Output "PATHWAY: EMPTY PORTABLE DATABASE"
    }
    elseif ($hasHistory -eq "t") {

        $invalid = Invoke-ReadOnlyQuery `
            "SELECT COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL;"

        if ($invalid -ne "0") {
            throw "STOP: Unresolved migration records exist."
        }

        $applied = @(
            Invoke-ReadOnlyQuery `
                "SELECT migration_name || '|' || checksum FROM public._prisma_migrations ORDER BY started_at, migration_name;"
        )

        if ($applied.Count -lt 1 -or
            $applied.Count -gt $manifest.migrations.Count) {
            throw "STOP: Incompatible migration history."
        }

        for ($i = 0; $i -lt $applied.Count; $i++) {

            $expected = "$($manifest.migrations[$i].name)|$($manifest.migrations[$i].sha256)"

            if ($applied[$i] -cne $expected) {
                throw "STOP: Existing migration history is incompatible."
            }
        }

        Write-Output "PATHWAY: COMPATIBLE PORTABLE MIGRATION HISTORY"
        Write-Output "Previously applied migrations: $($applied.Count)"
    }
    else {
        throw "STOP: Migration history could not be classified."
    }

    Write-Output "`n===== REVALIDATE DESTINATION BEFORE EXECUTION ====="

    $finalIdentity = Invoke-ReadOnlyQuery `
        "SELECT current_database(), current_user, inet_server_addr(), inet_server_port();" 

    if ($finalIdentity -ne "$Database|id43_test|127.0.0.1|55443") {
        throw "STOP: Database destination changed after preflight."
    }

    $finalData = Invoke-ReadOnlyQuery "SHOW data_directory;"

    if ($finalData.Trim().Replace("/", "\") -ne
        $dataDir.Replace("/", "\")) {
        throw "STOP: Database cluster changed after preflight."
    }

    if ((Invoke-ReadOnlyQuery "SHOW transaction_read_only;") -ne "on") {
        throw "STOP: Read-only destination revalidation failed."
    }

    Write-Output "Immediate destination revalidation: VERIFIED"

    # Only the explicitly verified local destination is used.
    $env:DATABASE_URL = "postgresql://id43_test:${password}@127.0.0.1:55443/${Database}?schema=public&sslmode=disable"

    $env:PGOPTIONS = $null

    Write-Output "`n===== EXECUTE PORTABLE MIGRATIONS ====="

    Push-Location $workspace

    try {
        & $prisma migrate deploy --schema $schema

        if ($LASTEXITCODE -ne 0) {
            throw "STOP: Migration failed. Preserve database for investigation."
        }

        Write-Output "`n===== VERIFY PRISMA MIGRATION STATUS ====="

        & $prisma migrate status --schema $schema

        if ($LASTEXITCODE -ne 0) {
            throw "STOP: Migration status verification failed."
        }
    }
    finally {
        Pop-Location
    }

    $env:PGOPTIONS = "-c default_transaction_read_only=on -c statement_timeout=30000"

    Write-Output "`n===== VERIFY COMPLETE MIGRATION LEDGER ====="

    $invalid = Invoke-ReadOnlyQuery `
        "SELECT COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL;"

    if ($invalid -ne "0") {
        throw "STOP: Unresolved migration records found."
    }

    $applied = @(
        Invoke-ReadOnlyQuery `
            "SELECT migration_name || '|' || checksum FROM public._prisma_migrations ORDER BY started_at, migration_name;"
    )

    if ($applied.Count -ne $manifest.migrations.Count) {
        throw "STOP: Final migration count differs."
    }

    for ($i = 0; $i -lt $applied.Count; $i++) {

        $expected = "$($manifest.migrations[$i].name)|$($manifest.migrations[$i].sha256)"

        if ($applied[$i] -cne $expected) {
            throw "STOP: Final migration checksum mismatch."
        }

        Write-Output "VERIFIED: $($applied[$i])"
    }

    Write-Output "`nGUARDED LOCAL MIGRATION EXECUTION PASSED"
}
finally {
    $env:DATABASE_URL = $previousDatabaseUrl
    $env:PGPASSWORD = $previousPassword
    $env:PGOPTIONS = $previousOptions
    $env:PGSERVICE = $previousService

    Remove-Variable password -ErrorAction SilentlyContinue

    Pop-Location
}

}
finally {
    try {
        if ($mutexAcquired) {
            $executionMutex.ReleaseMutex()
            Write-Output "LOCAL EXECUTION MUTEX RELEASED"
        }
    }
    finally {
        $executionMutex.Dispose()
    }
}
