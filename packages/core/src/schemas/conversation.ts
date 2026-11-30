import { z } from "zod";

// The allowed values live in enums.ts, which the CHECK constraints are
// generated from. Aliased to the name this module was written with.
import {
  ChatSource as chatSourceSchema,
} from "./enums.js";
import { idSchema, optionalDate, optionalText } from "./common.js";

/** Exports get large, so the ceiling is generous rather than absent. */
const MAX_EXPORT_CHARS = 20_000_000;

export const senderNameSchema = z
  .string()
  .trim()
  .min(1, "A sender name is required")
  .max(200);

/*
 * Exactly one of text and filePath is required. That rule is checked by the
 * tool rather than with a refine here: a refined schema is no longer an object
 * schema, and the MCP server would then advertise the tool with no parameters.
 */
export const importChatSchema = z.object({
  text: z
    .string()
    .min(1, "Expected the exported chat text")
    .max(MAX_EXPORT_CHARS, "That export is too large to import")
    .optional()
    .describe("The exported chat pasted as text. Only for short chats; pass filePath otherwise."),
  /** A WhatsApp .txt or .zip export on disk, read by the host. */
  filePath: z
    .string()
    .trim()
    .min(1, "Expected a path to the export")
    .max(1024)
    .optional()
    .describe(
      "Path to a WhatsApp .txt or .zip export in Downloads, Desktop or Documents. ~ is expanded. Pass this or text, not both.",
    ),
  fileName: optionalText.describe(
    "The export's file name, kept for reference. Defaults to the file's own name.",
  ),
  source: chatSourceSchema.default("WHATSAPP").describe("Which app the export came from."),
  /** The name the owner appears under in the export, when it is not obvious. */
  selfName: optionalText.describe(
    "The sender name the owner appears under in the export, when it is not obvious.",
  ),
  /** Forces the date order when the export is ambiguous. */
  dayFirst: z
    .boolean()
    .optional()
    .describe("true when dates read day first (31/12/25), false for month first. Detected when left out."),
  /** Sender name to person id. Senders left out stay unmapped. */
  personIdBySender: z
    .record(senderNameSchema, idSchema)
    .optional()
    .describe(
      "Sender name, exactly as in the export, to person id. Senders left out stay unmapped for people.map_sender.",
    ),
});

export const mapSenderSchema = z.object({
  senderName: senderNameSchema.describe("The sender name exactly as it appears in the export."),
  personId: idSchema.describe("The person that sender is."),
});

const MAX_PAGE = 500;
const DEFAULT_PAGE = 50;

/** Accepts numbers or the numeric strings a query string hands back. */
const pageSize = z
  .union([z.number(), z.string()])
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return DEFAULT_PAGE;
    const parsed = typeof value === "number" ? value : Number(value.trim());
    if (!Number.isInteger(parsed) || parsed < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected a whole number of rows, at least 1",
      });
      return z.NEVER;
    }
    return Math.min(parsed, MAX_PAGE);
  });

const offsetValue = z
  .union([z.number(), z.string()])
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return 0;
    const parsed = typeof value === "number" ? value : Number(value.trim());
    if (!Number.isInteger(parsed) || parsed < 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Expected a whole number of rows to skip",
      });
      return z.NEVER;
    }
    return parsed;
  });

export const conversationPageSchema = z
  .object({ limit: pageSize, offset: offsetValue })
  .default({});

export const personMessagesSchema = z
  .object({
    from: optionalDate.describe(
      "Only messages sent at or after this: an ISO date-time, or YYYY-MM-DD for that day's UTC midnight.",
    ),
    to: optionalDate.describe(
      "Only messages sent at or before this. YYYY-MM-DD means that day's UTC midnight, so pass the next day to include the whole of it.",
    ),
    limit: pageSize.describe(`Messages per page, 1 to ${MAX_PAGE}. Defaults to ${DEFAULT_PAGE}.`),
    offset: offsetValue.describe("Messages to skip, for the next page. Defaults to 0."),
    conversationId: idSchema
      .optional()
      .describe("Only this conversation. Defaults to every chat the person is in."),
  })
  .default({});

export type ImportChatInput = z.input<typeof importChatSchema>;
export type MapSenderInput = z.input<typeof mapSenderSchema>;
export type ConversationPageParams = z.input<typeof conversationPageSchema>;
export type PersonMessagesParams = z.input<typeof personMessagesSchema>;
