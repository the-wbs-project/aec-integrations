CREATE TABLE `page_view_classification_days` (
	`view_day` text NOT NULL,
	`classifier_version` text NOT NULL,
	`last_evaluated_at` text NOT NULL,
	PRIMARY KEY(`view_day`, `classifier_version`)
);
