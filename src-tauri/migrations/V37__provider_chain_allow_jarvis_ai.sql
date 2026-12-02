-- Allow JARVIS AI (the managed service, registry provider `jarvis_ai`) as the
-- one AI in use. A build that does not offer it never writes such a row.
-- SQLite cannot alter CHECK constraints in place, so rebuild the table.

CREATE TABLE provider_chain_new (
    position INTEGER NOT NULL PRIMARY KEY,
    provider_type TEXT NOT NULL
        CHECK(provider_type IN ('claude', 'openai', 'local', 'gemini', 'bedrock', 'jarvis_ai')),
    endpoint_id TEXT,
    model_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    base_url TEXT,
    FOREIGN KEY (endpoint_id) REFERENCES local_endpoints(id) ON DELETE CASCADE
);

INSERT INTO provider_chain_new (position, provider_type, endpoint_id, model_id, enabled, base_url)
SELECT position, provider_type, endpoint_id, model_id, enabled, base_url FROM provider_chain;

DROP TABLE provider_chain;

ALTER TABLE provider_chain_new RENAME TO provider_chain;
