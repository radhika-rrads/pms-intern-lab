import "reflect-metadata"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify"
import { createDatabase } from "@pms/db"
import { addDays, todayIn } from "@pms/domain"

const url = process.env.DATABASE_URL ?? "postgres://pms:pms@localhost:5433/pms"
const { client } = createDatabase(url, { max: 1 })

const dbUp = await client`select 1`.then(
  () => true,
  () => false,
)

let app: NestFastifyApplication

beforeAll(async () => {
  if (!dbUp) return
  process.env.DATABASE_URL = url
  const { AppModule } = await import("../src/app.module")
  const { DomainExceptionFilter } = await import("../src/common/domain-exception.filter")
  app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), {
    logger: ["error"],
  })
  app.useGlobalFilters(new DomainExceptionFilter())
  await app.init()
  await app.getHttpAdapter().getInstance().ready()
})

beforeEach(async () => {
  if (app) await app.inject({ method: "POST", url: "/api/admin/reset" })
})

afterAll(async () => {
  if (app) await app.close()
  await client.end()
})

async function book(hold = false): Promise<string> {
  const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")
  const res = await app.inject({
    method: "POST",
    url: "/api/bookings",
    payload: {
      roomTypeId: 2,
      checkIn: addDays(today, 50),
      checkOut: addDays(today, 52),
      source: "walkin",
      hold,
      guest: { name: "Action Test" },
    },
  })
  expect(res.statusCode).toBe(201)
  return JSON.parse(res.body).id
}

const act = (id: string, action: string) =>
  app.inject({ method: "POST", url: `/api/bookings/${id}/${action}` })

describe.skipIf(!dbUp)("front-desk actions", () => {
  it("walks a hold through confirm, check-in and check-out with an event each", async () => {
    const id = await book(true)
    for (const action of ["confirm", "check-in", "check-out"]) {
      expect((await act(id, action)).statusCode).toBe(200)
    }
    const events = await client`select type from booking_events where booking_id = ${id}`
    expect(events).toHaveLength(4)
  })

  it("returns 409 with the allowed transitions for an illegal action", async () => {
    const res = await act(await book(), "check-out")
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).details.allowed).toContain("checked_in")
  })

  it("applies only one of several parallel cancels", async () => {
    const id = await book()
    const results = await Promise.all(Array.from({ length: 5 }, () => act(id, "cancel")))
    const statuses = results.map((r) => r.statusCode).sort()
    expect(statuses).toEqual([200, 409, 409, 409, 409])
  })

  it("refuses to confirm an expired hold and releases the room", async () => {
    const id = await book(true)
    await client`update bookings set hold_expires_at = now() - interval '1 minute' where id = ${id}`
    const res = await act(id, "confirm")
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body).error).toBe("hold_expired")
    const [row] = await client`select status from bookings where id = ${id}`
    expect(row!.status).toBe("cancelled")
  })

  it("returns 404 for a bad booking id", async () => {
    expect((await act("not-a-uuid", "cancel")).statusCode).toBe(404)
  })
})