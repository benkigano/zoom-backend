import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const BASELINE =
  "20261210000000_pr18_portable_baseline";

const REVISION =
  "2c45f72968cd0c8a2929a36ec4547b7e3c9df125";

const BASELINE_HASH =
  "9d30e7f948a60ae687e5a964540c91a6bc9c01b8b890255d4ba7ec3fbf26321a";

const baseDir = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(baseDir);
const canonicalDir = path.join(repo, "prisma", "migrations");

const hash = bytes =>
  createHash("sha256").update(bytes).digest("hex");

const lf = bytes =>
  Buffer.from(
    bytes.toString("utf8").replace(/\r\n/g, "\n"),
    "utf8"
  );

function stop(message) {
  throw new Error(`STOP: ${message}`);
}

function readRegularFile(filename) {
  if (!fs.lstatSync(filename).isFile()) {
    stop(`Not a regular file: ${filename}`);
  }

  return fs.readFileSync(filename);
}

function matchesHistoricalHash(bytes, expected) {
  const normalized = lf(bytes);

  const windows = Buffer.from(
    normalized.toString("utf8").replace(/\n/g, "\r\n"),
    "utf8"
  );

  return [bytes, normalized, windows]
    .some(candidate => hash(candidate) === expected);
}

const LEGACY_MANIFEST_HASH = "bc4bf08167d2910e4141b1d032dc8ed579452417513bb5ce01ad1154682d0200";

const legacyBytes = lf(readRegularFile(
  path.join(baseDir, "legacy-migrations.json")
));

if (hash(legacyBytes) !== LEGACY_MANIFEST_HASH) {
  stop("Historical manifest integrity mismatch.");
}

const manifest = JSON.parse(legacyBytes.toString("utf8"));

if (
  manifest.applicationRevision !== REVISION ||
  manifest.portableBaseline !== BASELINE ||
  manifest.historicalMigrationCount !== 26 ||
  !Array.isArray(manifest.migrations) ||
  manifest.migrations.length !== 26
) {
  stop("Invalid historical migration manifest.");
}

const historical = new Map();

for (const migration of manifest.migrations) {
  if (
    !/^\d{8,14}_[A-Za-z0-9_]+$/.test(migration.name) ||
    !/^[a-f0-9]{64}$/.test(migration.sha256) ||
    historical.has(migration.name)
  ) {
    stop("Invalid or duplicate historical migration entry.");
  }

  historical.set(migration.name, migration.sha256);
}

const portableSql = lf(
  readRegularFile(
    path.join(baseDir, BASELINE, "migration.sql")
  )
);

if (hash(portableSql) !== BASELINE_HASH) {
  stop("Portable baseline checksum mismatch.");
}

const approvedForward = JSON.parse(
  readRegularFile(
    path.join(baseDir, "forward-migrations.json")
  ).toString("utf8")
);

if (
  approvedForward.portableBaseline !== BASELINE ||
  !Array.isArray(approvedForward.migrations)
) {
  stop("Invalid approved forward inventory.");
}

const approved = new Map();

for (const item of approvedForward.migrations) {
  if (
    !item ||
    !/^\d{14}_[A-Za-z0-9_]+$/.test(item.name) ||
    !/^[a-f0-9]{64}$/.test(item.sha256) ||
    item.name.slice(0, 14) <= BASELINE.slice(0, 14) ||
    historical.has(item.name) ||
    approved.has(item.name)
  ) {
    stop("Invalid approved forward migration entry.");
  }
  approved.set(item.name, item.sha256);
}

const forward = [];
const historicalFound = new Set();
const timestamps = new Set();

for (const entry of fs.readdirSync(
  canonicalDir,
  { withFileTypes: true }
)) {
  if (
    entry.name === "migration_lock.toml" &&
    entry.isFile()
  ) {
    continue;
  }

  if (!entry.isDirectory()) {
    stop(`Unexpected migration directory entry: ${entry.name}`);
  }

  const directory = path.join(canonicalDir, entry.name);
  const children = fs.readdirSync(directory);

  if (
    children.length !== 1 ||
    children[0] !== "migration.sql"
  ) {
    stop(`Unexpected migration contents: ${entry.name}`);
  }

  const bytes = readRegularFile(
    path.join(directory, "migration.sql")
  );

  if (historical.has(entry.name)) {
    if (!matchesHistoricalHash(
      bytes,
      historical.get(entry.name)
    )) {
      stop(`Historical migration altered: ${entry.name}`);
    }

    historicalFound.add(entry.name);
    continue;
  }

  const nameMatch = entry.name.match(
    /^(\d{14})_[A-Za-z0-9_]+$/
  );

  if (
    !nameMatch ||
    nameMatch[1] <= BASELINE.slice(0, 14) ||
    timestamps.has(nameMatch[1])
  ) {
    stop(
      `Unclassified or incorrectly ordered migration: ${entry.name}`
    );
  }

  timestamps.add(nameMatch[1]);

  const sql = lf(bytes);

  if (
    sql.length === 0 ||
    sql.toString("utf8").trim().length === 0 ||
    sql.subarray(0, 3).equals(
      Buffer.from([0xef, 0xbb, 0xbf])
    )
  ) {
    stop(`Invalid forward migration SQL: ${entry.name}`);
  }

  if (!bytes.equals(sql) || bytes.includes(13)) {
    stop(`Forward SQL must use canonical UTF-8 LF bytes: ${entry.name}`);
  }

  if (!approved.has(entry.name)) {
    stop(`Unapproved forward migration: ${entry.name}`);
  }

  if (hash(bytes) !== approved.get(entry.name)) {
    stop(`Approved forward migration checksum mismatch: ${entry.name}`);
  }

  forward.push({
    name: entry.name,
    bytes: sql,
    sha256: hash(sql)
  });
}

if (historicalFound.size !== historical.size) {
  stop("Historical migration history is incomplete.");
}

if (forward.length !== approved.size) {
  stop("Approved forward migration inventory is incomplete.");
}

forward.sort((a, b) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0
);

const schema = lf(
  readRegularFile(
    path.join(repo, "prisma", "schema.prisma")
  )
);

const datasource = schema.toString("utf8").match(
  /datasource\s+\w+\s*\{([^}]+)\}/
);

if (
  !datasource ||
  !/^\s*provider\s*=\s*"postgresql"\s*$/m.test(
    datasource[1]
  )
) {
  stop("PostgreSQL datasource could not be established.");
}

const canonicalLockPath = path.join(
  canonicalDir,
  "migration_lock.toml"
);

let lock;

if (fs.existsSync(canonicalLockPath)) {
  lock = lf(readRegularFile(canonicalLockPath));

  console.log("Canonical migration lock reused.");
} else {
  lock = Buffer.from(
    '# Generated for the portable migration workspace.\n' +
    'provider = "postgresql"\n',
    "utf8"
  );

  console.log(
    "PostgreSQL migration lock generated for portable workspace only."
  );
}

if (
  !/^provider\s*=\s*"postgresql"\s*$/m.test(
    lock.toString("utf8")
  )
) {
  stop("Unexpected Prisma database provider.");
}

// All input checks are completed before materialization.
// No database connection or migration execution occurs.

const output = fs.mkdtempSync(
  path.join(os.tmpdir(), "coc-portable-prisma-")
);

const outputMigrations = path.join(output, "migrations");

fs.mkdirSync(outputMigrations);

fs.writeFileSync(
  path.join(output, "schema.prisma"),
  schema,
  { flag: "wx" }
);

fs.writeFileSync(
  path.join(outputMigrations, "migration_lock.toml"),
  lock,
  { flag: "wx" }
);

function materialize(name, bytes, expected) {
  const directory = path.join(outputMigrations, name);

  fs.mkdirSync(directory);

  const filename = path.join(directory, "migration.sql");

  fs.writeFileSync(
    filename,
    bytes,
    { flag: "wx" }
  );

  if (hash(readRegularFile(filename)) !== expected) {
    stop(`Materialized migration checksum mismatch: ${name}`);
  }
}

materialize(BASELINE, portableSql, BASELINE_HASH);

for (const migration of forward) {
  materialize(
    migration.name,
    migration.bytes,
    migration.sha256
  );
}

const prepared = {
  pathway: "PORTABLE",
  applicationRevision: REVISION,
  schemaSha256: hash(schema),
  historicalMigrationsExcluded: historicalFound.size,
  migrations: [
    {
      name: BASELINE,
      sha256: BASELINE_HASH
    },
    ...forward.map(({ name, sha256 }) => ({
      name,
      sha256
    }))
  ]
};

fs.writeFileSync(
  path.join(output, "prepared-manifest.json"),
  JSON.stringify(prepared, null, 2) + "\n",
  { flag: "wx" }
);

console.log("\n===== PORTABLE MIGRATION PREPARATION =====");
console.log("Historical migrations verified:", historicalFound.size);
console.log("Historical migrations excluded:", historicalFound.size);
console.log("Portable baseline included: 1");
console.log("Forward migrations included:", forward.length);

for (const migration of prepared.migrations) {
  console.log(migration.name, migration.sha256);
}

console.log("\nPrepared workspace:", output);
console.log("Prepared schema:", path.join(output, "schema.prisma"));

console.log("\nNO DATABASE CONNECTION MADE");
console.log("PORTABLE MIGRATION PREPARATION PASSED");
