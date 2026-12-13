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

const day = (n: number) => addDays(todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata"), n)

const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url, payload, headers })

const booking = (extra: object = {}) => ({
  roomTypeId: 3,
  checkIn: day(60),
  checkOut: day(62),
  source: "walkin",
  guest: { name: "Key Test" },
  ...extra,
})

const block = (roomId: number) => ({ roomId, startsOn: day(60), endsOn: day(62), reason: "repairs" })

describe.skipIf(!dbUp)("room blocks, idempotency and availability", () => {
  it("returns the same booking for a repeated Idempotency-Key, even in parallel", async () => {
    const headers = { "idempotency-key": "abc-123" }
    const results = await Promise.all(Array.from({ length: 4 }, () => post("/api/bookings", booking(), headers)))
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201, 201])
    expect(new Set(results.map((r) => JSON.parse(r.body).id)).size).toBe(1)
    const other = await post("/api/bookings", booking({ checkOut: day(63) }), headers)
    expect(other.statusCode).toBe(422)
  })

  it("refuses a block over a stay, and a stay over a block", async () => {
    const created = JSON.parse((await post("/api/bookings", booking())).body)
    expect((await post("/api/room-blocks", block(created.roomId))).statusCode).toBe(409)

    const rows = await client`select id from rooms where room_type_id = 3`
    for (const { id } of rows) {
      if (id !== created.roomId) expect((await post("/api/room-blocks", block(id))).statusCode).toBe(201)
    }
    expect((await post("/api/bookings", booking())).statusCode).toBe(409)
  })

  it("never lets a block and a booking both win the same room", async () => {
    const [room] = await client`select id from rooms where room_type_id = 3 order by id limit 1`
    await Promise.all([post("/api/room-blocks", block(room!.id)), post("/api/bookings", booking())])
    const clash = await client`
      select 1 from bookings b join room_blocks k on k.room_id = b.room_id
      where b.status in ('hold', 'confirmed', 'checked_in')
        and daterange(b.check_in, b.check_out) && daterange(k.starts_on, k.ends_on)`
    expect(clash).toHaveLength(0)
  })

  it("availability drops to zero exactly when booking is refused", async () => {
    const query = `/api/availability?roomTypeId=3&from=${day(60)}&to=${day(62)}`
    let free = JSON.parse((await app.inject({ method: "GET", url: query })).body)[0].available
    while (free-- > 0) expect((await post("/api/bookings", booking())).statusCode).toBe(201)
    expect(JSON.parse((await app.inject({ method: "GET", url: query })).body)[0].available).toBe(0)
    expect((await post("/api/bookings", booking())).statusCode).toBe(409)
  })

  it("answers 404 or 422 for unknown rooms and huge ranges", async () => {
    const get = (url: string) => app.inject({ method: "GET", url })
    expect((await get(`/api/availability?roomTypeId=999&from=${day(1)}&to=${day(2)}`)).statusCode).toBe(404)
    expect((await get("/api/availability?roomTypeId=1&from=0001-01-01&to=9999-01-01")).statusCode).toBe(422)
    expect((await post("/api/room-blocks", block(999999))).statusCode).toBe(404)
  })
})
