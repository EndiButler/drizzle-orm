import type { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { integer, partitionBy, pgSchema, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { diff, prepareTestDatabase, push, TestDatabase } from './mocks';

let _: TestDatabase;
let db: TestDatabase['db'];
let client: TestDatabase<PGlite>['client'];

beforeAll(async () => {
	_ = await prepareTestDatabase(false);
	db = _.db;
	client = _.client;
});

afterAll(async () => {
	await _.close();
});

beforeEach(async () => {
	await _.clear();
});

test('create table partitioned by range', async () => {
	const to = {
		logs: pgTable('logs', {
			id: uuid().notNull(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
			payload: text(),
		}, (t) => [
			primaryKey({ columns: [t.id, t.createdAt] }),
			partitionBy.range(t.createdAt),
		]),
	};

	const { sqlStatements: st } = await diff({}, to, []);
	const { sqlStatements: pst } = await push({ db, to });

	const expected = [
		`CREATE TABLE "logs" (
\t"id" uuid,
\t"created_at" timestamp with time zone,
\t"payload" text,
\tCONSTRAINT "logs_pkey" PRIMARY KEY("id","created_at")
) PARTITION BY RANGE ("created_at");\n`,
	];

	expect(st).toStrictEqual(expected);
	expect(pst).toStrictEqual(expected);
});

test('partitioned parent is a real partitioned table in the database', async () => {
	const to = {
		logs: pgTable('logs', {
			id: uuid().notNull(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
		}, (t) => [
			primaryKey({ columns: [t.id, t.createdAt] }),
			partitionBy.range(t.createdAt),
		]),
	};

	await push({ db, to });

	const kind = await client.query<{ relkind: string; partkey: string }>(`
		SELECT relkind::text as relkind, pg_get_partkeydef(oid) as partkey
		FROM pg_class WHERE relname = 'logs'
	`);

	expect(kind.rows[0]!.relkind).toBe('p');
	expect(kind.rows[0]!.partkey).toBe('RANGE (created_at)');

	// a partition can be attached and rows routed into it
	await client.exec(`CREATE TABLE logs_2026_01 PARTITION OF logs
		FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');`);
	await client.exec(
		`INSERT INTO logs (id, created_at) VALUES (gen_random_uuid(), '2026-01-15T00:00:00Z');`,
	);

	const rows = await client.query<{ count: string }>(`SELECT count(*)::text FROM logs_2026_01`);
	expect(rows.rows[0]!.count).toBe('1');
});

test('list and hash strategies, composite keys', async () => {
	const to = {
		byLocale: pgTable('by_locale', {
			locale: text().notNull(),
			key: text().notNull(),
		}, (t) => [
			primaryKey({ columns: [t.locale, t.key] }),
			partitionBy.list(t.locale),
		]),
		byTenant: pgTable('by_tenant', {
			tenantId: integer('tenant_id').notNull(),
		}, (t) => [partitionBy.hash(t.tenantId)]),
		composite: pgTable('composite', {
			tenantId: integer('tenant_id').notNull(),
			createdAt: timestamp('created_at').notNull(),
		}, (t) => [partitionBy.range(t.tenantId, t.createdAt)]),
	};

	const { sqlStatements: st } = await diff({}, to, []);
	const { sqlStatements: pst } = await push({ db, to });

	const clauses = st.map((it) => it.slice(it.indexOf(') PARTITION BY') + 2, -2)).sort();

	expect(clauses).toStrictEqual([
		'PARTITION BY HASH ("tenant_id")',
		'PARTITION BY LIST ("locale")',
		'PARTITION BY RANGE ("tenant_id", "created_at")',
	]);
	expect(pst).toStrictEqual(st);
});

// KNOWN GAP: an expression key is emitted correctly, but `pg_get_partkeydef()` returns it in
// normalised form (`(created_at::date)` -> `((created_at)::date)`), so the next push is not a no-op.
// Same defect family as CHECK constraint cast normalisation - drizzle-kit has no Postgres
// expression normaliser. Note that the usual workaround does not exist here: PostgreSQL rejects
// `cannot use generated column in partition key`.
test('expression key: generate is correct, round-trip is not yet clean', async () => {
	const to = {
		expression: pgTable('expression', {
			createdAt: timestamp('created_at').notNull(),
		}, () => [partitionBy.range(sql`(created_at::date)`)]),
	};

	const { sqlStatements: st } = await diff({}, to, []);
	expect(st[0]).toContain('PARTITION BY RANGE ((created_at::date));');

	await push({ db, to, ignoreSubsequent: true });

	const stored = await client.query<{ partkey: string }>(
		`SELECT pg_get_partkeydef(oid) as partkey FROM pg_class WHERE relname = 'expression'`,
	);
	expect(stored.rows[0]!.partkey).toBe('RANGE (((created_at)::date))');
});

test('changing the partition key recreates the table', async () => {
	const from = {
		logs: pgTable('logs', {
			id: uuid().notNull(),
			createdAt: timestamp('created_at').notNull(),
		}, (t) => [partitionBy.range(t.createdAt)]),
	};
	const to = {
		logs: pgTable('logs', {
			id: uuid().notNull(),
			createdAt: timestamp('created_at').notNull(),
		}, (t) => [partitionBy.range(t.id, t.createdAt)]),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	expect(st[0]).toBe('DROP TABLE "logs";');
	expect(st[1]).toContain('PARTITION BY RANGE ("id", "created_at")');
});

test('dropping partitioning recreates the table as a plain one', async () => {
	const from = {
		logs: pgTable('logs', {
			createdAt: timestamp('created_at').notNull(),
		}, (t) => [partitionBy.range(t.createdAt)]),
	};
	const to = {
		logs: pgTable('logs', {
			createdAt: timestamp('created_at').notNull(),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	expect(st[0]).toBe('DROP TABLE "logs";');
	expect(st[1]).not.toContain('PARTITION BY');
});

test('leaf partitions are not pulled as standalone tables', async () => {
	const to = {
		logs: pgTable('logs', {
			id: uuid().notNull(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
		}, (t) => [
			primaryKey({ columns: [t.id, t.createdAt] }),
			partitionBy.range(t.createdAt),
		]),
	};

	await push({ db, to });

	// a partition created outside of drizzle, the way pg_partman or a retention job would
	await client.exec(`CREATE TABLE logs_2026_01 PARTITION OF logs
		FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');`);

	// the schema file knows nothing about it, and push must not try to drop it
	const { sqlStatements: st } = await push({ db, to });
	expect(st).toStrictEqual([]);

	const survived = await client.query<{ count: string }>(
		`SELECT count(*)::text FROM pg_class WHERE relname = 'logs_2026_01'`,
	);
	expect(survived.rows[0]!.count).toBe('1');
});

test('partitioned table in a non-public schema', async () => {
	const schema = pgSchema('audit');
	const to = {
		schema,
		logs: schema.table('logs', {
			id: uuid().notNull(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
		}, (t) => [
			primaryKey({ columns: [t.id, t.createdAt] }),
			partitionBy.range(t.createdAt),
		]),
	};

	const { sqlStatements: st } = await diff({}, to, []);
	const { sqlStatements: pst } = await push({ db, to });

	expect(st.at(-1)).toContain('PARTITION BY RANGE ("created_at")');
	expect(pst).toStrictEqual(st);
});

test('plain table is unchanged', async () => {
	const to = {
		users: pgTable('users', { id: integer().primaryKey() }),
	};

	const { sqlStatements: st } = await diff({}, to, []);
	expect(st[0]).not.toContain('PARTITION BY');
});

test('rejects a primary key that does not contain the partition key', async () => {
	const to = {
		logs: pgTable('logs', {
			id: uuid().primaryKey(),
			createdAt: timestamp('created_at').notNull(),
		}, (t) => [partitionBy.range(t.createdAt)]),
	};

	await expect(diff({}, to, [])).rejects.toThrowError();
});

test('pull regenerates the partitionBy declaration', async () => {
	const to = {
		logs: pgTable('logs', {
			id: uuid().notNull(),
			createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
		}, (t) => [
			primaryKey({ columns: [t.id, t.createdAt] }),
			partitionBy.range(t.createdAt),
		]),
	};

	await push({ db, to });

	const { fromDatabaseForDrizzle } = await import('../../src/dialects/postgres/introspect');
	const { interimToDDL } = await import('../../src/dialects/postgres/ddl');
	const { ddlToTypeScript } = await import('../../src/dialects/postgres/typescript');

	const schema = await fromDatabaseForDrizzle(db as any, () => true, () => {}, {
		schema: 'drizzle',
		table: '__drizzle_migrations',
	});
	const { ddl } = interimToDDL(schema);
	const file = ddlToTypeScript(ddl, schema.viewColumns, 'camel').file;

	expect(file).toContain('partitionBy.range(table.createdAt)');
	expect(file).toContain('partitionBy');
});
