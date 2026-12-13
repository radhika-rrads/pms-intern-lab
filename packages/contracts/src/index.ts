import { z } from "zod"

/* ------------------------------------------------------------------ */
/* Fixed business constants                                            */
/* ------------------------------------------------------------------ */

/** Fixed business constants. Do not invent different numbers. */
export const MAX_STAY_NIGHTS = 30
export const MAX_BOOKING_HORIZON_DAYS = 365
export const HOLD_TTL_MINUTES = 30

/* ------------------------------------------------------------------ */
/* Calendar-date helpers (pure string/UTC math, no local timezone)     */
/* ------------------------------------------------------------------ */

/** Parses YYYY-MM-DD into a UTC timestamp, or null if it is not a real calendar date. */
function parseCalendarDate(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const dt = new Date(0)
  dt.setUTCFullYear(year, month - 1, day)
  // Rolled-over dates such as 2026-02-31 do not round-trip to the same day.
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null
  }
  return dt.getTime()
}

/** Whole nights between two YYYY-MM-DD dates, or null if either is not a real date. */
function nightsBetweenDates(from: string, to: string): number | null {
  const a = parseCalendarDate(from)
  const b = parseCalendarDate(to)
  if (a === null || b === null) return null
  return Math.round((b - a) / 86_400_000)
}

/**
 * Adds an issue when the stay is zero-night, inverted, or longer than the maximum.
 * Skips silently when a date is malformed: isoDate already reports that field.
 */
function checkStayLength(ctx: z.RefinementCtx, from: string, to: string, path: string) {
  const nights = nightsBetweenDates(from, to)
  if (nights === null) return
  if (nights < 1) {
    ctx.addIssue({ code: "custom", path: [path], message: "must be after the check-in date" })
  } else if (nights > MAX_STAY_NIGHTS) {
    ctx.addIssue({
      code: "custom",
      path: [path],
      message: `stay cannot exceed ${MAX_STAY_NIGHTS} nights`,
    })
  }
}

/** Adds an issue when `to` is before `from` (equal dates are allowed: an empty range). */
function checkRangeOrder(ctx: z.RefinementCtx, from: string, to: string, path: string) {
  const nights = nightsBetweenDates(from, to)
  if (nights === null) return
  if (nights < 0) {
    ctx.addIssue({ code: "custom", path: [path], message: "must not be before the start date" })
  }
}

/* ------------------------------------------------------------------ */
/* Shared primitives                                                   */
/* ------------------------------------------------------------------ */

/** ISO calendar date, property-local. Never a timestamp: PMS dates are days. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine((value) => parseCalendarDate(value) !== null, "not a real calendar date")

export const bookingStatuses = [
  "hold",
  "confirmed",
  "checked_in",
  "checked_out",
  "cancelled",
  "no_show",
] as const
export const bookingStatus = z.enum(bookingStatuses)
export type BookingStatus = z.infer<typeof bookingStatus>

export const bookingSources = ["walkin", "reservation", "channel"] as const
export const bookingSource = z.enum(bookingSources)
export type BookingSource = z.infer<typeof bookingSource>

export const stayRange = z.object({ from: isoDate, to: isoDate })
export type StayRange = z.infer<typeof stayRange>

const guestInput = z.object({
  name: z.string().trim().min(1).max(160),
  email: z.string().trim().email().max(254).optional(),
  phone: z.string().trim().min(3).max(40).optional(),
})

/**
 * Booking input. This schema enforces everything that does not depend on "today":
 * real calendar dates, checkOut after checkIn, and the maximum stay length.
 *
 * Rules that need the property-local date (not in the past, within the booking
 * horizon) live in the domain package, which takes "today" as a parameter. This
 * package must not import from the domain package (it would be circular).
 */
export const createBookingInput = z
  .object({
    roomTypeId: z.number().int().positive().max(2147483647),
    checkIn: isoDate,
    checkOut: isoDate,
    source: bookingSource,
    hold: z.boolean().default(false),
    adults: z.number().int().min(1).max(10).default(1),
    children: z.number().int().min(0).max(10).default(0),
    notes: z.string().trim().max(2000).optional(),
    guest: guestInput,
  })
  .superRefine((value, ctx) => {
    checkStayLength(ctx, value.checkIn, value.checkOut, "checkOut")
  })
export type CreateBookingInput = z.infer<typeof createBookingInput>

export const listBookingsQuery = z
  .object({
    from: isoDate.optional(),
    to: isoDate.optional(),
    status: bookingStatus.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.from && value.to) checkRangeOrder(ctx, value.from, value.to, "to")
  })

// Deliberately no "not in the past" rule here: availability may be queried for any dates.
export const availabilityQuery = z
  .object({
    roomTypeId: z.coerce.number().int().positive().max(2147483647),
    from: isoDate,
    to: isoDate,
  })
  .superRefine((value, ctx) => {
    checkRangeOrder(ctx, value.from, value.to, "to")
  })

export const bookingEventTypes = [
  "created",
  "confirmed",
  "modified",
  "cancelled",
  "checked_in",
  "checked_out",
  "no_show",
  "rejected",
] as const
export type BookingEventType = (typeof bookingEventTypes)[number]

export interface ApiProblem {
  error: string
  message: string
  details?: unknown
}

/* ------------------------------------------------------------------ */
/* Channel manager (mock OTA)                                          */
/* ------------------------------------------------------------------ */

export const channelEventTypes = [
  "reservation.created",
  "reservation.modified",
  "reservation.cancelled",
] as const
export type ChannelEventType = (typeof channelEventTypes)[number]

/** The OTA payload. `external_ref` is the OTA's confirmation number. */
export const channelReservation = z
  .object({
    external_ref: z.string().min(1).max(128),
    room_type_code: z.string().min(1).max(32),
    check_in: isoDate,
    check_out: isoDate,
    guest: guestInput,
    adults: z.number().int().min(1).max(10).optional(),
    children: z.number().int().min(0).max(10).optional(),
    hold: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    checkStayLength(ctx, value.check_in, value.check_out, "check_out")
  })
export type ChannelReservation = z.infer<typeof channelReservation>

export const channelEvent = z.object({
  event_id: z.string().min(1).max(128),
  event_type: z.enum(channelEventTypes),
  /** ISO-8601 instant the OTA says the event happened. Not a booking date. */
  occurred_at: z.string().min(1),
  payload: channelReservation,
})
export type ChannelEvent = z.infer<typeof channelEvent>

/* ------------------------------------------------------------------ */
/* Front-desk actions                                                  */
/* ------------------------------------------------------------------ */

export const bookingActions = ["confirm", "cancel", "check-in", "check-out", "no-show"] as const
export const bookingAction = z.enum(bookingActions)
export type BookingAction = z.infer<typeof bookingAction>

export const transitionInput = z.object({
  reason: z.string().trim().max(500).optional(),
})

export const createBlockInput = z
  .object({
    roomId: z.number().int().positive().max(2147483647),
    startsOn: isoDate,
    endsOn: isoDate,
    reason: z.string().trim().min(1).max(160),
  })
  .superRefine((value, ctx) => {
    const nights = nightsBetweenDates(value.startsOn, value.endsOn)
    if (nights !== null && nights < 1) {
      ctx.addIssue({ code: "custom", path: ["endsOn"], message: "must be after startsOn" })
    }
  })
export type CreateBlockInput = z.infer<typeof createBlockInput>