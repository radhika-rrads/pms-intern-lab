import { MAX_BOOKING_HORIZON_DAYS } from "@pms/contracts"
import { addDays } from "./dates"

export interface DateIssue {
  path: string
  message: string
}

/**
 * Rules that depend on "today". Callers pass today's date in the PROPERTY's timezone
 * (see todayIn), never a UTC date, so this stays a pure, easily testable function.
 *
 * - check-in may be today, but not before it
 * - check-in may be at most MAX_BOOKING_HORIZON_DAYS days after today (inclusive)
 */
export function checkBookingWindow(checkIn: string, today: string): DateIssue[] {
  if (checkIn < today) {
    return [{ path: "checkIn", message: "check-in cannot be in the past" }]
  }
  if (checkIn > addDays(today, MAX_BOOKING_HORIZON_DAYS)) {
    return [
      {
        path: "checkIn",
        message: `check-in cannot be more than ${MAX_BOOKING_HORIZON_DAYS} days ahead`,
      },
    ]
  }
  return []
}