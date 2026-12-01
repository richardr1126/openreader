ALTER TABLE "user_document_bookmarks" ADD COLUMN "start_offset" integer;--> statement-breakpoint
ALTER TABLE "user_document_bookmarks" ADD COLUMN "end_offset" integer;--> statement-breakpoint
ALTER TABLE "user_document_bookmarks" ADD COLUMN "source_texts" text;
