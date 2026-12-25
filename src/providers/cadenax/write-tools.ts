import { z } from 'zod';

import type { ProviderErrorCode } from '../../core/errors';
import { toolFactory, type ToolDefinition, type ToolOutcome } from '../../core/tool';
import type { AuthedRequest, CadenaxClient, CadenaxWrite } from './client';
import type { CadenaxContext } from './context';
import { unwrapCadenax } from './errors';
import { SLUG } from './manifest';
import { AUDIENCE, CLIENT_RECORDS, isoDate, objectId } from './schemas';

/**
 * The write tools of Cadenax: a reservation, a contract, a delivery order, a client company and its
 * contacts, each done for a named member of Cofinet's staff. Wire: `docs/design/cadenax-provider/api-contract.md`
 * › Writes (Observed for the reservation create and cancel; the rest Documented from Cadenax's OpenAPI
 * and source, and said so there).
 *
 * - **Who.** `actingUserId` is a required argument the consumer fills in (`actingUserField`); it travels
 *   as `X-Acting-User`. Cadenax checks it before anything else and records it as the author.
 * - **Once.** Each create also takes `idempotencyKey` (`idempotencyKeyField`), sent as
 *   `Idempotency-Key`. Cadenax's ledger replays the stored answer for the same key, request and author
 *   within 24 hours. This adapter keeps no ledger and never retries (ADR 0015).
 * - **Where.** The office is the connection's, in the query of every write, never an argument.
 * - **Nothing is deleted.** Cancel and close are Cadenax's own soft actions.
 */
const tool = toolFactory<CadenaxContext>();

const actingUserId = objectId.describe(
  'The Cadenax id of the staff member this is done for. Supplied by the platform from who is ' +
    'asking; never invent it and never ask the customer for it.',
);

const idempotencyKey = z
  .string()
  .regex(/^[\x21-\x7E]{16,128}$/, '16 to 128 printable characters, no spaces')
  .describe(
    'A key that identifies this one request. Supplied by the platform; the same key with the same ' +
      'request returns the existing record.',
  );

/** The sentence every create's description and `ok` message carries. */
const REPEAT_NOTE =
  'The same request by the same person within 24 hours returns the existing record, not a second one.';

const priceGuard = z
  .object({
    confirmed: z.literal(true),
    reason: z.string().trim().min(5).max(500),
  })
  .strict()
  .describe(
    'Only after a person has seen a refusal for a price at or under 1 per kg or at or under the lot ' +
      'cost (`PRICE_REVIEW_REQUIRED`) and decided to go ahead: `confirmed: true` and their reason.',
  );

/** A date or a date-time Cadenax accepts: `YYYY-MM-DD` or a full ISO 8601 instant. */
const dateOrInstant = z
  .string()
  .trim()
  .refine(
    (s) =>
      /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(s) && !Number.isNaN(Date.parse(s)),
    {
      message: 'Use an ISO 8601 date (YYYY-MM-DD) or date-time',
    },
  );

const text = (max: number) => z.string().trim().min(1).max(max);

const lotAllocation = z
  .object({
    lotId: objectId,
    allocatedPackages: z
      .number()
      .int()
      .min(1)
      .describe(
        'Whole packages (bags) of the lot, not kilograms: kilograms are packages × the lot bag size.',
      ),
    pricePerKg: z.number().min(0.01).describe('Price per kg, at least 0.01.'),
    contractId: objectId
      .optional()
      .describe('The contract this allocation executes. Exclusive with `spot`.'),
    spot: z
      .boolean()
      .optional()
      .describe(
        '`true` when the allocation has no contract behind it. Exclusive with `contractId`.',
      ),
  })
  .strict();

const deliveryItem = z
  .object({
    reservationId: objectId,
    allocationId: objectId.describe(
      'The `_id` of the allocation inside the reservation `lotAllocations`.',
    ),
    quantityKg: z.number().min(0.01),
    notes: text(500).optional(),
  })
  .strict();

type Writer = (
  args: Record<string, unknown>,
) => Omit<CadenaxWrite, 'office' | 'actingUserId' | 'idempotencyKey'>;

/** Drops every place a value that must not travel could have been echoed back. */
function redact(outcome: ToolOutcome, secrets: readonly string[]): ToolOutcome {
  if (outcome.ok) return outcome;
  let message = outcome.message;
  for (const secret of secrets) message = message.split(secret).join('[redacted]');
  return { ok: false, code: outcome.code as ProviderErrorCode, message };
}

export function buildCadenaxWriteTools(
  client: CadenaxClient,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- erased input type (heterogeneous tool collection)
): ReadonlyArray<ToolDefinition<any, CadenaxContext>> {
  /** The one path of every write: build it, send it once, unwrap it through the one unwrap. */
  async function run(
    args: { actingUserId: string; idempotencyKey?: string },
    ctx: { office: string; request: AuthedRequest },
    write: ReturnType<Writer>,
    operation: string,
    message: string,
  ): Promise<ToolOutcome> {
    const res = await client.write(
      {
        ...write,
        office: ctx.office,
        actingUserId: args.actingUserId,
        ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
      },
      ctx.request,
    );
    const outcome = unwrapCadenax(res, operation);
    const secrets = [args.actingUserId, ...(args.idempotencyKey ? [args.idempotencyKey] : [])];
    const redacted = redact(outcome, secrets);
    return redacted.ok ? { ...redacted, message } : redacted;
  }

  const base = {
    audience: AUDIENCE,
    identityPolicy: CLIENT_RECORDS,
    actingUserField: 'actingUserId',
  } as const;
  const create = { ...base, idempotencyKeyField: 'idempotencyKey' } as const;

  return [
    // -----------------------------------------------------------------------
    // Reservations
    // -----------------------------------------------------------------------
    tool({
      ...create,
      name: `mcp_${SLUG}_create_reservation`,
      confirmation: 'write',
      description:
        "Reserve coffee for a client company in the connection's office: one or more lot " +
        'allocations, each in whole packages at a price per kg, tied to a contract or declared ' +
        '`spot`. Cadenax refuses more packages than the lot has (`INSUFFICIENT_LOT_STOCK`) and a ' +
        'price at or under 1 per kg or at or under the lot cost (`PRICE_REVIEW_REQUIRED`) unless ' +
        'a person confirms it with `priceGuard`. The client needs a portfolio (Cartera) in the ' +
        `office and an earlier transaction there. ${REPEAT_NOTE}`,
      input: z
        .object({
          actingUserId,
          idempotencyKey,
          clientId: objectId.describe('The `_id` of the client company.'),
          lotAllocations: z.array(lotAllocation).min(1).max(20),
          contactId: objectId.optional(),
          notes: text(1000).optional(),
          expiryDate: isoDate
            .optional()
            .describe('Cadenax sets 90 days from creation when omitted.'),
          expectedDeliveryDate: isoDate.optional(),
          priceGuard: priceGuard.optional(),
        })
        .strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'POST',
            segments: ['reservations'],
            body: {
              clientId: a.clientId,
              lotAllocations: a.lotAllocations,
              contactId: a.contactId,
              notes: a.notes,
              expiryDate: a.expiryDate,
              expectedDeliveryDate: a.expectedDeliveryDate,
              priceGuard: a.priceGuard,
            },
          },
          'create reservation',
          `Reservation recorded. ${REPEAT_NOTE}`,
        ),
    }),

    tool({
      ...base,
      name: `mcp_${SLUG}_update_reservation`,
      confirmation: 'write',
      description:
        "Change a reservation of the connection's office: its expiry date, its expected delivery " +
        'date or its notes. It does not change quantities or lots; to give coffee back, cancel the ' +
        'reservation. Send at least one field.',
      input: z
        .object({
          actingUserId,
          reservationId: objectId,
          expiryDate: isoDate.optional(),
          expectedDeliveryDate: isoDate.optional(),
          notes: text(1000).optional(),
        })
        .strict()
        .refine(
          (a) =>
            a.expiryDate !== undefined ||
            a.expectedDeliveryDate !== undefined ||
            a.notes !== undefined,
          { message: 'Send at least one of expiryDate, expectedDeliveryDate or notes' },
        ),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'PATCH',
            segments: ['reservations', a.reservationId],
            body: {
              expiryDate: a.expiryDate,
              expectedDeliveryDate: a.expectedDeliveryDate,
              notes: a.notes,
            },
          },
          'update reservation',
          'Reservation updated.',
        ),
    }),

    tool({
      ...base,
      name: `mcp_${SLUG}_cancel_reservation`,
      confirmation: 'sensitive',
      description:
        "Cancel a reservation of the connection's office. This is Cadenax's own cancel, not a hard " +
        'delete: the reservation stays on record as `cancelled` and its coffee returns to the lot. ' +
        'Cadenax refuses a reservation that is already cancelled or fulfilled, and one that an ' +
        'order with a payment applied still uses (`ORDERS_BLOCK_CANCELLATION`). Takes no ' +
        'idempotency key: a repeat is refused, not duplicated.',
      input: z
        .object({ actingUserId, reservationId: objectId, reason: text(500).optional() })
        .strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'DELETE',
            segments: ['reservations', a.reservationId],
            ...(a.reason !== undefined ? { body: { reason: a.reason } } : {}),
          },
          'cancel reservation',
          'Reservation cancelled; it stays on record as cancelled.',
        ),
    }),

    // -----------------------------------------------------------------------
    // Contracts
    // -----------------------------------------------------------------------
    tool({
      ...create,
      name: `mcp_${SLUG}_create_contract`,
      confirmation: 'write',
      description:
        "Create a volume contract for a client in the connection's office: product, packaging, " +
        'number of packages, price per kg and period. `status: projected` records a forecast ' +
        'without a confirmed price; leave it out for a signed (active) contract, which needs ' +
        'a price. Creating a contract creates no deliveries. Cadenax refuses a key that carries a ' +
        `list price floor (\`FLOORED_KEY_CANNOT_WRITE_CONTRACTS\`). ${REPEAT_NOTE}`,
      input: z
        .object({
          actingUserId,
          idempotencyKey,
          clientId: objectId,
          contactId: objectId,
          productId: objectId,
          packageTypeCode: text(64).describe('Cadenax package type code, e.g. `BAG_70KG`.'),
          totalPackages: z.number().int().min(1),
          pricePerKg: z
            .number()
            .min(0.01)
            .optional()
            .describe('Required unless `status` is `projected`.'),
          startDate: isoDate,
          endDate: isoDate.optional(),
          modality: z.enum(['fixed', 'allocated']).optional(),
          status: z.enum(['active', 'projected']).optional(),
          notes: text(1000).optional(),
        })
        .strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'POST',
            segments: ['contracts'],
            body: {
              clientId: a.clientId,
              contactId: a.contactId,
              productId: a.productId,
              packageTypeCode: a.packageTypeCode,
              totalPackages: a.totalPackages,
              pricePerKg: a.pricePerKg,
              startDate: a.startDate,
              endDate: a.endDate,
              modality: a.modality,
              status: a.status,
              notes: a.notes,
            },
          },
          'create contract',
          `Contract recorded. ${REPEAT_NOTE}`,
        ),
    }),

    tool({
      ...base,
      name: `mcp_${SLUG}_close_contract`,
      confirmation: 'sensitive',
      description:
        "Close a contract of the connection's office because it was fulfilled: Cadenax's own " +
        'completion, which sets its status to `completed`. It leaves the contract’s scheduled ' +
        'deliveries untouched and is not a delete; the contract stays on record and a person can ' +
        'reopen it in Cadenax. If the client backed out, use `mcp_cadenax_cancel_contract` ' +
        'instead. (`completed` is read from Cadenax’s update validator; its OpenAPI body schema ' +
        'does not list `status`.) Takes no idempotency key.',
      input: z.object({ actingUserId, contractId: objectId }).strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          { method: 'PUT', segments: ['contracts', a.contractId], body: { status: 'completed' } },
          'close contract',
          'Contract closed; it stays on record as completed.',
        ),
    }),

    tool({
      ...base,
      name: `mcp_${SLUG}_cancel_contract`,
      confirmation: 'sensitive',
      description:
        "Cancel a contract of the connection's office because the client backed out. This is " +
        'Cadenax’s own cancel, not a hard delete: the contract stays on record as `cancelled`. It ' +
        'ALSO cancels every scheduled delivery of the contract. If the contract was fulfilled, use ' +
        '`mcp_cadenax_close_contract` instead. A reason is required. Takes no idempotency key: a ' +
        'repeat is refused, not duplicated.',
      input: z.object({ actingUserId, contractId: objectId, reason: text(500) }).strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'POST',
            segments: ['contracts', a.contractId, 'cancel'],
            // Cadenax demands `confirmAction: true` beside the reason; the call itself was confirmed
            // by the consumer under the tool's `sensitive` class.
            body: { reason: a.reason, confirmAction: true },
          },
          'cancel contract',
          'Contract cancelled; it stays on record as cancelled, with its scheduled deliveries cancelled.',
        ),
    }),

    // -----------------------------------------------------------------------
    // Delivery orders
    // -----------------------------------------------------------------------
    tool({
      ...create,
      name: `mcp_${SLUG}_create_delivery_order`,
      confirmation: 'sensitive',
      description:
        "Create a delivery order for a client in the connection's office from the allocations of " +
        'its reservations: for each item, the reservation, the allocation (its `_id` inside the ' +
        'reservation `lotAllocations`) and the kilograms to dispatch. All items must come from one ' +
        'warehouse. The order is scheduled, and Cadenax may create the order’s invoice in the ' +
        `office’s accounting as part of it. ${REPEAT_NOTE}`,
      input: z
        .object({
          actingUserId,
          idempotencyKey,
          clientId: objectId,
          warehouse: text(64).describe('The warehouse the items leave from, as Cadenax names it.'),
          scheduledDate: dateOrInstant,
          items: z.array(deliveryItem).min(1).max(50),
          contractId: objectId.optional(),
          notes: text(500).optional(),
        })
        .strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'POST',
            segments: ['deliveries'],
            body: {
              clientId: a.clientId,
              warehouse: a.warehouse,
              scheduledDate: a.scheduledDate,
              items: a.items.map((item) => ({ type: 'allocation', ...item })),
              contractId: a.contractId,
              notes: a.notes,
            },
          },
          'create delivery order',
          `Delivery order recorded. ${REPEAT_NOTE}`,
        ),
    }),

    // -----------------------------------------------------------------------
    // Clients
    // -----------------------------------------------------------------------
    tool({
      ...create,
      name: `mcp_${SLUG}_create_company`,
      confirmation: 'sensitive',
      description:
        'Create a client company, opened from the connection’s office. Cadenax needs its name, ' +
        'type, country and an email (it is synchronised to accounting). Search companies first: ' +
        `this does not look for an existing one. ${REPEAT_NOTE}`,
      input: z
        .object({
          actingUserId,
          idempotencyKey,
          name: text(200),
          type: text(64).describe('Cadenax company type, e.g. `roaster`.'),
          country: text(64),
          email: z.string().trim().email().max(200),
          sector: text(64).optional(),
          certifications: z.array(text(64)).max(20).optional(),
        })
        .strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'POST',
            segments: ['companies'],
            // Cadenax's validator reads the creating office from the body as well as the query.
            body: {
              name: a.name,
              type: a.type,
              country: a.country,
              email: a.email,
              sector: a.sector,
              certifications: a.certifications,
              office: ctx.metadata.office,
            },
          },
          'create company',
          `Company recorded. ${REPEAT_NOTE}`,
        ),
    }),

    tool({
      ...base,
      name: `mcp_${SLUG}_update_company`,
      confirmation: 'write',
      description:
        'Edit a client company: name, type, country, sector, email, tax id or certifications. A ' +
        'changed email is synchronised to the company’s accounting contacts. Nothing is deleted. ' +
        'Send at least one field. Takes no idempotency key.',
      input: z
        .object({
          actingUserId,
          companyId: objectId,
          name: text(200).optional(),
          type: text(64).optional(),
          country: text(64).optional(),
          email: z.string().trim().email().max(200).optional(),
          sector: text(64).optional(),
          taxId: text(64).optional(),
          certifications: z.array(text(64)).max(20).optional(),
        })
        .strict()
        .refine(
          (a) =>
            Object.entries(a).some(
              ([k, v]) => k !== 'actingUserId' && k !== 'companyId' && v !== undefined,
            ),
          {
            message: 'Send at least one field to change',
          },
        ),
      handler: ({ companyId, actingUserId: who, ...changes }, ctx) =>
        run(
          { actingUserId: who },
          { office: ctx.metadata.office, request: ctx.request },
          { method: 'PUT', segments: ['companies', companyId], body: changes },
          'update company',
          'Company updated.',
        ),
    }),

    // -----------------------------------------------------------------------
    // Contacts
    // -----------------------------------------------------------------------
    tool({
      ...create,
      name: `mcp_${SLUG}_create_contact`,
      confirmation: 'write',
      description:
        'Add a contact person (name, email, optionally phone and role) to a client company. ' +
        `Search the company’s contacts first: this does not look for an existing one. ${REPEAT_NOTE}`,
      input: z
        .object({
          actingUserId,
          idempotencyKey,
          companyId: objectId,
          name: text(200),
          email: z.string().trim().email().max(200),
          phone: text(40).optional(),
          role: text(100).optional(),
        })
        .strict(),
      handler: (a, ctx) =>
        run(
          a,
          { office: ctx.metadata.office, request: ctx.request },
          {
            method: 'POST',
            segments: ['contacts'],
            body: {
              companyId: a.companyId,
              name: a.name,
              email: a.email,
              phone: a.phone,
              role: a.role,
            },
          },
          'create contact',
          `Contact recorded. ${REPEAT_NOTE}`,
        ),
    }),

    tool({
      ...base,
      name: `mcp_${SLUG}_update_contact`,
      confirmation: 'write',
      description:
        'Edit a contact person: name, email, phone or role. This is how a contact’s phone number is ' +
        'changed. Nothing is deleted. Send at least one field. Takes no idempotency key.',
      input: z
        .object({
          actingUserId,
          contactId: objectId,
          name: text(200).optional(),
          email: z.string().trim().email().max(200).optional(),
          phone: text(40).optional(),
          role: text(100).optional(),
        })
        .strict()
        .refine((a) => [a.name, a.email, a.phone, a.role].some((v) => v !== undefined), {
          message: 'Send at least one of name, email, phone or role',
        }),
      handler: ({ contactId, actingUserId: who, ...changes }, ctx) =>
        run(
          { actingUserId: who },
          { office: ctx.metadata.office, request: ctx.request },
          { method: 'PUT', segments: ['contacts', contactId], body: changes },
          'update contact',
          'Contact updated.',
        ),
    }),
  ];
}
