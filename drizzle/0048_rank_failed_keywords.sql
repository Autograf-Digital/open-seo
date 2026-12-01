ALTER TABLE `rank_check_runs` ADD `failed_keywords` text;--> statement-breakpoint
ALTER TABLE `rank_check_runs` ADD `coverage_complete` integer;--> statement-breakpoint
ALTER TABLE `rank_check_runs` ADD `billed_failure_cost_usd` real;--> statement-breakpoint
ALTER TABLE `rank_snapshots` ADD `state` text;--> statement-breakpoint
ALTER TABLE `rank_snapshots` ADD `failure_reason` text;