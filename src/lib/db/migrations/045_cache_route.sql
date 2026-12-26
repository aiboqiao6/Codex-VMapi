-- Nullable: existing usage rows and older bridge versions have no diagnostics.
ALTER TABLE usage_logs ADD COLUMN cache_route TEXT;
