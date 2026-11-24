CREATE TABLE `queue_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`queue_name` text NOT NULL,
	`payload` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`visible_at` integer NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `queue_delivery_state_visible_idx` ON `queue_delivery` (`state`,`visible_at`);