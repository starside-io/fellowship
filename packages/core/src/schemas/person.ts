import { z } from "zod";
import { hexColourSchema, idSchema, optionalDate, optionalText } from "./common.js";
import { mbtiSchema } from "./personality.js";

export const personBaseSchema = z.object({
  displayName: z
    .string()
    .trim()
    .min(1, "A display name is required")
    .max(120)
    .describe("The name shown everywhere, for example Jane Doe or a nickname."),
  firstName: optionalText.describe("Given name. Null or an empty string clears it."),
  lastName: optionalText.describe("Family name. Null or an empty string clears it."),
  birthday: optionalDate.describe(
    "Date of birth as YYYY-MM-DD. With the year unknown, use 1604 as the year.",
  ),
  location: optionalText.describe("Where they live, as free text such as a city."),
  howWeMet: optionalText.describe("How the owner met them, in a sentence."),
  metOn: optionalDate.describe("The day the owner met them, as YYYY-MM-DD."),
  commStyle: z
    .array(z.string().trim().min(1))
    .default([])
    .describe("Short notes on how they like to communicate, such as voice notes or calls."),
  /** INTJ, ENFP-A and so on. Typed by the owner. */
  mbti: mbtiSchema.describe(
    "A Myers-Briggs type such as INTJ or ENFP-A, only when the owner states it. Never infer one.",
  ),
  avatarColor: hexColourSchema
    .optional()
    .describe("Fallback avatar colour as a hex value such as #6366f1."),
});

export const personCreateSchema = personBaseSchema;

export const personUpdateSchema = personBaseSchema.partial();

export const listPeopleParamsSchema = z
  .object({
    search: z.string().trim().optional(),
    circleId: idSchema.optional(),
    tagId: idSchema.optional(),
    archived: z.boolean().default(false),
    includeSelf: z.boolean().default(false),
  })
  .default({});

// The self record is pinned to the top of the people list, so it only takes the
// filters that would make showing it dishonest: the archived view and a search.
export const selfPersonParamsSchema = z
  .object({
    search: z.string().trim().optional(),
    archived: z.boolean().default(false),
  })
  .default({});

export type PersonCreateInput = z.input<typeof personCreateSchema>;
export type PersonUpdateInput = z.input<typeof personUpdateSchema>;
export type ListPeopleParams = z.input<typeof listPeopleParamsSchema>;
export type SelfPersonParams = z.input<typeof selfPersonParamsSchema>;
