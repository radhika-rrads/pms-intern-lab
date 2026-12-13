import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query } from "@nestjs/common"
import {
  availabilityQuery,
  bookingAction,
  createBlockInput,
  createBookingInput,
  listBookingsQuery,
  MAX_BOOKING_HORIZON_DAYS,
  MAX_STAY_NIGHTS,
  transitionInput,
} from "@pms/contracts"
import { checkBookingWindow, nightsBetween, todayIn } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { AvailabilityService } from "./availability.service"
import { BookingActionsService } from "./booking-actions.service"
import { BookingService } from "./booking.service"
import { RoomBlockService } from "./room-block.service"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(BookingActionsService) private readonly actions: BookingActionsService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
    @Inject(RoomBlockService) private readonly blocks: RoomBlockService,
  ) {}

  /**
   * D2: the schema rejects bad shapes, zero-night, inverted and over-long stays.
   * The rules that need "today" (past dates, booking horizon) are checked here,
   * using the property-local date, and fail with the same 422 shape as the schema.
   */
  @Post("bookings")
  async create(@Body() body: unknown, @Headers("idempotency-key") key?: string) {
    if (key && key.length > 200) {
      throw new DomainError("validation_error", "Request failed validation", 422, [
        { path: "Idempotency-Key", message: "at most 200 characters" },
      ])
    }
    const input = createBookingInput.parse(body)

    const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")
    const issues = checkBookingWindow(input.checkIn, today)
    if (issues.length > 0) {
      throw new DomainError("validation_error", "Request failed validation", 422, issues)
    }

    return this.bookings.createBooking(input, key || undefined)
  }

  @Post("bookings/:id/:action")
  @HttpCode(200)
  async action(@Param("id") id: string, @Param("action") action: string, @Body() body: unknown) {
    const parsed = bookingAction.safeParse(action)
    if (!parsed.success) throw new DomainError("unknown_action", "Unknown action", 404)
    if (!UUID.test(id)) throw new DomainError("not_found", "Booking not found", 404)

    const { reason } = transitionInput.parse(body ?? {})
    return this.actions.apply(id, parsed.data, reason)
  }

  /** #15: a block is refused when a stay already covers one of its nights. */
  @Post("room-blocks")
  async createBlock(@Body() body: unknown) {
    return this.blocks.create(createBlockInput.parse(body))
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    // One row is built per night, so an unlimited range would tie up the server.
    const limit = MAX_BOOKING_HORIZON_DAYS + MAX_STAY_NIGHTS
    if (nightsBetween(q.from, q.to) > limit) {
      throw new DomainError("validation_error", "Request failed validation", 422, [
        { path: "to", message: `range cannot exceed ${limit} nights` },
      ])
    }
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}