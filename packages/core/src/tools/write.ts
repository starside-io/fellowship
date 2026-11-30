import { z } from "zod";

import { Prisma } from "../../generated/prisma/index.js";
import { avatarColorFor } from "../domain/avatar-colour.js";
import { normaliseContactValue } from "../domain/contact-values.js";
import { recomputeForPeople, recomputePairs } from "../domain/link-engine.js";
import { noteSearchText } from "../storage/search.js";
import { avatarResolverListSchema } from "../config/avatar-resolvers.js";
import {
  dateTimeSchema,
  idSchema,
  optionalText,
  optionalUrl,
  slugify,
} from "../schemas/common.js";
import {
  ContactConfidence,
  ContactSource,
  EventType,
  FavourDirection,
  TagKind,
  TieType,
} from "../schemas/enums.js";
import { importChatSchema, mapSenderSchema } from "../schemas/conversation.js";
import {
  durationDaysSchema,
  eventBaseSchema,
  sentimentSchema,
  weightSchema,
} from "../schemas/event.js";
import { fieldDefinitionBaseSchema } from "../schemas/field-definition.js";
import { noteCreateSchema } from "../schemas/note.js";
import { personCreateSchema, personUpdateSchema } from "../schemas/person.js";
import { importChatExport, mapChatSender } from "../domain/chat-store.js";
import { defineTool, ToolError, type ToolContext, type ToolDefinition } from "./registry.js";

/**
 * The write half, minus the four that need the user's explicit yes.
 *
 * Everything here lands unconfirmed: a contact keeps the provenance it was
 * written with, a sketch is not written here at all, and nothing in this file
 * sets verifiedAt or confirmedAt. Only the user confirms, through the host's
 * review queue.
 *
 * Two rules are structural rather than conventional. LinkStat is never written
 * by a tool, only by the recompute, so a caller cannot hand itself a closeness
 * score. And a name that matches nobody is returned rather than turned into a
 * person: inventing people is how a tracker fills up with ghosts.
 */

/** Scoring config, as the link engine wants it. */
function scoring(ctx: ToolContext) {
  return { halfLifeDays: ctx.config.halfLifeDays, scoreScale: ctx.config.scoreScale };
}

async function requirePerson(ctx: ToolContext, personId: string) {
  const person = await ctx.db.person.findUnique({
    where: { id: personId },
    select: { id: true, displayName: true, isSelf: true },
  });
  if (!person) {
    throw new ToolError("not_found", `No person with id "${personId}"`);
  }
  return person;
}

function jsonValue(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

export const createTool = defineTool({
  name: "people.create",
  title: "Add a person",
  kind: "write",
  summary:
    "Adds a person. Search first: this creates a second row for a name that is already here. Set relationship whenever the conversation says who they are to the owner (FAMILY, PARTNER, CLOSE_FRIEND, FRIEND, COLLEAGUE, ACQUAINTANCE): it decides how long shared time keeps counting toward closeness, and someone left unset fades as an acquaintance. isSelf creates the owner's own record, and is refused when one already exists: update that one instead (people.self gives its id).",
  input: personCreateSchema.extend({
    /**
     * The owner's own record, which closeness and the graph are measured
     * against. There is exactly one, so this only creates it the first time.
     */
    isSelf: z
      .boolean()
      .default(false)
      .describe("true only to create the owner's own record. Refused when one exists."),
    /**
     * Who this person is to the owner. Sets the tie of their link, which
     * decides how slowly closeness fades: family lasts, a colleague fades.
     */
    relationship: TieType.optional().describe(
      "Who they are to the owner. Sets how slowly shared time fades from closeness; left out, they count as an ACQUAINTANCE.",
    ),
  }),
  async handler(ctx, input) {
    if (input.isSelf) {
      const existing = await ctx.db.person.findFirst({
        where: { isSelf: true },
        select: { id: true, displayName: true },
      });
      if (existing) {
        throw new ToolError(
          "conflict",
          `Your own record already exists (${existing.displayName}). Update it with people.update instead.`,
          { personId: existing.id },
        );
      }
    }

    const person = await ctx.db.person.create({
      data: {
        isSelf: input.isSelf,
        displayName: input.displayName,
        firstName: input.firstName ?? null,
        lastName: input.lastName ?? null,
        birthday: input.birthday ?? null,
        location: input.location ?? null,
        howWeMet: input.howWeMet ?? null,
        metOn: input.metOn ?? null,
        commStyle: input.commStyle,
        mbti: input.mbti ?? null,
        avatarColor: input.avatarColor ?? avatarColorFor(input.displayName),
      },
    });

    // The tie lives on the link to the owner, so it needs an owner to hang from.
    let relationship: string | null = null;
    if (input.relationship && !input.isSelf) {
      const self = await ctx.db.person.findFirst({ where: { isSelf: true }, select: { id: true } });
      if (self) {
        const key =
          self.id < person.id
            ? { aPersonId: self.id, bPersonId: person.id }
            : { aPersonId: person.id, bPersonId: self.id };
        await ctx.db.link.upsert({
          where: { aPersonId_bPersonId: key },
          update: { tie: input.relationship },
          create: { ...key, tie: input.relationship },
        });
        relationship = input.relationship;
      }
    }

    await ctx.ports.bus.emit("people.person.created", {
      personId: person.id,
      displayName: person.displayName,
    });

    return {
      person,
      relationship,
      ...(input.relationship && !relationship
        ? { hint: "No owner record yet, so the relationship was not set. Set it with people.set_link once people.self exists." }
        : {}),
    };
  },
});

export const updateTool = defineTool({
  name: "people.update",
  title: "Update a person",
  kind: "write",
  summary: "Changes the facts on a person. Omitted fields keep their value.",
  input: z.object({
    personId: idSchema.describe("The person to change."),
    patch: personUpdateSchema.describe(
      "Only the fields to change. Left out keeps a value; null or an empty string clears it.",
    ),
  }),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    await requirePerson(ctx, input.personId);
    const person = await ctx.db.person.update({
      where: { id: input.personId },
      data: {
        ...input.patch,
        ...(input.patch.commStyle ? { commStyle: input.patch.commStyle } : {}),
      },
    });
    return { person };
  },
});

export const archiveTool = defineTool({
  name: "people.archive",
  title: "Archive a person",
  kind: "write",
  summary:
    "Moves a person out of the active list, or back in. The owner's own record cannot be archived.",
  input: z.object({
    personId: idSchema.describe("The person to move."),
    archived: z
      .boolean()
      .default(true)
      .describe("true moves them out of the active list, false brings them back."),
  }),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    const person = await requirePerson(ctx, input.personId);
    if (person.isSelf) {
      throw new ToolError("refused", "Your own record cannot be archived.");
    }

    const updated = await ctx.db.person.update({
      where: { id: input.personId },
      data: { archived: input.archived },
      select: { id: true, displayName: true, archived: true },
    });
    return { person: updated };
  },
});

export const addNoteTool = defineTool({
  name: "people.add_note",
  title: "Add a note",
  kind: "write",
  summary:
    "Writes a note against a person or an event. The body is a Tiptap document.",
  input: noteCreateSchema,
  personIdOf: (input) => input.personId ?? null,
  async handler(ctx, input) {
    if (input.personId) await requirePerson(ctx, input.personId);

    const note = await ctx.db.note.create({
      data: {
        personId: input.personId ?? null,
        eventId: input.eventId ?? null,
        body: jsonValue(input.body),
        // What note_fts indexes. A trigger cannot walk a Tiptap tree, so the
        // plain text is written beside the document on every write.
        searchText: noteSearchText(input.body),
        occurredAt: input.occurredAt,
        pinned: input.pinned,
        ...(input.tagIds.length
          ? { tags: { connect: input.tagIds.map((id) => ({ id })) } }
          : {}),
      },
      include: { tags: { orderBy: { name: "asc" } } },
    });

    return { note };
  },
});

/**
 * An event, with every participant resolved to a person that already exists.
 *
 * A bare name is matched against displayName, case insensitively, and a name
 * that matches nobody comes back in `unmatched` with whatever near misses the
 * silo holds. Nothing is written in that case, not even the event: a caller
 * that wanted the other people on the row would otherwise get a half logged
 * evening and no way to tell.
 */
export const logInteractionTool = defineTool({
  name: "people.log_interaction",
  title: "Log an interaction",
  kind: "write",
  summary:
    "Logs something that happened, with who was there. durationDays is how many days it lasted (a trip or a stay together counts for more than an evening); type WORK counts for less. Returns unmatched names rather than inventing people.",
  input: eventBaseSchema,
  async handler(ctx, input) {
    const resolved: Array<{ personId: string; role: string | null; sentiment: number | null }> = [];
    const unmatched: Array<{ name: string; candidates: Array<{ id: string; displayName: string }> }> = [];
    const seen = new Set<string>();

    for (const participant of input.participants) {
      let personId = participant.personId ?? null;

      if (!personId) {
        const name = (participant.name ?? "").trim();
        const match = await ctx.db.person.findFirst({
          where: { displayName: { equals: name } },
          select: { id: true },
        });

        if (match) {
          personId = match.id;
        } else {
          const candidates = await ctx.db.person.findMany({
            where: { displayName: { contains: name } },
            select: { id: true, displayName: true },
            take: 5,
          });
          unmatched.push({ name, candidates });
          continue;
        }
      } else {
        await requirePerson(ctx, personId);
      }

      if (seen.has(personId)) continue;
      seen.add(personId);
      resolved.push({
        personId,
        role: participant.role ?? null,
        sentiment: participant.sentiment ?? null,
      });
    }

    if (unmatched.length > 0) {
      return {
        written: false as const,
        unmatched,
        hint: "Add these people with people.create, or pass a personId, then log the interaction again. Nothing was written.",
      };
    }

    const event = await ctx.db.$transaction(async (tx) => {
      return tx.event.create({
        data: {
          title: input.title,
          type: input.type,
          occurredAt: input.occurredAt,
          location: input.location ?? null,
          ...(input.description ? { description: jsonValue(input.description) } : {}),
          sentiment: input.sentiment,
          weight: input.weight,
          durationDays: input.durationDays,
          participants: {
            createMany: {
              data: resolved.map((participant) => ({
                personId: participant.personId,
                role: participant.role,
                sentiment: participant.sentiment,
              })),
            },
          },
        },
        select: { id: true, title: true, occurredAt: true },
      });
    });

    // Scoring is cheap at this scale, so links are rebuilt inline, after the
    // transaction commits and before anything is emitted.
    const personIds = resolved.map((participant) => participant.personId);
    const recompute = await recomputeForPeople(ctx.db, personIds, ctx.now, scoring(ctx));

    await ctx.ports.bus.emit("people.interaction.logged", {
      eventId: event.id,
      personIds,
      occurredAt: event.occurredAt.toISOString(),
    });

    return { written: true as const, event, personIds, recompute, unmatched: [] };
  },
});

/**
 * Changes an occasion that is already logged: its title, its date, how long it
 * lasted, who was there. Fields left out stay as they are. A participants list
 * replaces the old one whole, and every pair the occasion touched, before or
 * after, is rescored.
 */
export const updateEventTool = defineTool({
  name: "people.update_event",
  title: "Edit an occasion",
  kind: "write",
  summary:
    "Edits a logged occasion: title, type, date, how many days it lasted, place, sentiment, weight, or who was there. Fields left out are kept; a participants list replaces the old one. Closeness is rescored for everyone it touched.",
  input: z.object({
    eventId: idSchema.describe("The occasion to edit, from people.timeline or people.activity."),
    title: z
      .string()
      .trim()
      .min(1, "A title is required")
      .max(200)
      .optional()
      .describe("A new title."),
    type: EventType.optional().describe("A new kind. WORK counts for a quarter toward closeness."),
    occurredAt: dateTimeSchema
      .optional()
      .describe("When it started: an ISO date-time, or YYYY-MM-DD for a day."),
    durationDays: durationDaysSchema
      .optional()
      .describe("How many days it lasted, 1 to 365."),
    location: optionalText.describe("Where it happened. Null clears it."),
    sentiment: sentimentSchema
      .optional()
      .describe("How it went: -2 bad, -1 tense, 0 neutral, 1 good, 2 great."),
    weight: weightSchema.optional().describe("How much it mattered, 1 to 3."),
    /** Everyone who was there, by id: people.search gives them. Replaces the old list. */
    participants: z
      .array(
        z.object({
          personId: idSchema.describe("Someone who was there."),
          role: optionalText.describe("Their part in it, such as host."),
          sentiment: sentimentSchema
            .nullish()
            .describe("How it went for them, -2 to 2, when it differs from the occasion's."),
        }),
      )
      .min(1, "An occasion needs someone who was there")
      .max(50)
      .optional()
      .describe(
        "Everyone who was there, the owner included. Replaces the whole list, so include the people already on it.",
      ),
  }),
  async handler(ctx, input) {
    const before = await ctx.db.event.findUnique({
      where: { id: input.eventId },
      select: { id: true, participants: { select: { personId: true } } },
    });
    if (!before) throw new ToolError("not_found", `No occasion with id "${input.eventId}"`);

    const participants = input.participants
      ? [...new Map(input.participants.map((entry) => [entry.personId, entry])).values()]
      : null;
    for (const participant of participants ?? []) await requirePerson(ctx, participant.personId);

    const event = await ctx.db.$transaction(async (tx) => {
      if (participants) {
        await tx.eventParticipant.deleteMany({ where: { eventId: input.eventId } });
        await tx.eventParticipant.createMany({
          data: participants.map((participant) => ({
            eventId: input.eventId,
            personId: participant.personId,
            role: participant.role ?? null,
            sentiment: participant.sentiment ?? null,
          })),
        });
      }
      return tx.event.update({
        where: { id: input.eventId },
        data: {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.type === undefined ? {} : { type: input.type }),
          ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
          ...(input.durationDays === undefined ? {} : { durationDays: input.durationDays }),
          ...(input.location === undefined ? {} : { location: input.location }),
          ...(input.sentiment === undefined ? {} : { sentiment: input.sentiment }),
          ...(input.weight === undefined ? {} : { weight: input.weight }),
        },
        select: {
          id: true,
          title: true,
          type: true,
          occurredAt: true,
          durationDays: true,
          participants: { select: { personId: true } },
        },
      });
    });

    // Pairs that lost someone are rescored as well as the ones that remain.
    const personIds = [
      ...new Set([
        ...before.participants.map((participant) => participant.personId),
        ...event.participants.map((participant) => participant.personId),
      ]),
    ];
    const recompute = await recomputeForPeople(ctx.db, personIds, ctx.now, scoring(ctx));

    return { event, recompute };
  },
});

const contactInput = z.object({
  id: idSchema.optional().describe("An existing row's id, to change it. Left out adds a row."),
  kind: z.enum(["EMAIL", "PHONE", "SOCIAL", "OTHER"]).describe("What sort of contact this is."),
  platform: optionalText.describe("For SOCIAL, the platform, such as instagram."),
  value: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .describe("The address, number or handle itself."),
  url: optionalUrl.describe("A link to it, such as the profile page."),
  isPrimary: z.boolean().default(false).describe("The one to use first of its kind."),
  label: optionalText.describe("A label such as Work or Home."),
  /** Who is writing this row. MANUAL means a human typed it. */
  source: ContactSource.default("MANUAL").describe(
    "Who is writing this row: MANUAL when the owner gave it, ASSISTANT when you found it.",
  ),
  sourceUrl: optionalUrl.describe("Where it was found, when it came from a page."),
  confidence: ContactConfidence.nullish().describe("How sure the value is right, when found rather than given."),
});

export const setContactsTool = defineTool({
  name: "people.set_contacts",
  title: "Set contact channels",
  kind: "write",
  summary:
    "Writes a person's contact rows. A manual edit of a value drops the citations that came with it, and nothing here marks a row as verified.",
  input: z.object({
    personId: idSchema.describe("The person the contacts belong to."),
    contacts: z.array(contactInput).max(50).describe("The rows to add or change."),
    /** Deletes the rows this call did not mention. */
    replace: z
      .boolean()
      .default(false)
      .describe("true deletes the person's rows this call does not mention."),
  }),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    await requirePerson(ctx, input.personId);

    const written: string[] = [];

    await ctx.db.$transaction(async (tx) => {
      for (const contact of input.contacts) {
        const existing = contact.id
          ? await tx.contactChannel.findUnique({ where: { id: contact.id } })
          : null;

        if (contact.id && !existing) {
          throw new ToolError("not_found", `No contact channel with id "${contact.id}"`);
        }
        if (existing && existing.personId !== input.personId) {
          throw new ToolError("refused", "That contact channel belongs to someone else.");
        }

        // One validator for every caller: the UI posts what was typed, a model
        // posts what it read, and both land as the canonical value with the
        // profile URL derived from it rather than from what was pasted.
        const normalised = normaliseContactValue(
          contact.kind,
          contact.platform,
          contact.value,
        );
        if (!normalised.ok) {
          throw new ToolError("invalid_input", normalised.message);
        }

        // A changed value is no longer the one an assistant proposed and the
        // user stood behind, so the provenance that came with it stops
        // applying. verifiedAt is the user's own act and no tool sets it.
        const valueChanged = existing !== null && existing.value !== normalised.value;
        const manual = contact.source === "MANUAL";
        const citations =
          manual && valueChanged
            ? { sourceUrl: null, confidence: null, verifiedAt: null }
            : {
                sourceUrl: contact.sourceUrl ?? null,
                confidence: contact.confidence ?? null,
                ...(valueChanged ? { verifiedAt: null } : {}),
              };

        const data = {
          kind: contact.kind,
          platform: contact.platform ?? null,
          value: normalised.value,
          // A derived address wins over a pasted one. A platform with no public
          // profile URL, such as Signal, leaves whatever the caller gave.
          url: normalised.url ?? contact.url ?? null,
          isPrimary: contact.isPrimary,
          label: contact.label ?? null,
          source: contact.source,
          ...citations,
        };

        if (contact.isPrimary) {
          await tx.contactChannel.updateMany({
            where: {
              personId: input.personId,
              isPrimary: true,
              ...(existing ? { NOT: { id: existing.id } } : {}),
            },
            data: { isPrimary: false },
          });
        }

        const row = existing
          ? await tx.contactChannel.update({ where: { id: existing.id }, data })
          : await tx.contactChannel.create({
              data: { personId: input.personId, ...data },
            });
        written.push(row.id);
      }

      if (input.replace) {
        await tx.contactChannel.deleteMany({
          where: { personId: input.personId, id: { notIn: written } },
        });
      }
    });

    const contacts = await ctx.db.contactChannel.findMany({
      where: { personId: input.personId },
      orderBy: [{ isPrimary: "desc" }, { kind: "asc" }],
    });
    return { personId: input.personId, contacts };
  },
});

/** Sage for a like, crimson for an allergy, ochre for a dislike. */
const DEFAULT_TAG_COLOURS: Record<z.infer<typeof TagKind>, string> = {
  INTEREST: "#6f9a7e",
  ALLERGY: "#b3162f",
  DISLIKE: "#c8955a",
};

const tagListInput = z.array(z.string().trim().min(1).max(80)).max(100).optional();
const tagList = (what: string) =>
  tagListInput.describe(`${what}, by name. Left out leaves this kind as it is.`);

export const setTagsTool = defineTool({
  name: "people.set_tags",
  title: "Set interests, allergies and dislikes",
  kind: "write",
  summary:
    "Sets the tag membership of the kinds you pass, by name. Replaces it by default; with mode add, adds to what is there. A name that is not a tag yet becomes one.",
  input: z.object({
    personId: idSchema.describe("The person to tag."),
    /**
     * add leaves what is there alone. A proposal drafted before another one
     * was confirmed must not wipe it, so drafts use add.
     */
    mode: z
      .enum(["replace", "add"])
      .default("replace")
      .describe("replace sets each kind passed to exactly this list; add keeps what is there."),
    interests: tagList("Things they like"),
    allergies: tagList("Allergies and things they cannot eat"),
    dislikes: tagList("Things they dislike or avoid"),
  }),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    await requirePerson(ctx, input.personId);

    const kinds = [
      ["INTEREST", "interests", input.interests],
      ["ALLERGY", "allergies", input.allergies],
      ["DISLIKE", "dislikes", input.dislikes],
    ] as const;

    await ctx.db.$transaction(async (tx) => {
      for (const [kind, relation, names] of kinds) {
        if (names === undefined) continue;

        const ids: string[] = [];
        for (const name of [...new Set(names)]) {
          const tag = await tx.tag.upsert({
            where: { kind_name: { kind, name } },
            update: {},
            create: { kind, name, colour: DEFAULT_TAG_COLOURS[kind] },
            select: { id: true },
          });
          ids.push(tag.id);
        }

        await tx.person.update({
          where: { id: input.personId },
          data: {
            [relation]:
              input.mode === "add"
                ? { connect: ids.map((id) => ({ id })) }
                : { set: ids.map((id) => ({ id })) },
          },
        });
      }
    });

    const person = await ctx.db.person.findUnique({
      where: { id: input.personId },
      select: {
        id: true,
        interests: { orderBy: { name: "asc" } },
        allergies: { orderBy: { name: "asc" } },
        dislikes: { orderBy: { name: "asc" } },
      },
    });
    return { person };
  },
});

export const setCirclesTool = defineTool({
  name: "people.set_circles",
  title: "Set circles",
  kind: "write",
  summary:
    "Replaces which circles a person belongs to, by name. A name that is not a circle yet becomes one.",
  input: z.object({
    personId: idSchema.describe("The person to place."),
    circles: z
      .array(z.string().trim().min(1).max(80))
      .max(50)
      .describe("Every circle they belong to, by name, such as University or Climbing. Replaces the list."),
  }),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    await requirePerson(ctx, input.personId);

    await ctx.db.$transaction(async (tx) => {
      const ids: string[] = [];
      for (const name of [...new Set(input.circles)]) {
        const circle = await tx.circle.upsert({
          where: { name },
          update: {},
          create: { name, colour: avatarColorFor(name) },
          select: { id: true },
        });
        ids.push(circle.id);
      }

      await tx.person.update({
        where: { id: input.personId },
        data: { circles: { set: ids.map((id) => ({ id })) } },
      });
    });

    const person = await ctx.db.person.findUnique({
      where: { id: input.personId },
      select: { id: true, circles: { orderBy: { name: "asc" } } },
    });
    return { person };
  },
});

export const setCustomValuesTool = defineTool({
  name: "people.set_custom_values",
  title: "Set custom field values",
  kind: "write",
  summary:
    "Writes values for the fields people.fields lists. A null value clears one. An unknown key is refused rather than invented.",
  input: z.object({
    personId: idSchema.describe("The person the values belong to."),
    values: z
      .array(
        z.object({
          key: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .describe("A field key from people.fields."),
          value: z
            .unknown()
            .describe("The value, shaped for the field's type. null clears it."),
        }),
      )
      .max(100)
      .describe("The values to write."),
  }),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    await requirePerson(ctx, input.personId);

    const written: Array<{ key: string; cleared: boolean }> = [];

    await ctx.db.$transaction(async (tx) => {
      for (const entry of input.values) {
        const field = await tx.fieldDefinition.findUnique({
          where: { key: slugify(entry.key) },
          select: { id: true, key: true },
        });
        if (!field) {
          throw new ToolError(
            "not_found",
            `No field definition with key "${entry.key}". people.fields lists the keys this silo defines.`,
          );
        }

        const where = {
          personId_fieldDefinitionId: {
            personId: input.personId,
            fieldDefinitionId: field.id,
          },
        };

        if (entry.value === null || entry.value === undefined) {
          await tx.customValue.deleteMany({
            where: { personId: input.personId, fieldDefinitionId: field.id },
          });
          written.push({ key: field.key, cleared: true });
          continue;
        }

        const value = jsonValue(entry.value);
        await tx.customValue.upsert({
          where,
          update: { value },
          create: {
            personId: input.personId,
            fieldDefinitionId: field.id,
            value,
          },
        });
        written.push({ key: field.key, cleared: false });
      }
    });

    return { personId: input.personId, written };
  },
});

export const setFieldsTool = defineTool({
  name: "people.set_fields",
  title: "Set field definitions",
  kind: "write",
  summary:
    "Defines or changes the custom fields. The key is slugified from the label when it is left out.",
  input: z.object({
    fields: z
      .array(
        fieldDefinitionBaseSchema.extend({
          id: idSchema.optional().describe("An existing field's id, to change it. Left out adds one."),
        }),
      )
      .min(1)
      .max(100)
      .describe("The fields to define or change."),
  }),
  async handler(ctx, input) {
    const written: string[] = [];

    await ctx.db.$transaction(async (tx) => {
      for (const field of input.fields) {
        const key = slugify(field.key ?? field.label);
        if (field.type === "SELECT" && field.options.length === 0) {
          throw new ToolError("invalid_input", `Field "${key}" is a SELECT with no options.`);
        }

        const data = {
          key,
          label: field.label,
          type: field.type,
          options: jsonValue(field.options),
          scope: field.scope,
          order: field.order,
        };

        const row = field.id
          ? await tx.fieldDefinition.update({ where: { id: field.id }, data })
          : await tx.fieldDefinition.upsert({
              where: { key },
              update: data,
              create: data,
            });
        written.push(row.id);
      }
    });

    const fields = await ctx.db.fieldDefinition.findMany({
      orderBy: [{ order: "asc" }, { label: "asc" }],
    });
    return { fields, writtenCount: written.length };
  },
});

export const setFavourTool = defineTool({
  name: "people.set_favour",
  title: "Set a favour",
  kind: "write",
  summary:
    "Records who owes whom, or settles one. Pass a favourId to change an existing row.",
  input: z
    .object({
      personId: idSchema.describe("The other person in the favour."),
      favourId: idSchema
        .optional()
        .describe("An existing favour, to change or settle it. Left out records a new one."),
      direction: FavourDirection.optional().describe(
        "Who owes whom. Required for a new favour.",
      ),
      description: z
        .string()
        .trim()
        .min(1)
        .max(280)
        .optional()
        .describe("What the favour was. Required for a new favour."),
      settled: z.boolean().optional().describe("true once it has been returned."),
    })
    .refine(
      (value) => value.favourId !== undefined || (value.direction && value.description),
      {
        message: "A new favour needs a direction and a description",
        path: ["description"],
      },
    ),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    await requirePerson(ctx, input.personId);

    if (!input.favourId) {
      const favour = await ctx.db.favour.create({
        data: {
          personId: input.personId,
          direction: input.direction!,
          description: input.description!,
          settledAt: input.settled ? ctx.now : null,
        },
      });
      return { favour };
    }

    const existing = await ctx.db.favour.findUnique({ where: { id: input.favourId } });
    if (!existing || existing.personId !== input.personId) {
      throw new ToolError("not_found", `No favour with id "${input.favourId}" for that person`);
    }

    const favour = await ctx.db.favour.update({
      where: { id: input.favourId },
      data: {
        ...(input.direction ? { direction: input.direction } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.settled === undefined
          ? {}
          : { settledAt: input.settled ? ctx.now : null }),
      },
    });
    return { favour };
  },
});

export const setLinkTool = defineTool({
  name: "people.set_link",
  title: "Curate a link",
  kind: "write",
  summary:
    "Writes the human half of a link: the tie, a manual score, pinned, notes. The tie is who they are to each other (FAMILY, PARTNER, CLOSE_FRIEND, FRIEND, COLLEAGUE, ACQUAINTANCE, KNOWS_OF, ESTRANGED) and sets how slowly their closeness fades, so set it whenever a conversation makes it plain; changing it rescores the pair. The derived score itself is a cache and no tool can write it.",
  input: z.object({
    aPersonId: idSchema.describe(
      "One side of the link. Use the owner's id (people.self) to set who someone is to them.",
    ),
    bPersonId: idSchema.describe("The other side of the link."),
    tie: TieType.optional().describe(
      "Who they are to each other. FAMILY and PARTNER fade slowest, COLLEAGUE fastest.",
    ),
    /** Overrides the derived score for readers. Null hands it back. */
    manualScore: z
      .number()
      .int()
      .min(-100)
      .max(100)
      .nullish()
      .describe("Shown instead of the derived score, -100 to 100, only when the owner asks. null removes it."),
    pinned: z.boolean().optional().describe("Draws the link in the graph even when its score is below the threshold."),
    notes: optionalText.describe("The owner's notes on this connection."),
  }),
  async handler(ctx, input) {
    if (input.aPersonId === input.bPersonId) {
      throw new ToolError("refused", "A person cannot be linked to themselves.");
    }
    await requirePerson(ctx, input.aPersonId);
    await requirePerson(ctx, input.bPersonId);

    // Stored with the canonical ordering the unique constraint expects.
    const key =
      input.aPersonId < input.bPersonId
        ? { aPersonId: input.aPersonId, bPersonId: input.bPersonId }
        : { aPersonId: input.bPersonId, bPersonId: input.aPersonId };

    const data = {
      ...(input.tie ? { tie: input.tie } : {}),
      ...(input.manualScore === undefined ? {} : { manualScore: input.manualScore }),
      ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
    };

    let link = await ctx.db.link.upsert({
      where: { aPersonId_bPersonId: key },
      update: data,
      create: { ...key, ...data },
      include: { stat: true },
    });

    // The tie sets how fast closeness fades, so the cached score moves with it.
    if (input.tie) {
      await recomputePairs(ctx.db, [key], ctx.now, scoring(ctx));
      link = await ctx.db.link.findUniqueOrThrow({
        where: { aPersonId_bPersonId: key },
        include: { stat: true },
      });
    }

    return { link };
  },
});

export const importChatTool = defineTool({
  name: "people.import_chat",
  title: "Import a chat export",
  kind: "write",
  summary:
    "Parses an exported chat and stores it whole. Pass the chat as text, or pass filePath to read a WhatsApp .txt or .zip export from disk (preferred for anything over about 50 KB). Re-importing a chat with the same person rewrites that conversation rather than duplicating it, so never split a chat into parts. Mappings made by hand are carried across.",
  input: importChatSchema,
  async handler(ctx, input) {
    const { text, filePath, ...rest } = input;
    if (Boolean(text) === Boolean(filePath)) {
      throw new ToolError("invalid_input", "Provide exactly one of text or filePath.");
    }
    const options = { messageChunk: ctx.config.messageChunk };

    if (filePath) {
      const file = await ctx.ports.connectors.readChatExport(filePath);
      return importChatExport(
        ctx.db,
        { ...rest, text: file.text, fileName: rest.fileName ?? file.fileName },
        options,
      );
    }
    return importChatExport(ctx.db, { ...rest, text: text! }, options);
  },
});

export const mapSenderTool = defineTool({
  name: "people.map_sender",
  title: "Map a chat sender",
  kind: "write",
  summary:
    "Binds a sender name in an imported chat to a person, and backfills their messages.",
  input: z
    .object({
      conversationId: idSchema.describe("The imported chat, from people.import_chat."),
    })
    .and(mapSenderSchema),
  personIdOf: (input) => input.personId,
  async handler(ctx, input) {
    const result = await mapChatSender(
      ctx.db,
      input.conversationId,
      input.senderName,
      input.personId,
    );
    if (!result) {
      throw new ToolError(
        "not_found",
        "That conversation has no such sender, or that person does not exist.",
      );
    }
    return result;
  },
});

export const setResolversTool = defineTool({
  name: "people.set_resolvers",
  title: "Set the avatar resolvers",
  kind: "write",
  summary:
    "Replaces the list of sources a picture may be fetched from. Templates are checked: https only, no credentials, and a placeholder that gets filled in.",
  input: z.object({
    resolvers: avatarResolverListSchema.describe(
      "The whole list of picture sources, in the order they are tried. Replaces the current list.",
    ),
  }),
  async handler(ctx, input) {
    const config = await ctx.ports.settings.set({ avatarResolvers: input.resolvers });
    return { resolvers: config.avatarResolvers };
  },
});

export const writeTools: ToolDefinition<never, unknown>[] = [
  createTool,
  updateTool,
  archiveTool,
  addNoteTool,
  logInteractionTool,
  updateEventTool,
  setContactsTool,
  setTagsTool,
  setCirclesTool,
  setCustomValuesTool,
  setFieldsTool,
  setFavourTool,
  setLinkTool,
  importChatTool,
  mapSenderTool,
  setResolversTool,
] as unknown as ToolDefinition<never, unknown>[];
