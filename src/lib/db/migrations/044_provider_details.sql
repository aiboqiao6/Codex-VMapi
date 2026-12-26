-- Provider presentation and isolated quota-query configuration.
ALTER TABLE api_endpoints ADD COLUMN website_url TEXT NOT NULL DEFAULT '';
ALTER TABLE api_endpoints ADD COLUMN usage_query_json TEXT NOT NULL DEFAULT '{}';
