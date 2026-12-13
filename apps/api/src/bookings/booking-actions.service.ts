import { Inject, Injectable } from "@nestjs/common"
import { eq, sql } from "drizzle-orm"
import type { BookingAction, BookingStatus } from "@pms/contracts"
import type { Database } from "@pms/db"
import { bookingEvents, bookings } from "@pms/db"
import { allowedTransitions } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"
import { BookingService } from "./booking.service"

const targetStatus = {
  confirm: "confirmed",
  cancel: "cancelled",
  "check-in": "checked_in",
  "check-out": "checked_out",
  "no-show": "no_show",
} as const satisfies Record<BookingAction, BookingStatus>

@Injectable()
export class BookingActionsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    @Inject(BookingService) private readonly bookingService: BookingService,
  ) {}

  /**
   * The booking row is locked (FOR UPDATE) before its status is read, so two
   * actions on the same booking take turns and the second sees the new status.
   * The status change and its audit event commit together.
   */
  async apply(id: string, action: BookingAction, reason?: string) {
    const outcome = await this.db.transaction(async (tx) => {
      const [booking] = await tx
        .select({
          status: bookings.status,
          propertyId: bookings.propertyId,
          holdExpired: sql<boolean | null>`${bookings.holdExpiresAt} <= now()`,
        })
        .from(bookings)
        .where(eq(bookings.id, id))
        .for("update")

      if (!booking) throw new DomainError("not_found", "Booking not found", 404)

      const from = booking.status as BookingStatus
      // An expired hold cannot be confirmed. It is cancelled instead, and that
      // change must commit, so the 409 is thrown after the transaction.
      const expired = action === "confirm" && from === "hold" && booking.holdExpired === true
      const to: BookingStatus = expired ? "cancelled" : targetStatus[action]
      const allowed = allowedTransitions[from] ?? []

      if (!allowed.includes(to)) {
        throw new DomainError("illegal_transition", `Cannot ${action} a ${from} booking`, 409, {
          from,
          allowed,
        })
      }

      await tx
        .update(bookings)
        .set({ status: to, updatedAt: new Date(), version: sql`${bookings.version} + 1` })
        .where(eq(bookings.id, id))

      await tx.insert(bookingEvents).values({
        bookingId: id,
        propertyId: booking.propertyId,
        type: to,
        actor: expired ? "system" : "front-desk",
        payload: { from, to, reason: expired ? "hold_expired" : (reason ?? null) },
      })

      return { expired }
    })

    if (outcome.expired) {
      throw new DomainError("hold_expired", "The hold has expired and the room was released", 409)
    }
    return this.bookingService.getById(id)
  }
}