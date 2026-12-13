import { Inject, Injectable } from "@nestjs/common"
import { and, eq, sql } from "drizzle-orm"
import type { CreateBlockInput } from "@pms/contracts"
import type { Database } from "@pms/db"
import { bookings, roomBlocks, rooms } from "@pms/db"
import { occupyingStatuses, overlaps } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"

@Injectable()
export class RoomBlockService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * #15: bookings and blocks live in different tables, so neither exclusion
   * constraint can see the other. Both paths lock the `rooms` row first
   * (see claimRoom), which makes them take turns for the same room.
   */
  async create(input: CreateBlockInput) {
    return this.db.transaction(async (tx) => {
      const [room] = await tx.select({ id: rooms.id }).from(rooms).where(eq(rooms.id, input.roomId)).for("update")
      if (!room) throw new DomainError("room_not_found", "Room not found", 404)

      const stays = await tx
        .select({ checkIn: bookings.checkIn, checkOut: bookings.checkOut })
        .from(bookings)
        .where(
          and(
            eq(bookings.roomId, room.id),
            sql`${bookings.status} in ${occupyingStatuses}`,
            // An expired hold no longer holds anything.
            sql`not (${bookings.status} = 'hold' and coalesce(${bookings.holdExpiresAt} <= now(), false))`,
          ),
        )
      const wanted = { from: input.startsOn, to: input.endsOn }
      if (stays.some((s) => overlaps(wanted, { from: s.checkIn, to: s.checkOut }))) {
        throw new DomainError("room_unavailable", "A stay already covers those dates", 409)
      }

      try {
        const [block] = await tx.insert(roomBlocks).values(input).returning()
        return block!
      } catch (error) {
        // room_blocks_no_overlap: another block already covers those dates.
        const e = error as { code?: string; cause?: { code?: string } }
        if (e.code === "23P01" || e.cause?.code === "23P01") {
          throw new DomainError("room_unavailable", "A block already covers those dates", 409)
        }
        throw error
      }
    })
  }
}
