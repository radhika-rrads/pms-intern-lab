import { Module } from "@nestjs/common"
import { AvailabilityService } from "./availability.service"
import { BookingActionsService } from "./booking-actions.service"
import { BookingService } from "./booking.service"
import { BookingsController } from "./bookings.controller"
import { RoomBlockService } from "./room-block.service"

@Module({
  controllers: [BookingsController],
  providers: [BookingService, BookingActionsService, AvailabilityService, RoomBlockService],
  exports: [BookingService],
})
export class BookingsModule {}