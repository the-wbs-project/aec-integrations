-- AECI-762: 1 while backfill.sql still has a row to write, else 0. run.sh repeats
-- backfill.sql until this reads 0. The WHERE is byte for byte the one inside backfill.sql.
SELECT EXISTS (
         SELECT 1
           FROM page_views
          WHERE is_bot = 1
            AND bot_purpose IS NULL
            AND bot_name IS NOT NULL
            AND bot_name NOT IN ('OpenAI', 'Meta', 'PerplexityBot', 'ClaudeBot (Anthropic)', 'DuckDuckBot', 'Googlebot')
       ) AS more;
