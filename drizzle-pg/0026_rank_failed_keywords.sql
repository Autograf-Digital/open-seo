ALTER TABLE "rank_check_runs" ADD COLUMN "failed_keywords" json;--> statement-breakpoint
ALTER TABLE "rank_check_runs" ADD COLUMN "coverage_complete" boolean;--> statement-breakpoint
ALTER TABLE "rank_check_runs" ADD COLUMN "billed_failure_cost_usd" real;--> statement-breakpoint
ALTER TABLE "rank_snapshots" ADD COLUMN "state" text;--> statement-breakpoint
ALTER TABLE "rank_snapshots" ADD COLUMN "failure_reason" text;