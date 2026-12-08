# R2 SQL components: in-memory tests only

These executable SQL files are copies of candidate components 0011–0014, retained only for isolated PGlite regression tests and intermediate contract checks. They are **not** a deployment or upgrade path. Never execute them against a hosted or persistent database; do not move them into `supabase/migrations`.

The owner reports that the selected hosted database already has a combined R2 migration, while legacy migrations 0004–0008 were not applied. These test components are not the provider-specific combined migration and do not establish its exact contents or hosted behavior. The tracked legacy migrations 0001–0008 remain untouched in their original locations.
