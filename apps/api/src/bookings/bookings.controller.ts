import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from "@nestjs/common"
import {
  availabilityQuery,
  bookingAction,
  createBookingInput,
  listBookingsQuery,
  transitionInput,
} from "@pms/contracts"
import { checkBookingWindow, todayIn } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { AvailabilityService } from "./availability.service"
import { BookingActionsService } from "./booking-actions.service"
import { BookingService } from "./booking.service"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

@Controller("api")
export class BookingsController {
  constructor(
    @Inject(BookingService) private readonly bookings: BookingService,
    @Inject(BookingActionsService) private readonly actions: BookingActionsService,
    @Inject(AvailabilityService) private readonly availability: AvailabilityService,
  ) {}

  /**
   * D2: the schema rejects bad shapes, zero-night, inverted and over-long stays.
   * The rules that need "today" (past dates, booking horizon) are checked here,
   * using the property-local date, and fail with the same 422 shape as the schema.
   */
  @Post("bookings")
  async create(@Body() body: unknown) {
    const input = createBookingInput.parse(body)

    const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")
    const issues = checkBookingWindow(input.checkIn, today)
    if (issues.length > 0) {
      throw new DomainError("validation_error", "Request failed validation", 422, issues)
    }

    return this.bookings.createBooking(input)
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

  /** Seeded gap (#15): maintenance blocks cannot be created through the API. */
  @Post("room-blocks")
  async createBlock(@Body() _body: unknown) {
    throw new DomainError("not_implemented", "Room blocks are not implemented yet", 501)
  }

  @Get("bookings")
  async list(@Query() query: unknown) {
    return this.bookings.list(listBookingsQuery.parse(query))
  }

  @Get("availability")
  async availabilityFor(@Query() query: unknown) {
    const q = availabilityQuery.parse(query)
    return this.availability.forRange(q.roomTypeId, q.from, q.to)
  }
}