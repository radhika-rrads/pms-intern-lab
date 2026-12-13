import { Controller, Headers, Inject, Param, Post, Req, Res } from "@nestjs/common"
import { channelEvent } from "@pms/contracts"
import type { FastifyReply, FastifyRequest } from "fastify"
import { DomainError } from "../common/domain-error"
import { ChannelService } from "./channel.service"
import { isValidSignature } from "./signature"

@Controller("webhooks")
export class ChannelController {
  constructor(@Inject(ChannelService) private readonly channels: ChannelService) {}

  @Post("channel/:code")
  async inbound(
    @Param("code") code: string,
    @Headers() headers: Record<string, string | undefined>,
    @Req() request: FastifyRequest & { rawBody?: string },
    @Res() reply: FastifyReply,
  ) {
    // Read per request. The fallback is the mock channel's default, for this lab only.
    const secret = process.env.CHANNEL_WEBHOOK_SECRET || "dev-shared-secret"
    const signed = isValidSignature(
      secret,
      headers["x-channel-timestamp"],
      headers["x-channel-signature"],
      request.rawBody ?? "",
    )
    if (!signed) return reply.status(401).send({ error: "invalid_signature" })

    const event = channelEvent.parse(request.body)
    if (Number.isNaN(Date.parse(event.occurred_at))) {
      throw new DomainError("validation_error", "Request failed validation", 422, [
        { path: "occurred_at", message: "expected an ISO-8601 instant" },
      ])
    }

    try {
      const status = await this.channels.handle(code, event)
      return reply.status(status === "parked" ? 202 : 200).send({ status })
    } catch (error) {
      if (error instanceof DomainError && error.code === "room_unavailable") {
        return reply.status(409).send({ error: "sold_out" })
      }
      throw error
    }
  }
}
