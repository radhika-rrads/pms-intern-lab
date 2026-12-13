import "reflect-metadata"
import { createHmac } from "node:crypto"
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

function event(
  type: "created" | "modified" | "cancelled",
  ref: string,
  id: string,
  extra: Record<string, unknown> = {},
) {
  return {
    event_id: id,
    event_type: `reservation.${type}`,
    occurred_at: new Date().toISOString(),
    payload: {
      external_ref: ref,
      room_type_code: "STANDARD",
      check_in: day(20),
      check_out: day(22),
      guest: { name: "OTA Guest", email: `${ref.toLowerCase()}@example.com` },
      ...extra,
    },
  }
}

async function send(body: unknown, signature?: string) {
  const raw = JSON.stringify(body)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const secret = process.env.CHANNEL_WEBHOOK_SECRET || "dev-shared-secret"
  const res = await app.inject({
    method: "POST",
    url: "/webhooks/channel/booking_com",
    headers: {
      "content-type": "application/json",
      "x-channel-timestamp": timestamp,
      "x-channel-signature":
        signature ?? `sha256=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`,
    },
    payload: raw,
  })
  return { code: res.statusCode, body: JSON.parse(res.body) }
}

const rowsFor = (ref: string) => client`select * from bookings where external_ref = ${ref}`

describe.skipIf(!dbUp)("channel webhook", () => {
  it("rejects a bad signature", async () => {
    const res = await send(event("created", "T-SIG", "e1"), "sha256=deadbeef")
    expect(res).toEqual({ code: 401, body: { error: "invalid_signature" } })
  })

  it("applies a retry storm exactly once", async () => {
    const evt = event("created", "T-STORM", "e1")
    const results = await Promise.all(Array.from({ length: 5 }, () => send(evt)))
    expect(results.map((r) => r.body.status).sort()).toEqual([
      "applied",
      "duplicate",
      "duplicate",
      "duplicate",
      "duplicate",
    ])
    expect(await rowsFor("T-STORM")).toHaveLength(1)
  })

  it("parks a cancel that arrives first and replays it during the create", async () => {
    const cancel = await send(event("cancelled", "T-OOO", "e-cancel"))
    expect(cancel).toEqual({ code: 202, body: { status: "parked" } })
    expect((await send(event("created", "T-OOO", "e-create"))).body.status).toBe("applied")
    const [row] = await rowsFor("T-OOO")
    expect(row!.status).toBe("cancelled")
  })

  it("ignores a modification of a cancelled booking", async () => {
    await send(event("created", "T-OLD", "s1"))
    await send(event("cancelled", "T-OLD", "s2"))
    const res = await send(event("modified", "T-OLD", "s3", { check_in: day(30), check_out: day(32) }))
    expect(res).toEqual({ code: 200, body: { status: "ignored" } })
    const [row] = await rowsFor("T-OLD")
    expect(row!.status).toBe("cancelled")
  })

  it("moves a live booking and keeps its room when possible", async () => {
    await send(event("created", "T-MOD", "m1"))
    const [before] = await rowsFor("T-MOD")
    const res = await send(event("modified", "T-MOD", "m2", { check_in: day(21), check_out: day(24) }))
    expect(res.body.status).toBe("applied")
    const [after] = await rowsFor("T-MOD")
    expect(after!.room_id).toBe(before!.room_id)
    expect(after!.version).toBe(2)
  })

  it("never oversells in a burst: the losers get sold_out", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        send(event("created", `T-BURST-${i}`, `b${i}`, { room_type_code: "SUITE" })),
      ),
    )
    expect(results.every((r) => r.code === 200 || r.code === 409)).toBe(true)
    expect(results.filter((r) => r.code === 200)).toHaveLength(4)
    expect(results.filter((r) => r.code === 409).map((r) => r.body)).toEqual([
      { error: "sold_out" },
      { error: "sold_out" },
    ])
  })

  it("reuses the guest with the same email", async () => {
    const guest = { name: "Same Person", email: "Same@Example.com" }
    await send(event("created", "T-G1", "g1", { guest }))
    await send(event("created", "T-G2", "g2", { guest: { ...guest, email: "same@example.com" } }))
    const rows = await client`select distinct guest_id from bookings where external_ref in ('T-G1', 'T-G2')`
    expect(rows).toHaveLength(1)
  })

  it("answers 422 or 404, never 500, for bad input", async () => {
    const inverted = event("created", "T-BAD", "x1", { check_in: day(9), check_out: day(7) })
    expect((await send(inverted)).code).toBe(422)
    const unknown = event("created", "T-CAT", "x2", { room_type_code: "PENTHOUSE" })
    expect((await send(unknown)).code).toBe(404)
  })
})
