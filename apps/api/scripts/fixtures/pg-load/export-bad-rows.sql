INSERT INTO "vendors" ("id","name","is_verified","profile","created_at") VALUES('v9','nul'||char(0)||'byte',0,NULL,'2026-11-30T00:00:00.000Z');
INSERT INTO "products" ("id","vendor_id","name","rating","views","rank","is_active","settings") VALUES('p9','v1','Bad rank','4.0',1,'three',1,'{}');
INSERT INTO "products" ("id","vendor_id","name","rating","views","rank","is_active","settings") VALUES('p10','v1','Bad bool',1.0,1,1,2,'{not json');
INSERT INTO "notes" ("vendor_id","seq","body") VALUES('v2',2,CAST(X'C328' AS TEXT));
