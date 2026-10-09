PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE INDEX `idx_toolcalls_status_created_id` ON `narrator_tool_calls` (`status`,`created_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_narrators_named_recent` ON `narrators` (`last_message_at`,`created_at`,`id`) WHERE "type" = 'primary' AND "handle" IS NOT NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
