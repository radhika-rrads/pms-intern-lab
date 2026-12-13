import { Inject, Module, type OnModuleInit } from "@nestjs/common"
import { HttpAdapterHost } from "@nestjs/core"
import type { FastifyInstance, FastifyRequest } from "fastify"
import { BookingsModule } from "../bookings/bookings.module"
import { ChannelController } from "./channel.controller"
import { ChannelService } from "./channel.service"

@Module({
  imports: [BookingsModule],
  controllers: [ChannelController],
  providers: [ChannelService],
})
export class ChannelModule implements OnModuleInit {
  constructor(@Inject(HttpAdapterHost) private readonly host: HttpAdapterHost) {}

  /**
   * The HMAC is over the exact bytes sent, so keep them next to the parsed JSON.
   * Done here, not in main.ts, so tests that build the app themselves get it too.
   */
  onModuleInit() {
    const fastify = this.host.httpAdapter.getInstance() as FastifyInstance
    fastify.removeContentTypeParser("application/json")
    fastify.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (request: FastifyRequest & { rawBody?: string }, body: string, done) => {
        request.rawBody = body
        if (body === "") return done(null, undefined)
        try {
          done(null, JSON.parse(body))
        } catch {
          done(null, body) // not JSON: the route's schema rejects it with 422
        }
      },
    )
  }
}
