import { describe, expect, it } from 'vitest';

import { cloudbedsProvider } from '../index';
import { cloudbedsManifest } from '../manifest';

/**
 * A consumer cannot tell a guest lookup from a room-type read. It receives a name, a description
 * and a JSON Schema, and nothing in those says that `guestPhone` identifies a person, or that
 * `search_guests` with every filter omitted returns the property's whole guest list.
 *
 * So the provider says it, and `tools/list` carries it. These pin the wire shape, because the
 * consumer's enforcement is only as true as what arrives.
 */
describe('cloudbeds publishes whose data each tool can reach', () => {
  const published = cloudbedsProvider.listTools();
  const byName = new Map(published.map((t) => [t.name, t]));

  it('marks the guest search as bound to a named person', () => {
    const tool = byName.get('mcp_cloudbeds_search_guests');

    expect(tool?.identityPolicy).toEqual({
      mode: 'subject-bound',
      identityFields: ['guestPhone', 'guestEmail', 'guestFirstName', 'guestLastName'],
    });
  });

  it('names every optional filter that identifies somebody, not just the phone', () => {
    const tool = byName.get('mcp_cloudbeds_search_guests');
    const policy = tool?.identityPolicy;
    if (policy?.mode !== 'subject-bound') throw new Error('expected subject-bound');

    // Every one of these is a way to ask about a specific person. A policy that named only the
    // phone would leave the other three unguarded while looking complete — the worst outcome,
    // because it stops anyone checking again.
    const declared = new Set(policy.identityFields);
    for (const field of ['guestFirstName', 'guestLastName', 'guestEmail', 'guestPhone']) {
      expect(declared.has(field), `${field} must be declared`).toBe(true);
    }
  });

  it('every declared identity field exists in the tool it belongs to', () => {
    // A field name that does not match the schema declares protection over nothing, and rots the
    // day an argument is renamed — the failure mode this whole mechanism exists to avoid.
    for (const tool of published) {
      if (tool.identityPolicy?.mode !== 'subject-bound') continue;
      const properties = Object.keys(
        (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
      );
      for (const field of tool.identityPolicy.identityFields) {
        expect(properties, `${tool.name}: ${field} is not in its input schema`).toContain(field);
      }
    }
  });

  it('marks the reads that return other people without being asked about anyone', () => {
    expect(byName.get('mcp_cloudbeds_list_reservations')?.identityPolicy).toEqual({
      mode: 'subject-scoped',
    });
    expect(byName.get('mcp_cloudbeds_list_users')?.identityPolicy).toEqual({
      mode: 'subject-scoped',
    });
  });

  it('leaves tools that touch nobody alone', () => {
    // Absent is the default and must stay cheap: a room-type read carries no policy at all, so the
    // consumer short-circuits before reading anything.
    expect(byName.get('mcp_cloudbeds_list_room_types')?.identityPolicy).toBeUndefined();
    expect(byName.get('mcp_cloudbeds_get_rate_plans')?.identityPolicy).toBeUndefined();
  });

  it('binds every tool that reaches one reservation or one guest by its id', () => {
    // Each takes an id and names nobody: without a policy, a consumer enforcing "only the person
    // writing" would serve any guessed reservation or guest id (xcale-backend#1859, slice 25).
    // The action is what the call does to that record: `read` returns it, `change` writes it
    // `modify_reservation` also cancels, by status, so it declares no action: a consent given for a change
    // must never carry a cancellation (CTO, xcale-backend#1859).
    const byId: Record<string, [string, string, 'read' | 'change' | undefined]> = {
      mcp_cloudbeds_get_reservation: ['reservationID', 'cloudbeds:reservation', 'read'],
      mcp_cloudbeds_get_reservation_rate_details: [
        'reservationID',
        'cloudbeds:reservation',
        'read',
      ],
      mcp_cloudbeds_modify_reservation: ['reservationID', 'cloudbeds:reservation', undefined],
      mcp_cloudbeds_list_reservation_notes: ['reservationID', 'cloudbeds:reservation', 'read'],
      mcp_cloudbeds_add_reservation_note: ['reservationID', 'cloudbeds:reservation', 'change'],
      mcp_cloudbeds_get_guest: ['guestID', 'cloudbeds:guest', 'read'],
      mcp_cloudbeds_update_guest: ['guestID', 'cloudbeds:guest', 'change'],
      mcp_cloudbeds_list_guest_notes: ['guestID', 'cloudbeds:guest', 'read'],
      mcp_cloudbeds_add_guest_note: ['guestID', 'cloudbeds:guest', 'change'],
    };
    for (const [name, [field, kind, action]] of Object.entries(byId)) {
      const tool = byName.get(name);
      expect(tool?.identityPolicy, name).toEqual({
        mode: 'subject-bound',
        identityFields: [],
        recordOwnershipField: field,
        recordOwnershipKind: kind,
        ...(action ? { recordAction: action } : {}),
      });
      const properties = Object.keys(
        (tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
      );
      expect(properties, `${name}: ${field} is not in its input schema`).toContain(field);
    }
  });

  it('keeps assigning guests to a room a staff move, never bound by the reservation', () => {
    // Owning a reservation does not make the guestIDs put into it yours: bound by the reservation
    // alone, a guest could attach a stranger's profile to their own stay and read it back.
    expect(byName.get('mcp_cloudbeds_assign_guest_to_room')?.identityPolicy).toEqual({
      mode: 'subject-scoped',
    });
  });

  it('declares the version bump that a changed tools/list requires', () => {
    // The repo's own rule, and the nearest precedent is a FIX commit for exactly this omission.
    //
    // Re-dated to 09-24: the 09-15 bump announced a changed menu that never shipped — the handler
    // dropped the field, so a consumer keyed on this version re-read the menu and found it
    // identical. The version moves with the surface a consumer can actually observe, which is what
    // `mcp.integration.test.ts` now pins over the wire.
    //
    // Moved again by xcale#1243 (`audience` in `_meta`), pinned in `audience.test.ts` as well.
    // Moved again by #67 + #66 (two write tools' input schemas narrowed), one bump for both.
    // Moved again by `find_guest_reservations`, the first record lookup (ADR 0023).
    // Moved again by #240 (get_room_calendar answers No rate found as `noRateFound`).
    // Moved again by #247 (list_reservations' departed window is checkOutFrom/checkOutTo).
    expect(cloudbedsManifest.schemaVersion).toBe('2026-12-11.2');
    expect(cloudbedsManifest.providerVersion).toBe('0.17.0');
  });
});
