-- AECI-762: set page_views.bot_purpose on bot rows written before migration 0159.
-- One chunk of at most 20,000 rows per run, lowest ids first. run.sh repeats it until
-- remaining.sql reads 0. The CASE mirrors botPurposeOf in
-- apps/api/src/lib/bot-classification.ts, and the NOT IN list is LEGACY_MERGED_LABELS.
-- bot-purpose-backfill.spec.ts fails CI if either drifts.
-- Postgres (AECI-2636): `is_bot` is a boolean column, so the test is `is_bot = true`.
-- A label in the NOT IN list mixed two purposes on stored rows, so those rows stay NULL.
-- Every other label not named in the CASE is a datacenter or scanner label: 'other'.
UPDATE page_views
   SET bot_purpose = CASE bot_name
         WHEN 'Google-InspectionTool' THEN 'other'
         WHEN 'Bingbot' THEN 'index'
         WHEN 'Applebot' THEN 'index'
         WHEN 'DuckAssistBot' THEN 'assistant_fetch'
         WHEN 'YandexBot' THEN 'index'
         WHEN 'Baiduspider' THEN 'index'
         WHEN 'GPTBot (OpenAI)' THEN 'training'
         WHEN 'OAI-SearchBot (OpenAI)' THEN 'index'
         WHEN 'ChatGPT-User (OpenAI)' THEN 'assistant_fetch'
         WHEN 'Claude-User (Anthropic)' THEN 'assistant_fetch'
         WHEN 'Claude-SearchBot (Anthropic)' THEN 'index'
         WHEN 'Perplexity-User' THEN 'assistant_fetch'
         WHEN 'MistralAI-User' THEN 'assistant_fetch'
         WHEN 'CCBot (Common Crawl)' THEN 'training'
         WHEN 'Amazonbot' THEN 'other'
         WHEN 'Bytespider (ByteDance)' THEN 'training'
         WHEN 'Meta-ExternalAgent (Meta)' THEN 'training'
         WHEN 'Facebook (link preview)' THEN 'preview'
         WHEN 'AhrefsBot' THEN 'other'
         WHEN 'SemrushBot' THEN 'other'
         WHEN 'MJ12bot' THEN 'other'
         WHEN 'DotBot' THEN 'other'
         WHEN 'PetalBot' THEN 'index'
         WHEN 'DataForSeoBot' THEN 'other'
         WHEN 'Censys (scanner)' THEN 'other'
         WHEN 'Uptime monitor' THEN 'other'
         WHEN 'Other bot' THEN 'other'
         WHEN 'LinkedIn (link preview)' THEN 'preview'
         WHEN 'Telegram (link preview)' THEN 'preview'
         ELSE 'other'
       END
 WHERE id IN (
         SELECT id
           FROM page_views
          WHERE is_bot = true
            AND bot_purpose IS NULL
            AND bot_name IS NOT NULL
            AND bot_name NOT IN ('OpenAI', 'Meta', 'PerplexityBot', 'ClaudeBot (Anthropic)', 'DuckDuckBot', 'Googlebot')
          ORDER BY id
          LIMIT 20000
       );
