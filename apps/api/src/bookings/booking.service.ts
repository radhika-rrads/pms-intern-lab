import { Inject, Injectable, Logger } from "@nestjs/common"
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm"
import { HOLD_TTL_MINUTES, type CreateBookingInput } from "@pms/contracts"
import type { Database } from "@pms/db"
import {
  bookingEvents,
  bookings,
  channels,
  guests,
  properties,
  roomBlocks,
  roomTypes,
  rooms,
} from "@pms/db"
import { nightsBetween, overlaps, occupyingStatuses } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"

/** True when Postgres rejected a write because of an exclusion constraint (SQLSTATE 23P01). */
function isExclusionViolation(error: unknown): boolean {
  // Drizzle can wrap the driver error, so look through .cause as well.
  let current: any = error
  for (let depth = 0; depth < 4 && current; depth++) {
    if (current.code === "23P01") return true
    current = current.cause
  }
  return false
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name)

  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * D3: a double booking is prevented by the database, not by a check-then-insert.
   *
   * Everything happens in one transaction (guest, booking, audit event). The
   * in-service rooms of the category are locked with FOR UPDATE, in id order, so
   * competing requests for the same category take turns. This avoids deadlocks
   * between parallel inserts. Each insert also runs inside its own savepoint: if
   * bookings_no_overlap still raises 23P01, the next room is tried. When no room
   * is left the whole transaction is rolled back and the guest gets a 409.
   */
  async createBooking(input: CreateBookingInput) {
    const property = await this.property()

    const channelCode = input.source === "walkin" ? "walkin" : "direct"
    const channel = await this.channel(channelCode)
    if (!channel) throw new DomainError("channel_unknown", "Channel not configured", 500)

    // #16: unknown room type, or one that belongs to another property, is a 404.
    const type = await this.db.query.roomTypes.findFirst({
      where: and(eq(roomTypes.id, input.roomTypeId), eq(roomTypes.propertyId, property.id)),
    })
    if (!type) throw new DomainError("room_type_not_found", "Room category not found", 404)

    // Expired holds still block a room in the database (the constraint cannot see
    // the clock), so release them first. This commits on its own: it must survive
    // even when the booking below fails with a 409.
    await this.releaseExpiredHolds(property.id, input.roomTypeId)

    const holdExpiresAt = input.hold ? new Date(Date.now() + HOLD_TTL_MINUTES * 60_000) : null

    const booking = await this.db.transaction(async (tx) => {
      // Inside a transaction, use `tx` only: a second connection per request could
      // exhaust the pool and deadlock under load.
      // NOTE (#14): the guest is still inserted per request; dedupe comes later.
      const [guest] = await tx
        .insert(guests)
        .values({
          name: input.guest.name,
          email: input.guest.email ?? null,
          phone: input.guest.phone ?? null,
        })
        .returning()

      // The row locks are held until this transaction commits or rolls back.
      const candidates = await tx
        .select()
        .from(rooms)
        .where(
          and(
            eq(rooms.propertyId, property.id),
            eq(rooms.roomTypeId, input.roomTypeId),
            eq(rooms.status, "in_service"),
          ),
        )
        .orderBy(asc(rooms.id))
        .for("update")

      if (candidates.length === 0) {
        throw new DomainError("room_unavailable", "No room of that category is free for those dates", 409)
      }

      const ids = candidates.map((c) => c.id)
      const [stays, blocks] = await Promise.all([
        tx
          .select({ roomId: bookings.roomId, checkIn: bookings.checkIn, checkOut: bookings.checkOut })
          .from(bookings)
          .where(and(inArray(bookings.roomId, ids), inArray(bookings.status, occupyingStatuses))),
        tx
          .select({ roomId: roomBlocks.roomId, startsOn: roomBlocks.startsOn, endsOn: roomBlocks.endsOn })
          .from(roomBlocks)
          .where(inArray(roomBlocks.roomId, ids)),
      ])

      const wanted = { from: input.checkIn, to: input.checkOut }
      // For stays this pre-filter only saves pointless attempts: the constraint is the guard.
      // Blocks live in another table, so the constraint cannot see them: skip those here.
      const free = candidates.filter(
        (room) =>
          !stays.some((s) => s.roomId === room.id && overlaps(wanted, { from: s.checkIn, to: s.checkOut })) &&
          !blocks.some((b) => b.roomId === room.id && overlaps(wanted, { from: b.startsOn, to: b.endsOn })),
      )

      for (const room of free) {
        try {
          // Nested transaction = savepoint, so a failed insert does not abort the outer one.
          const inserted = await tx.transaction(async (attempt) => {
            const [row] = await attempt
              .insert(bookings)
              .values({
                propertyId: property.id,
                roomId: room.id,
                roomTypeId: input.roomTypeId,
                guestId: guest!.id,
                channelId: channel.id,
                checkIn: input.checkIn,
                checkOut: input.checkOut,
                status: input.hold ? "hold" : "confirmed",
                adults: input.adults,
                children: input.children,
                rateCents: type.baseRateCents * nightsBetween(input.checkIn, input.checkOut),
                currency: property.currency,
                holdExpiresAt,
                notes: input.notes ?? null,
              })
              .returning()
            return row!
          })

          // Same transaction as the booking: no booking without its audit row.
          await tx.insert(bookingEvents).values({
            bookingId: inserted.id,
            propertyId: property.id,
            type: "created",
            actor: input.source === "walkin" ? "front-desk" : "channel",
            payload: { status: inserted.status, roomId: room.id },
          })

          return inserted
        } catch (error) {
          if (isExclusionViolation(error)) continue // lost the race for this room, try the next
          throw error
        }
      }

      // Nothing free: roll everything back (including the guest row) and report a conflict.
      throw new DomainError("room_unavailable", "No room of that category is free for those dates", 409)
    })

    return this.getById(booking.id)
  }

  /** Moves holds past their expiry to `cancelled` so they stop blocking the room. */
  private async releaseExpiredHolds(propertyId: number, roomTypeId: number) {
    await this.db.transaction(async (tx) => {
      const released = await tx
        .update(bookings)
        .set({ status: "cancelled", updatedAt: new Date(), version: sql`${bookings.version} + 1` })
        .where(
          and(
            eq(bookings.roomTypeId, roomTypeId),
            eq(bookings.status, "hold"),
            sql`${bookings.holdExpiresAt} <= now()`,
          ),
        )
        .returning({ id: bookings.id })

      if (released.length > 0) {
        await tx.insert(bookingEvents).values(
          released.map((r) => ({
            bookingId: r.id,
            propertyId,
            type: "cancelled",
            actor: "system",
            payload: { reason: "hold_expired" },
          })),
        )
      }
    })
  }

  async list(filters: { from?: string; to?: string; status?: string }) {
    const where = []
    if (filters.status) where.push(eq(bookings.status, filters.status))
    if (filters.from && filters.to) {
      where.push(
        sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${filters.from}, ${filters.to}, '[)')`,
      )
    }

    const rows = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(bookings.checkIn))
      .limit(500)

    return rows.map((r) => ({
      ...r.booking,
      guestName: r.guestName,
      roomNumber: r.roomNumber,
      roomTypeCode: r.roomTypeCode,
      channelCode: r.channelCode,
    }))
  }

  async getById(id: string) {
    const [row] = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(eq(bookings.id, id))

    if (!row) throw new DomainError("not_found", "Booking not found", 404)
    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  private async property() {
    const [row] = await this.db.select().from(properties).limit(1)
    if (!row) throw new DomainError("property_missing", "No property configured", 500)
    return row
  }

  private async channel(code: string) {
    const [row] = await this.db.select().from(channels).where(eq(channels.code, code))
    return row ?? null
  }

  /** Exposed for the future state-machine work; unused by the base UI for now. */
  async eventsFor(bookingId: string) {
    return this.db
      .select()
      .from(bookingEvents)
      .where(eq(bookingEvents.bookingId, bookingId))
      .orderBy(bookingEvents.createdAt)
  }
}