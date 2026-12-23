CREATE TABLE `app_api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`key_hash` text NOT NULL,
	`key_prefix` text NOT NULL,
	`scopes` text NOT NULL,
	`last_used_at` text,
	`revoked_at` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `email_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`priority` integer DEFAULT 1 NOT NULL,
	`daily_limit` integer DEFAULT 100 NOT NULL,
	`sent_today` integer DEFAULT 0 NOT NULL,
	`last_reset_date` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `storage_buckets` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`label` text,
	`priority` integer DEFAULT 1 NOT NULL,
	`public_base_url` text,
	`storage_limit_bytes` integer,
	`egress_limit_bytes` integer,
	`class_a_limit` integer,
	`class_b_limit` integer,
	`storage_used_bytes` integer DEFAULT 0 NOT NULL,
	`egress_used_bytes` integer DEFAULT 0 NOT NULL,
	`class_a_used` integer DEFAULT 0 NOT NULL,
	`class_b_used` integer DEFAULT 0 NOT NULL,
	`threshold_percent` integer DEFAULT 85 NOT NULL,
	`s3_region` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `upload_intents` (
	`id` text PRIMARY KEY NOT NULL,
	`bucket_id` text NOT NULL,
	`object_key` text NOT NULL,
	`content_type` text,
	`size_bytes` integer NOT NULL,
	`actual_bytes` integer,
	`public_url` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text NOT NULL,
	`confirmed_at` text
);
