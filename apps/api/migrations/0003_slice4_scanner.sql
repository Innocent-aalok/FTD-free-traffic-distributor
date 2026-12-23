CREATE TABLE `site_scans` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`url` text,
	`repo` text,
	`score` integer NOT NULL,
	`items` text NOT NULL,
	`has_r2_script` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL
);
