-- AECI-762: 1 while backfill.sql still has a row to write, else 0. run.sh repeats
-- backfill.sql until this reads 0. The WHERE is byte for byte the one inside backfill.sql.
-- Postgres (AECI-2636): EXISTS returns a boolean, so it is cast to an integer. run.sh and
-- the spec read 1 or 0, as they did on D1.
SELECT (EXISTS (
         SELECT 1
           FROM page_views
          WHERE is_bot = true
            AND bot_purpose IS NULL
            AND bot_name IS NOT NULL
            AND bot_name NOT IN ('OpenAI', 'Meta', 'PerplexityBot', 'ClaudeBot (Anthropic)', 'DuckDuckBot', 'Googlebot')
       ))::int AS more;
