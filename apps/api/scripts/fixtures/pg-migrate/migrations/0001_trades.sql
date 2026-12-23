-- Fixture for apps/api/src/lib/pg-migrate.spec.ts. Not the app schema.
CREATE TABLE "taxonomy_trades" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"aliases" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "taxonomy_trades_slug_unique" UNIQUE("slug")
);
