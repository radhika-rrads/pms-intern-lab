import "reflect-metadata"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify"
import { createDatabase } from "@pms/db"
import { addDays, todayIn } from "@pms/domain"
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const url = process.env.DATABASE_URL ?? "postgres://pms:pms@localhost:5433/pms"

const dbUp = await (async () => {
  try {
    const { client } = createDatabase(url, { max: 1 })
    await client`select 1`
    await client.end()
    return true
  } catch {
    return false
  }
})()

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

afterAll(async () => {
  if (app) await app.close()
})

const post = (payload: unknown) =>
  app.inject({ method: "POST", url: "/api/bookings", payload: payload as object })

describe.skipIf(!dbUp)("booking races (D3)", () => {
  it("never double-books: parallel requests for a category win once per free room, the rest get 409", async () => {
    await app.inject({ method: "POST", url: "/api/admin/reset" })
    const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")

    const requests = Array.from({ length: 10 }, (_, i) =>
      post({
        roomTypeId: 3, // SUITE
        checkIn: addDays(today, 20),
        checkOut: addDays(today, 22),
        source: "walkin",
        guest: { name: `Racer ${i}`, email: `racer${i}@example.com` },
      }),
    )
    const results = await Promise.all(requests)
    const statuses = results.map((r) => r.statusCode)

    expect(statuses.filter((s) => s >= 500)).toHaveLength(0)
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true)

    const created = results.filter((r) => r.statusCode === 201).map((r) => JSON.parse(r.body).roomId)
    expect(created.length).toBeGreaterThan(0)
    expect(new Set(created).size).toBe(created.length) // no room was given out twice
  })

  it("returns 409, not 500, when the only matching room is taken", async () => {
    await app.inject({ method: "POST", url: "/api/admin/reset" })
    const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")
    const stay = { checkIn: addDays(today, 40), checkOut: addDays(today, 42) }

    // Take every suite (4 rooms), then ask for a fifth.
    for (let i = 0; i < 4; i++) {
      const ok = await post({ roomTypeId: 3, ...stay, source: "walkin", guest: { name: `Fill ${i}` } })
      expect(ok.statusCode).toBe(201)
    }
    const extra = await post({ roomTypeId: 3, ...stay, source: "walkin", guest: { name: "Too late" } })
    expect(extra.statusCode).toBe(409)
    expect(JSON.parse(extra.body).error).toBe("room_unavailable")
  })

  it("returns 404 for an unknown room category", async () => {
    const today = todayIn(process.env.PROPERTY_TZ ?? "Asia/Kolkata")
    const res = await post({
      roomTypeId: 999,
      checkIn: addDays(today, 5),
      checkOut: addDays(today, 6),
      source: "walkin",
      guest: { name: "Nobody" },
    })
    expect(res.statusCode).toBe(404)
  })
})