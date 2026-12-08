CREATE TABLE `rank_check_settlements` (
	`key` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`cost_usd` real NOT NULL,
	`billed_failure` integer DEFAULT false NOT NULL,
	`total_cost_credits` integer DEFAULT 0 NOT NULL,
	`monthly_credits` integer DEFAULT 0 NOT NULL,
	`topup_credits` integer DEFAULT 0 NOT NULL,
	`monthly_state` text DEFAULT 'none' NOT NULL,
	`topup_state` text DEFAULT 'none' NOT NULL,
	`created_at` text DEFAULT (current_timestamp) NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `rank_check_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `rank_check_settlements_run_idx` ON `rank_check_settlements` (`run_id`);--> statement-breakpoint
ALTER TABLE `rank_check_runs` ADD `provider_cost_usd` real;--> statement-breakpoint
ALTER TABLE `rank_check_runs` ADD `provider_calls` integer;