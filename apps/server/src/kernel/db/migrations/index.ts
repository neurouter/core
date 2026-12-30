import { m0001_core } from './main/0001_core.js';
import { m0002_servers } from './main/0002_servers.js';
import { m0003_auth } from './main/0003_auth.js';
import { m0004_ops } from './main/0004_ops.js';
import { m0005_evals } from './main/0005_evals.js';
import { m0008_tenant_scope } from './main/0008_tenant_scope.js';
import { m0009_mock_state } from './main/0009_mock_state.js';
import { m0010_eval_origin } from './main/0010_eval_origin.js';
import { m0011_eval_cache_tokens } from './main/0011_eval_cache_tokens.js';
import { m0012_task_state } from './main/0012_task_state.js';
import { m0013_eval_limits } from './main/0013_eval_limits.js';
import { m0014_tenancy } from './main/0014_tenancy.js';
import { m0016_login_providers } from './main/0016_login_providers.js';
import { m0017_customers } from './main/0017_customers.js';
import { m0018_build_storage } from './main/0018_build_storage.js';
import { m0019_mock_shape } from './main/0019_mock_shape.js';
import { m0020_eval_live } from './main/0020_eval_live.js';
import { m0021_user_claims } from './main/0021_user_claims.js';
import { m0022_task_policy_history } from './main/0022_task_policy_history.js';
import { m0023_policy_sets } from './main/0023_policy_sets.js';
import { m0024_batch_approvals } from './main/0024_batch_approvals.js';
import { m0026_overlay_editing } from './main/0026_overlay_editing.js';
import { m0027_mcp_upstreams } from './main/0027_mcp_upstreams.js';
import { m0028_admin_mcp } from './main/0028_admin_mcp.js';
import { m0029_eval_honest } from './main/0029_eval_honest.js';
import { m0030_eval_heldout } from './main/0030_eval_heldout.js';
import { m0006_audit } from './audit/0006_audit.js';
import { m0007_metrics } from './audit/0007_metrics.js';
import { m0015_audit_tenant_chains } from './audit/0015_audit_tenant_chains.js';
import { m0025_audit_principal_attrs } from './audit/0025_audit_principal_attrs.js';
import type { DialectMigration } from './types.js';

/** Static migration sets (bundler-safe, explicit order). Numbering is global across both sets (Hub convention). */
export const MAIN_MIGRATIONS: readonly DialectMigration[] = [m0001_core, m0002_servers, m0003_auth, m0004_ops, m0005_evals, m0008_tenant_scope, m0009_mock_state, m0010_eval_origin, m0011_eval_cache_tokens, m0012_task_state, m0013_eval_limits, m0014_tenancy, m0016_login_providers, m0017_customers, m0018_build_storage, m0019_mock_shape, m0020_eval_live, m0021_user_claims, m0022_task_policy_history, m0023_policy_sets, m0024_batch_approvals, m0026_overlay_editing, m0027_mcp_upstreams, m0028_admin_mcp, m0029_eval_honest, m0030_eval_heldout];

export const AUDIT_MIGRATIONS: readonly DialectMigration[] = [m0006_audit, m0007_metrics, m0015_audit_tenant_chains, m0025_audit_principal_attrs];

export type MigrationSet = 'main' | 'audit';

export const MIGRATION_TABLES: Record<MigrationSet, { table: string; lock: string }> = {
  main: { table: 'kysely_migration', lock: 'kysely_migration_lock' },
  audit: { table: 'kysely_audit_migration', lock: 'kysely_audit_migration_lock' },
};
