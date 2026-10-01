/** Private offline SQL reader for the pinned native server's closed snapshot.
 * @electric-sql/pglite@0.3.14 is an independent PostgreSQL17 reader, not an
 * alteration of the native engine. Python verifies its package before this runs.
 */

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const [tarPath, packageRoot, output, controlFlag] = process.argv.slice(2);
if (!tarPath || !packageRoot || !output)
  throw new Error('private snapshot, verified package and output required');
const { PGlite } = await import(pathToFileURL(packageRoot + '/dist/index.js'));
const { vector } = await import(pathToFileURL(packageRoot + '/dist/vector/index.js'));
const db = await PGlite.create({
  loadDataDir: new Blob([await readFile(tarPath)]),
  extensions: { vector },
});
const quote = (x) => '"' + x.replaceAll('"', '""') + '"';
// The ONLY excluded field is the native authentication last-request timestamp.
// Preserve all other auth/config/operational tables and every learned value.
const exclusions = { 'public.apikey': ['last_request'] };
async function capture() {
  const tables = await db.query(
    "SELECT table_schema,table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE' ORDER BY table_schema,table_name",
  );
  const raw = {},
    canonical = {};
  for (const { table_schema: s, table_name: t } of tables.rows) {
    const name = s + '.' + t;
    raw[name] = (
      await db.query(`SELECT row_to_json(t)::text AS row FROM ${quote(s)}.${quote(t)} t`)
    ).rows
      .map((x) => x.row)
      .sort();
    // Canonicalization occurs inside PostgreSQL JSONB, preserving full numeric
    // values rather than round-tripping int64 through JavaScript Number.
    const omitted = exclusions[name] || [];
    const expression = omitted.reduce((expr, field) => `${expr} - '${field}'`, 'to_jsonb(t)');
    canonical[name] = (
      await db.query(`SELECT (${expression})::text AS row FROM ${quote(s)}.${quote(t)} t`)
    ).rows
      .map((x) => x.row)
      .sort();
  }
  const schema = (
    await db.query(
      "SELECT table_schema,table_name,column_name,data_type,udt_name,is_nullable,column_default FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema,table_name,ordinal_position",
    )
  ).rows;
  const indexes = (
    await db.query(
      "SELECT schemaname,tablename,indexname,indexdef FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY schemaname,tablename,indexname",
    )
  ).rows;
  const constraints = (
    await db.query(
      "SELECT n.nspname AS schema,c.conname,pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c JOIN pg_namespace n ON c.connamespace=n.oid WHERE n.nspname NOT IN ('pg_catalog','information_schema') ORDER BY n.nspname,c.conname",
    )
  ).rows;
  const serialized = JSON.stringify({ schema, indexes, constraints, tables: canonical });
  return {
    raw,
    canonical,
    schema,
    indexes,
    constraints,
    fingerprint: createHash('sha256').update(serialized).digest('hex'),
  };
}
try {
  const captured = await capture();
  const vectorChecks = {};
  for (const [table, field] of [
    ['chunk', 'embedding'],
    ['memory_entry', 'memory_embedding'],
  ]) {
    vectorChecks['public.' + table + '.' + field] = (
      await db.query(
        `SELECT count(*)::int AS vectors, min(vector_dims(${quote(field)}))::int AS min_dimensions, max(vector_dims(${quote(field)}))::int AS max_dimensions FROM ${quote(table)} WHERE ${quote(field)} IS NOT NULL`,
      )
    ).rows[0];
  }
  let negativeControl = null;
  if (controlFlag === '--negative-vector-control') {
    const row = (
      await db.query(
        'SELECT id,memory_embedding::text AS embedding FROM memory_entry WHERE memory_embedding IS NOT NULL LIMIT 1',
      )
    ).rows[0];
    if (!row) throw new Error('negative control requires a real learned vector');
    const values = JSON.parse(row.embedding);
    values[0] += 0.01;
    await db.query('UPDATE memory_entry SET memory_embedding=$1::vector WHERE id=$2', [
      JSON.stringify(values),
      row.id,
    ]);
    const mutated = await capture();
    negativeControl = {
      performed_on_private_in_memory_reader_only: true,
      vector_change_detected: captured.fingerprint !== mutated.fingerprint,
    };
    if (!negativeControl.vector_change_detected)
      throw new Error('fingerprint failed to detect real vector mutation');
  }
  await writeFile(output, JSON.stringify(captured), { mode: 0o600 });
  console.log(
    JSON.stringify({
      fingerprint: captured.fingerprint,
      table_rows: Object.fromEntries(Object.entries(captured.raw).map(([k, v]) => [k, v.length])),
      vector_checks: vectorChecks,
      exclusions,
      negative_control: negativeControl,
    }),
  );
} finally {
  await db.close();
}
