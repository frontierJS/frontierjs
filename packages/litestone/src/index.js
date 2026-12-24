// @ts-check
// @frontierjs/litestone — public API

export { createClient, ValidationError,
         TransitionViolationError, TransitionConflictError,
         TransitionNotFoundError, TransitionGateError, TransitionSystemError, TransitionGuardError, BulkTransitionError,
         VersionRequiredError, VersionConflictError, MonotonicError,
         LockNotAcquiredError, LockReleasedByOtherError,
         LockExpiredError, SoftDeletedUniqueError, SoftDeleteWriteError,
         UniqueConflictError, ForeignKeyError, OverlapConflictError, RateLimitError, SealedDocumentError,
         FoldedSpanError, CapabilityNotDeclaredError }             from './core/client.js'
export { sql, now, buildWindowCols, isNamedAgg, buildNamedAggExpr, extractNamedAggs } from './core/query.js'
export { LitestonePlugin, PluginRunner, AccessDeniedError } from './core/plugin.js'
export { isNestedWrite }                         from './plugins/reach.js'
export { GatePlugin, LEVELS, parseGateString,
         FrontierGateGetLevel }                        from './plugins/gate.js'
export { parse, parseFile }                      from './core/parser.js'
export { generateDDL, generateDDLForDatabase,
         generateTableDDL, generateViewDDL,
         generateIndexDDL,
         detectM2MPairs, generateJoinTableDDL }  from './core/ddl.js'
export { introspect, buildPristine, buildPristineForDatabase, diffSchemas,
         generateMigrationSQL, summarizeDiff,
         splitStatements, checksum }             from './core/migrate.js'
// create / apply / migrationStatus / verify are bare words: '@frontierjs/litestone/migrations'
export { listMigrationFiles, unmatchedMigrationFiles,
         describeSkipped,
         autoMigrate }                           from './core/migrations.js'

export { generateJsonSchema }                     from './jsonschema.js'
export { generateTypeScript }                     from './tools/typegen.js'
export { createTenantRegistry }                  from './tenant.js'
export { readOnlyCopy }                          from './core/read-only-copy.js'
export { resolveTenancy, tenantFrom, tenantAdmission, tenantPlatform } from './core/tenancy.js'
export { parseDuration, parseSize,
         runSqliteRetention, compactJsonl }       from './core/retention.js'
export { Factory, defineFactory, Seeder, runSeeder,
         loadRows, loadFixture, parseCsv }      from './seeder.js'
export { ValueSetExtendError }                   from './core/valuesets.js'
export { generateLiteSchema }                    from './tools/introspect.js'
export { findPrincipal, authModelOf }            from './tools/principal.js'
export { modelToAccessor }                        from './core/ddl.js'
export { schemaDeclaresAccessRules }              from './core/schema-maps.js'
export { ExternalRefPlugin }                       from './plugins/external-ref.js'

// Batteries are reached by subpath, never from here (FJS-D635, test/edge.test.ts):
// '@frontierjs/litestone/storage' · '/replicate' · '/transform'
