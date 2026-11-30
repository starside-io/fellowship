import { z } from "zod";
import { dateTimeSchema, idSchema, tiptapDocSchema } from "./common.js";

export const noteCreateSchema = z
  .object({
    personId: idSchema
      .optional()
      .describe("The person the note is about. Pass this or eventId, not both."),
    eventId: idSchema
      .optional()
      .describe("The occasion the note belongs to. Pass this or personId, not both."),
    body: tiptapDocSchema.describe(
      'The note as a Tiptap document: { "type": "doc", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "..." }] }] }.',
    ),
    occurredAt: dateTimeSchema
      .default(() => new Date())
      .describe("When what the note describes happened, as an ISO date-time. Defaults to now."),
    pinned: z.boolean().default(false).describe("Keeps the note at the top of the person's page."),
    tagIds: z.array(idSchema).default([]).describe("Ids of tags to file the note under."),
  })
  .refine((value) => Boolean(value.personId) !== Boolean(value.eventId), {
    message: "Attach the note to either a person or an event, not both",
    path: ["personId"],
  });

export const noteUpdateSchema = z.object({
  body: tiptapDocSchema.optional(),
  occurredAt: dateTimeSchema.optional(),
  pinned: z.boolean().optional(),
  tagIds: z.array(idSchema).optional(),
});

export type NoteCreateInput = z.input<typeof noteCreateSchema>;
export type NoteUpdateInput = z.input<typeof noteUpdateSchema>;
