CREATE TABLE `failover_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`domain` text NOT NULL,
	`zone_id` text NOT NULL,
	`record_name` text NOT NULL,
	`connection_id` text NOT NULL,
	`proxied` integer DEFAULT true NOT NULL,
	`active_target_id` text,
	`dns_record_id` text,
	`dns_status` text DEFAULT 'unknown' NOT NULL,
	`dns_content` text,
	`last_checked_at` text,
	`threshold_percent` integer DEFAULT 85 NOT NULL,
	`commercial_safe_only` integer DEFAULT true NOT NULL,
	`cooldown_minutes` integer DEFAULT 30 NOT NULL,
	`failure_threshold` integer DEFAULT 2 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`last_switched_at` text,
	`last_switch_reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `failover_targets` (
	`id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`label` text,
	`priority` integer NOT NULL,
	`cname_target` text NOT NULL,
	`health_url` text,
	`connection_id` text,
	`project` text,
	`monthly_quota_bytes` integer,
	`used_bytes` integer,
	`usage_pct` integer,
	`usage_source` text DEFAULT 'none' NOT NULL,
	`usage_metric` text,
	`usage_note` text,
	`usage_updated_at` text,
	`health_status` text DEFAULT 'unknown' NOT NULL,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`last_latency_ms` integer,
	`last_checked_at` text,
	`last_error` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `failover_targets_group_idx` ON `failover_targets` (`group_id`);--> statement-breakpoint
CREATE TABLE `keepalive_targets` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`url` text NOT NULL,
	`anon_key_cipher` text,
	`ping_path` text,
	`ping_interval_hours` integer DEFAULT 72 NOT NULL,
	`status` text DEFAULT 'never' NOT NULL,
	`last_ping_at` text,
	`last_attempt_at` text,
	`last_latency_ms` integer,
	`last_error` text,
	`enabled` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `shield_zones` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text NOT NULL,
	`zone_id` text NOT NULL,
	`zone_name` text,
	`rules` text NOT NULL,
	`rate_limit_path_prefix` text DEFAULT '/api' NOT NULL,
	`rate_limit_requests_per_period` integer DEFAULT 50 NOT NULL,
	`cache_path_prefix` text DEFAULT '/api' NOT NULL,
	`cache_ttl_seconds` integer DEFAULT 300 NOT NULL,
	`last_results` text,
	`last_applied_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `shield_zones_connection_zone_unique` ON `shield_zones` (`connection_id`,`zone_id`);--> statement-breakpoint
ALTER TABLE `watchdog_runs` ADD `trigger` text DEFAULT 'cron' NOT NULL;--> statement-breakpoint
ALTER TABLE `watchdog_runs` ADD `status` text DEFAULT 'ok' NOT NULL;--> statement-breakpoint
ALTER TABLE `watchdog_runs` ADD `switches` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `watchdog_runs` ADD `pings` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `watchdog_runs` ADD `duration_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `watchdog_runs` ADD `summary` text;