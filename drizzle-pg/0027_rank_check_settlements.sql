CREATE TABLE "rank_check_settlements" (
	"key" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"cost_usd" real NOT NULL,
	"billed_failure" boolean DEFAULT false NOT NULL,
	"total_cost_credits" integer DEFAULT 0 NOT NULL,
	"monthly_credits" integer DEFAULT 0 NOT NULL,
	"topup_credits" integer DEFAULT 0 NOT NULL,
	"monthly_state" text DEFAULT 'none' NOT NULL,
	"topup_state" text DEFAULT 'none' NOT NULL,
	"created_at" text DEFAULT to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rank_check_runs" ADD COLUMN "provider_cost_usd" real;--> statement-breakpoint
ALTER TABLE "rank_check_runs" ADD COLUMN "provider_calls" integer;--> statement-breakpoint
ALTER TABLE "rank_check_settlements" ADD CONSTRAINT "rank_check_settlements_run_id_rank_check_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rank_check_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rank_check_settlements_run_idx" ON "rank_check_settlements" USING btree ("run_id");