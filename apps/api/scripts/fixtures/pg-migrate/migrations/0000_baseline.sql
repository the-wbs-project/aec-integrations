-- Fixture for apps/api/src/lib/pg-migrate.spec.ts. Not the app schema.
CREATE TABLE "taxonomy_terms" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "taxonomy_terms_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "data_objects" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "data_objects_slug_unique" UNIQUE("slug")
);
