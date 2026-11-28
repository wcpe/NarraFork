PRAGMA foreign_keys=OFF;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `source_plugin_id` text;
--> statement-breakpoint
ALTER TABLE `hooks` ADD `source_plugin_version` text;
--> statement-breakpoint
CREATE INDEX `idx_hooks_source_plugin` ON `hooks` (`source_plugin_id`);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
