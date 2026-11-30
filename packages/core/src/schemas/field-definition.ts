import { z } from "zod";

// The allowed values live in enums.ts, which the CHECK constraints are
// generated from. Aliased to the name this module was written with.
import {
  FieldScope as fieldScopeSchema,
  FieldType as fieldTypeSchema,
} from "./enums.js";
import { idSchema, slugify } from "./common.js";

export const fieldDefinitionBaseSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe("Stable snake_case key. Made from the label when left out."),
  label: z
    .string()
    .trim()
    .min(1, "A label is required")
    .max(120)
    .describe("The name shown in the app, such as Coffee order."),
  type: fieldTypeSchema.describe("What kind of value the field holds."),
  options: z
    .array(z.string().trim().min(1))
    .default([])
    .describe("The choices, for a SELECT field. Required there, ignored elsewhere."),
  scope: fieldScopeSchema.default("CUSTOM").describe("CUSTOM for fields the owner adds."),
  order: z.number().int().min(0).default(0).describe("Position in the list, lowest first."),
});

export const fieldDefinitionCreateSchema = fieldDefinitionBaseSchema
  .superRefine((value, ctx) => {
    if (value.type === "SELECT" && value.options.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: "Select fields need at least one option",
      });
    }
  })
  .transform((value) => ({
    ...value,
    key: slugify(value.key ?? value.label),
  }));

export const fieldDefinitionUpdateSchema = fieldDefinitionBaseSchema
  .partial()
  .transform((value) => ({
    ...value,
    key: value.key ? slugify(value.key) : undefined,
  }));

export const reorderFieldDefinitionsSchema = z.array(idSchema).min(1);

export type FieldDefinitionCreateInput = z.input<typeof fieldDefinitionCreateSchema>;
export type FieldDefinitionUpdateInput = z.input<typeof fieldDefinitionUpdateSchema>;
