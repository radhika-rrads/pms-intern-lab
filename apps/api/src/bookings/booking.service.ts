import { createHash } from "node:crypto"
import { Inject, Injectable, Logger } from "@nestjs/common"
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm"
import { HOLD_TTL_MINUTES, type CreateBookingInput } from "@pms/contracts"
import type { Database } from "@pms/db"
import {
  bookingEvents,
  bookings,
  channels,
  guests,
  idempotencyKeys,
  properties,
  roomBlocks,
  roomTypes,
  rooms,
} from "@pms/db"
import { nightsBetween, overlaps, occupyingStatuses } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"

export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]

export interface NewBooking {
  property: typeof properties.$inferSelect
  type: typeof roomTypes.$inferSelect
  channelId: number
  externalRef: string | null
  actor: string
  checkIn: string
  checkOut: string
  hold: boolean
  adults: number
  children: number
  notes: string | null
  guest: CreateBookingInput["guest"]
}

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
   * The guest, the booking and its audit event commit in one transaction.
   */
  async createBooking(input: CreateBookingInput, idempotencyKey?: string) {
    const property = await this.property()

    const channelCode = input.source === "walkin" ? "walkin" : "direct"
    const channel = await this.channel(channelCode)
    if (!channel) throw new DomainError("channel_unknown", "Channel not configured", 500)

    // #16: unknown room type, or one that belongs to another property, is a 404.
    const type = await this.db.query.roomTypes.findFirst({
      where: and(eq(roomTypes.id, input.roomTypeId), eq(roomTypes.propertyId, property.id)),
    })
    if (!type) throw new DomainError("room_type_not_found", "Room category not found", 404)

    const requestHash = createHash("sha256").update(JSON.stringify(input)).digest("hex")

    const bookingId = await this.db.transaction(async (tx) => {
      // #18: requests with the same key take turns. The key is stored in the same
      // transaction as the booking, so a failed request leaves no key behind.
      if (idempotencyKey) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`idempotency:${idempotencyKey}`}))`)
        const [seen] = await tx.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, idempotencyKey))
        if (seen) {
          if (seen.requestHash !== requestHash) {
            throw new DomainError("idempotency_key_reused", "This key was used for a different request", 422)
          }
          return (seen.responseBody as { bookingId: string }).bookingId
        }
      }

      const booking = await this.insertBooking(tx, {
        property,
        type,
        channelId: channel.id,
        externalRef: null,
        actor: input.source === "walkin" ? "front-desk" : "reservation",
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        hold: input.hold,
        adults: input.adults,
        children: input.children,
        notes: input.notes ?? null,
        guest: input.guest,
      })

      if (idempotencyKey) {
        await tx.insert(idempotencyKeys).values({
          key: idempotencyKey,
          scope: "POST /api/bookings",
          requestHash,
          responseStatus: 201,
          responseBody: { bookingId: booking.id },
        })
      }
      return booking.id
    })

    return this.getById(bookingId)
  }

  /**
   * The one place a booking is created. The direct API and the channel webhook
   * both call it inside their own transaction, so use `tx` only in here.
   */
  async insertBooking(tx: Tx, request: NewBooking) {
    const { property, type } = request
    const guestId = await this.findOrCreateGuest(tx, request.guest)
    const holdExpiresAt = request.hold ? new Date(Date.now() + HOLD_TTL_MINUTES * 60_000) : null

    const booking = await this.claimRoom(
      tx,
      { propertyId: property.id, roomTypeId: type.id, from: request.checkIn, to: request.checkOut },
      async (savepoint, roomId) => {
        const [row] = await savepoint
          .insert(bookings)
          .values({
            propertyId: property.id,
            roomId,
            roomTypeId: type.id,
            guestId,
            channelId: request.channelId,
            externalRef: request.externalRef,
            checkIn: request.checkIn,
            checkOut: request.checkOut,
            status: request.hold ? "hold" : "confirmed",
            adults: request.adults,
            children: request.children,
            rateCents: type.baseRateCents * nightsBetween(request.checkIn, request.checkOut),
            currency: property.currency,
            holdExpiresAt,
            notes: request.notes,
          })
          .returning()
        return row!
      },
    )
    if (!booking) {
      throw new DomainError("room_unavailable", "No room of that category is free for those dates", 409)
    }

    await tx.insert(bookingEvents).values({
      bookingId: booking.id,
      propertyId: property.id,
      type: "created",
      actor: request.actor,
      payload: { status: booking.status, roomId: booking.roomId },
    })
    return booking
  }

  /**
   * Finds a free room of the category and runs `write` for it in a savepoint.
   * Returns null when no room is free.
   *
   * The category's rooms are locked with FOR UPDATE in id order, so competing
   * requests take turns. bookings_no_overlap remains the final guard.
   */
  async claimRoom<T>(
    tx: Tx,
    want: {
      propertyId: number
      roomTypeId: number
      from: string
      to: string
      ignoreBookingId?: string
      preferRoomId?: number | null
    },
    write: (savepoint: Tx, roomId: number) => Promise<T>,
  ): Promise<T | null> {
    const candidates = await tx
      .select({ id: rooms.id })
      .from(rooms)
      .where(
        and(
          eq(rooms.propertyId, want.propertyId),
          eq(rooms.roomTypeId, want.roomTypeId),
          eq(rooms.status, "in_service"),
        ),
      )
      .orderBy(asc(rooms.id))
      .for("update")
    if (candidates.length === 0) return null

    // Expired holds still block a room in the database: the constraint cannot see the clock.
    await this.releaseExpiredHolds(tx, want.propertyId, want.roomTypeId, want.ignoreBookingId)

    const ids = candidates.map((c) => c.id)
    const stays = await tx
      .select({ id: bookings.id, roomId: bookings.roomId, checkIn: bookings.checkIn, checkOut: bookings.checkOut })
      .from(bookings)
      .where(and(inArray(bookings.roomId, ids), inArray(bookings.status, occupyingStatuses)))
    const blocks = await tx
      .select({ roomId: roomBlocks.roomId, startsOn: roomBlocks.startsOn, endsOn: roomBlocks.endsOn })
      .from(roomBlocks)
      .where(inArray(roomBlocks.roomId, ids))

    const wanted = { from: want.from, to: want.to }
    // Blocks live in another table, so the constraint cannot see them: skip those rooms here.
    const free = ids.filter(
      (roomId) =>
        !stays.some(
          (s) =>
            s.roomId === roomId &&
            s.id !== want.ignoreBookingId &&
            overlaps(wanted, { from: s.checkIn, to: s.checkOut }),
        ) && !blocks.some((b) => b.roomId === roomId && overlaps(wanted, { from: b.startsOn, to: b.endsOn })),
    )
    // Keep the current room when it still fits.
    free.sort((a, b) => Number(b === want.preferRoomId) - Number(a === want.preferRoomId))

    for (const roomId of free) {
      try {
        // Nested transaction = savepoint, so a failed write does not abort the outer one.
        return await tx.transaction((savepoint) => write(savepoint, roomId))
      } catch (error) {
        if (!isExclusionViolation(error)) throw error
      }
    }
    return null
  }

  /**
   * #14: one guest per email (case-insensitive) or phone (digits only). The
   * advisory locks make two requests for the same contact take turns.
   */
  private async findOrCreateGuest(tx: Tx, guest: CreateBookingInput["guest"]): Promise<number> {
    const email = guest.email?.toLowerCase() ?? null
    const phone = guest.phone?.replace(/\D/g, "") || null

    const keys = [email && `guest-email:${email}`, phone && `guest-phone:${phone}`]
      .filter((key): key is string => Boolean(key))
      .sort()
    for (const key of keys) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`)
    }

    const matches = [
      email ? sql`lower(${guests.email}) = ${email}` : null,
      phone ? sql`regexp_replace(${guests.phone}, '[^0-9]', '', 'g') = ${phone}` : null,
    ]
    for (const match of matches) {
      if (!match) continue
      const [found] = await tx.select({ id: guests.id }).from(guests).where(match).orderBy(asc(guests.id)).limit(1)
      if (found) return found.id
    }

    const [created] = await tx
      .insert(guests)
      .values({ name: guest.name, email: guest.email ?? null, phone: guest.phone ?? null })
      .returning({ id: guests.id })
    return created!.id
  }

  /** Moves holds past their expiry to `cancelled` so they stop blocking the room. */
  private async releaseExpiredHolds(tx: Tx, propertyId: number, roomTypeId: number, keepId?: string) {
    const released = await tx
      .update(bookings)
      .set({ status: "cancelled", updatedAt: new Date(), version: sql`${bookings.version} + 1` })
      .where(
        and(
          eq(bookings.roomTypeId, roomTypeId),
          eq(bookings.status, "hold"),
          sql`${bookings.holdExpiresAt} <= now()`,
          keepId ? ne(bookings.id, keepId) : undefined,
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

  async property() {
    const [row] = await this.db.select().from(properties).limit(1)
    if (!row) throw new DomainError("property_missing", "No property configured", 500)
    return row
  }

  async channel(code: string) {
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