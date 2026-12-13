import { Inject, Injectable } from "@nestjs/common"
import { and, asc, eq, sql } from "drizzle-orm"
import type { ChannelEvent } from "@pms/contracts"
import { channelEvent } from "@pms/contracts"
import type { Database } from "@pms/db"
import { bookingEvents, bookings, channelEvents, properties, roomTypes } from "@pms/db"
import { checkBookingWindow, nightsBetween, todayIn } from "@pms/domain"
import { BookingService, type Tx } from "../bookings/booking.service"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"

export type Outcome = "applied" | "duplicate" | "parked" | "ignored"

interface Context {
  property: typeof properties.$inferSelect
  channelId: number
}

@Injectable()
export class ChannelService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(BookingService) private readonly bookingService: BookingService,
  ) {}

  /**
   * One transaction per delivery: the event row and its effect commit together
   * or not at all, so a failed delivery (for example sold out) can be retried.
   */
  async handle(code: string, event: ChannelEvent): Promise<Outcome> {
    const property = await this.bookingService.property()
    const channel = await this.bookingService.channel(code)
    if (!channel) throw new DomainError("channel_unknown", "Unknown channel", 404)
    const context = { property, channelId: channel.id }
    const ref = event.payload.external_ref

    return this.db.transaction(async (tx) => {
      // Events about the same reservation take turns, so a create cannot miss
      // a cancel that is being parked at the same moment.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`channel:${channel.id}:${ref}`}))`)

      // Dedupe on the unique index (channel_id, event_id), never check-then-insert.
      const [row] = await tx
        .insert(channelEvents)
        .values({ channelId: channel.id, eventId: event.event_id, eventType: event.event_type, payload: event })
        .onConflictDoNothing()
        .returning({ id: channelEvents.id })
      if (!row) return "duplicate"

      const outcome = await this.apply(tx, context, event)
      await this.markEvent(tx, row.id, outcome === "applied" ? "processed" : outcome)

      if (outcome === "applied" && event.event_type === "reservation.created") {
        await this.replayParked(tx, context, ref)
      }
      return outcome
    })
  }

  private async markEvent(tx: Tx, id: number, status: string) {
    await tx.update(channelEvents).set({ status, processedAt: new Date() }).where(eq(channelEvents.id, id))
  }

  /** Applies parked events for this reservation, oldest first, before the create returns. */
  private async replayParked(tx: Tx, context: Context, ref: string) {
    const parked = await tx
      .select({ id: channelEvents.id, payload: channelEvents.payload })
      .from(channelEvents)
      .where(
        and(
          eq(channelEvents.channelId, context.channelId),
          eq(channelEvents.status, "parked"),
          sql`${channelEvents.payload}->'payload'->>'external_ref' = ${ref}`,
        ),
      )
      .orderBy(asc(channelEvents.id))

    const events = parked
      .map((row) => ({ id: row.id, event: channelEvent.parse(row.payload) }))
      .sort((a, b) => Date.parse(a.event.occurred_at) - Date.parse(b.event.occurred_at))

    for (const { id, event } of events) {
      try {
        const outcome = await tx.transaction((savepoint) => this.apply(savepoint, context, event))
        await this.markEvent(tx, id, outcome === "applied" ? "processed" : outcome)
      } catch (error) {
        // A parked change that cannot be applied must not undo the reservation.
        if (!(error instanceof DomainError)) throw error
        await this.markEvent(tx, id, "rejected")
      }
    }
  }

  private async apply(tx: Tx, context: Context, event: ChannelEvent): Promise<Outcome> {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(
        and(eq(bookings.channelId, context.channelId), eq(bookings.externalRef, event.payload.external_ref)),
      )
      .for("update")

    if (event.event_type === "reservation.created") {
      // Same reservation under a new event_id: it already exists, change nothing.
      if (booking) return "ignored"
      return this.create(tx, context, event)
    }

    if (!booking) return "parked"

    // State decides first: a finished or cancelled booking is never resurrected.
    const live = ["hold", "confirmed", "checked_in"].includes(booking.status)
    if (!live) return "ignored"

    if (event.event_type === "reservation.cancelled") {
      if (booking.status === "checked_in") return "ignored"
      await tx
        .update(bookings)
        .set({ status: "cancelled", updatedAt: new Date(), version: sql`${bookings.version} + 1` })
        .where(eq(bookings.id, booking.id))
      await tx.insert(bookingEvents).values({
        bookingId: booking.id,
        propertyId: booking.propertyId,
        type: "cancelled",
        actor: "channel",
        payload: { eventId: event.event_id },
      })
      return "applied"
    }

    return this.modify(tx, context, booking, event)
  }

  private async create(tx: Tx, context: Context, event: ChannelEvent): Promise<Outcome> {
    const data = event.payload
    const type = await this.roomType(tx, context, data.room_type_code)
    this.checkDates(context, data.check_in)

    await this.bookingService.insertBooking(tx, {
      property: context.property,
      type,
      channelId: context.channelId,
      externalRef: data.external_ref,
      actor: "channel",
      checkIn: data.check_in,
      checkOut: data.check_out,
      hold: data.hold ?? false,
      adults: data.adults ?? 1,
      children: data.children ?? 0,
      notes: null,
      guest: data.guest,
    })
    return "applied"
  }

  private async modify(
    tx: Tx,
    context: Context,
    booking: typeof bookings.$inferSelect,
    event: ChannelEvent,
  ): Promise<Outcome> {
    // Of two modifications, the one that happened later at the OTA wins.
    const history = await tx
      .select({ payload: bookingEvents.payload })
      .from(bookingEvents)
      .where(and(eq(bookingEvents.bookingId, booking.id), eq(bookingEvents.type, "modified")))
    const at = Date.parse(event.occurred_at)
    const stale = history.some((h) => at < Date.parse((h.payload as { occurredAt?: string }).occurredAt ?? ""))
    if (stale) return "ignored"

    const data = event.payload
    const type = await this.roomType(tx, context, data.room_type_code)
    if (data.check_in !== booking.checkIn) this.checkDates(context, data.check_in)

    const moved = await this.bookingService.claimRoom(
      tx,
      {
        propertyId: booking.propertyId,
        roomTypeId: type.id,
        from: data.check_in,
        to: data.check_out,
        ignoreBookingId: booking.id,
        preferRoomId: booking.roomId,
      },
      async (savepoint, roomId) => {
        await savepoint
          .update(bookings)
          .set({
            roomId,
            roomTypeId: type.id,
            checkIn: data.check_in,
            checkOut: data.check_out,
            adults: data.adults ?? booking.adults,
            children: data.children ?? booking.children,
            rateCents: type.baseRateCents * nightsBetween(data.check_in, data.check_out),
            updatedAt: new Date(),
            version: sql`${bookings.version} + 1`,
          })
          .where(eq(bookings.id, booking.id))
        return true
      },
    )
    if (!moved) throw new DomainError("room_unavailable", "No room is free for the new dates", 409)

    await tx.insert(bookingEvents).values({
      bookingId: booking.id,
      propertyId: booking.propertyId,
      type: "modified",
      actor: "channel",
      payload: { eventId: event.event_id, occurredAt: event.occurred_at },
    })
    return "applied"
  }

  private async roomType(tx: Tx, context: Context, code: string) {
    const [type] = await tx
      .select()
      .from(roomTypes)
      .where(and(eq(roomTypes.code, code), eq(roomTypes.propertyId, context.property.id)))
    if (!type) throw new DomainError("room_type_not_found", "Room category not found", 404)
    return type
  }

  private checkDates(context: Context, checkIn: string) {
    const issues = checkBookingWindow(checkIn, todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata"))
    if (issues.length > 0) {
      throw new DomainError("validation_error", "Request failed validation", 422, issues)
    }
  }
}
