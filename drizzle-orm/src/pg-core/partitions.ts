import { entityKind } from '~/entity.ts';
import type { SQL } from '~/sql/sql.ts';
import type { PgColumn } from './columns/common.ts';
import type { PgTable } from './table.ts';

export type PgPartitionStrategy = 'range' | 'list' | 'hash';

/** A single element of a partition key: either a column reference or an arbitrary expression. */
export type PgPartitionKeyColumn = PgColumn | SQL;

export class PgPartitionByBuilder {
	static readonly [entityKind]: string = 'PgPartitionByBuilder';

	protected brand!: 'PgPartitionByBuilder';

	constructor(
		readonly strategy: PgPartitionStrategy,
		readonly columns: PgPartitionKeyColumn[],
	) {}

	/** @internal */
	build(table: PgTable): PgPartitionBy {
		return new PgPartitionBy(table, this);
	}
}

export class PgPartitionBy {
	static readonly [entityKind]: string = 'PgPartitionBy';

	readonly strategy: PgPartitionStrategy;
	readonly columns: PgPartitionKeyColumn[];

	constructor(public table: PgTable, builder: PgPartitionByBuilder) {
		this.strategy = builder.strategy;
		this.columns = builder.columns;
	}
}

const strategy = (strategy: PgPartitionStrategy) => {
	return (...columns: [PgPartitionKeyColumn, ...PgPartitionKeyColumn[]]): PgPartitionByBuilder => {
		return new PgPartitionByBuilder(strategy, columns);
	};
};

/**
 * Declares the table as a partitioned parent, emitting `CREATE TABLE ... PARTITION BY <strategy> (<key>)`.
 *
 * The partitions themselves are not managed by drizzle-kit unless declared explicitly — see `pgPartition`.
 *
 * ```ts
 * pgTable('user_audit_logs', {
 *   id: uuid().defaultRandom().notNull(),
 *   createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
 * }, (t) => [
 *   primaryKey({ columns: [t.id, t.createdAt] }),
 *   partitionBy.range(t.createdAt),
 * ]);
 * ```
 */
export const partitionBy = {
	range: strategy('range'),
	list: strategy('list'),
	hash: strategy('hash'),
};
