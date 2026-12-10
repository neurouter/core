import { columnTypes } from '../../columns.js';
import type { DialectMigration } from '../types.js';

/**
 * The item shape a mock collection was seeded for (`mockShapeOf`, P3-02): a collection whose shape differs from the
 * build's mock model is reseeded on its next use, so a compiler upgrade that changes how items look takes effect
 * without a manual reset. Null on collections stored before this migration (checked against the stored items once).
 */
export const m0019_mock_shape: DialectMigration = {
  name: '0019_mock_shape',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema.alterTable('mock_collections').addColumn('shape', T.text).execute();
  },
  async down(db) {
    await db.schema.alterTable('mock_collections').dropColumn('shape').execute();
  },
};
