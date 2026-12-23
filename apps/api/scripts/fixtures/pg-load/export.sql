PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE d1_migrations(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(1,'0000_init.sql','2026-12-01 00:00:00');
CREATE TABLE `audit_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`vendor_id` text,
	`action` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`)
);
INSERT INTO "audit_log" ("id","vendor_id","action","payload","created_at") VALUES(1,'v1','vendor.created','{"b":1, "a":[1,2]}','2026-12-01T00:00:00.000Z');
INSERT INTO "audit_log" ("id","vendor_id","action","payload","created_at") VALUES(2,NULL,'system.tick','{}','2026-12-01T00:00:01.000Z');
INSERT INTO "audit_log" ("id","vendor_id","action","payload","created_at") VALUES(7,'v2','vendor.updated','{"note":"line one\nline two",
 "quote":"say \"hi\""}','2026-12-01T00:00:02.000Z');
CREATE TABLE `vendors` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`is_verified` integer DEFAULT false NOT NULL,
	`profile` text,
	`created_at` text NOT NULL
);
INSERT INTO "vendors" ("id","name","is_verified","profile","created_at") VALUES('v1','Acme, "Inc."',1,'{"z":1,"a":{"y":true,"x":null}}','2026-11-30T00:00:00.000Z');
INSERT INTO "vendors" ("id","name","is_verified","profile","created_at") VALUES('v2','',0,NULL,'2026-11-30T00:00:00.000Z');
INSERT INTO "vendors" ("id","name","is_verified","profile","created_at") VALUES('v3','Ünïcode café ☕',0,'null','2026-11-30T00:00:00.000Z');
CREATE TABLE `products` (
	`id` text PRIMARY KEY NOT NULL,
	`vendor_id` text NOT NULL,
	`name` text NOT NULL,
	`rating` real,
	`views` integer DEFAULT 0 NOT NULL,
	`rank` integer DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`settings` text DEFAULT '{}' NOT NULL,
	FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`),
	CHECK (`rank` >= 0)
);
INSERT INTO "products" ("id","vendor_id","name","rating","views","rank","is_active","settings") VALUES('p1','v1','Widget',4.5,9007199254740993,1,1,'{"b":2,"a":1}');
INSERT INTO "products" ("id","vendor_id","name","rating","views","rank","is_active","settings") VALUES('p2','v1','Gadget',NULL,0,0,0,'[]');
INSERT INTO "products" ("id","vendor_id","name","rating","views","rank","is_active","settings") VALUES('p3','v2','Integer rating',4,12,3,1,'{}');
INSERT INTO "products" ("id","vendor_id","name","rating","views","rank","is_active","settings") VALUES('p4','v3','Tiny',0.1,1,2,1,'{"n":1.5e3}');
CREATE TABLE `categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`parent_id` integer,
	`slug` text NOT NULL,
	FOREIGN KEY (`parent_id`) REFERENCES `categories`(`id`)
);
INSERT INTO "categories" ("id","parent_id","slug") VALUES(1,3,'child-before-parent');
INSERT INTO "categories" ("id","parent_id","slug") VALUES(3,NULL,'root');
INSERT INTO "categories" ("id","parent_id","slug") VALUES(10,3,'other');
CREATE TABLE `notes` (
	`vendor_id` text NOT NULL,
	`seq` integer NOT NULL,
	`body` text,
	PRIMARY KEY(`vendor_id`, `seq`),
	FOREIGN KEY (`vendor_id`) REFERENCES `vendors`(`id`)
);
INSERT INTO "notes" ("vendor_id","seq","body") VALUES('v1',1,'');
INSERT INTO "notes" ("vendor_id","seq","body") VALUES('v1',2,NULL);
INSERT INTO "notes" ("vendor_id","seq","body") VALUES('v2',1,replace('tab	and\r\nnewline','\r\n',char(13,10)));
CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
DELETE FROM sqlite_sequence;
INSERT INTO "sqlite_sequence" VALUES('d1_migrations',1);
INSERT INTO "sqlite_sequence" VALUES('audit_log',7);
INSERT INTO "sqlite_sequence" VALUES('categories',10);
