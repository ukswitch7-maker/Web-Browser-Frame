import { pgTable, serial, text, boolean, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const macrosTable = pgTable("macros", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  urlPattern: text("url_pattern").notNull(),
  script: text("script").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertMacroSchema = createInsertSchema(macrosTable).omit({ id: true, createdAt: true });
export type InsertMacro = z.infer<typeof insertMacroSchema>;
export type Macro = typeof macrosTable.$inferSelect;
