-- Immutable, private outbound descriptor for application-managed YAML proxy batches.
-- Public pool snapshots never include this column.
ALTER TABLE proxies ADD COLUMN native_config TEXT;
