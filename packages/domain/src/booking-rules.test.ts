import { describe, expect, it } from "vitest"
import { MAX_BOOKING_HORIZON_DAYS } from "@pms/contracts"
import { addDays, todayIn } from "./dates"
import { checkBookingWindow } from "./booking-rules"

const today = "2026-12-13"

describe("checkBookingWindow", () => {
  it("accepts check-in today", () => {
    expect(checkBookingWindow(today, today)).toEqual([])
  })

  it("rejects check-in yesterday", () => {
    expect(checkBookingWindow(addDays(today, -1), today)).toHaveLength(1)
  })

  it("accepts check-in exactly at the horizon", () => {
    expect(checkBookingWindow(addDays(today, MAX_BOOKING_HORIZON_DAYS), today)).toEqual([])
  })

  it("rejects check-in one day beyond the horizon", () => {
    expect(checkBookingWindow(addDays(today, MAX_BOOKING_HORIZON_DAYS + 1), today)).toHaveLength(1)
  })
})

describe("todayIn", () => {
  // 20:00 UTC is already the next calendar day in Kolkata (UTC+5:30).
  const instant = new Date("2026-12-13T20:00:00Z")

  it("uses the property timezone, not UTC", () => {
    expect(todayIn("Asia/Kolkata", instant)).toBe("2026-12-14")
    expect(todayIn("UTC", instant)).toBe("2026-12-13")
  })
})