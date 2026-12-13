# Notes

## Status

Done: D1, D2, D3, front-desk actions, channel webhook, guest matching, room blocks, `Idempotency-Key` and availability.

## The four questions

### 1. Why is `SELECT ... FOR UPDATE` not enough when choosing a free room?

`FOR UPDATE` locks only rows that already exist. A room being free means there is no overlapping booking row, so there is nothing to lock among the bookings.

In `claimRoom` (`booking.service.ts`) I lock the category's `rooms` rows instead, in id order, and then read bookings and blocks. Competing requests take turns, and the second one sees what the first committed. This works only if every writer takes the same lock. Room blocks follow the same rule: `RoomBlockService` locks the `rooms` row before checking for stays, so a block and a booking for one room cannot both pass their checks. That matters because the two exclusion constraints are on separate tables and cannot see each other. Code or SQL that skips the lock is not stopped by it.

### 2. What if the process crashes between inserting the booking and its event?

Both inserts are in one transaction (`insertBooking`). If the process dies before commit, Postgres rolls back the guest, the booking and the event. Without the transaction there could be a booking with no audit row. Front-desk actions and channel events also write the change and its `booking_events` row in one transaction.

### 3. How is a stale hold released without a cron job?

It is released when something next needs it:
- Before choosing a room, `claimRoom` moves expired holds of that category to `cancelled` and records an event. If that booking attempt fails, the release rolls back too and happens on a later attempt.
- Confirming an expired hold cancels it, commits, and only then returns 409.
- Availability ignores expired holds when counting.

Creating a room block ignores expired holds but does not cancel them.

Until a booking attempt or a confirm releases it, the row still says `hold`.

### 4. Why keep the exclusion constraint if the service checks availability?

The check only describes what was visible when it ran. The constraint is enforced by the database on every write, including writers that skip my lock. When it raises `23P01`, the savepoint is rolled back and the next room is tried; if none is left the request gets 409.

## Other guarantees

| Guarantee | Why it holds | What would break it |
|---|---|---|
| Same-day turnaround | Stays are `[check_in, check_out)` in `overlaps()` and in the constraint | Using `<=` again |
| Bad dates give 422 | Zod schema for order and length; `checkBookingWindow` for past and horizon | A new entry point that skips them |
| One effect per channel event | Unique `(channel_id, event_id)`, inserted in the same transaction as the effect | Committing the event row separately |
| Cancel before create | Advisory lock per reservation; parked events are replayed in the create's transaction | Removing the lock |
| Cancelled bookings stay cancelled | Channel changes apply only to live bookings | Ordering by timestamp alone |
| Sold-out events can be retried | The event row rolls back with the failed booking | Storing it as processed |
| One action wins | The booking row is locked before its status is read | Reading the status without the lock |
| A booking and a block never share a room and night | Both paths lock the `rooms` row, then check the other table | A new write path that skips the lock |
| A repeated `Idempotency-Key` returns the same booking | Advisory lock on the key; key and booking commit together | Saving the key in a separate transaction |
| Availability matches the booking engine | Same in-service rooms, stays and blocks, ignoring expired holds | Changing the rule in one place only, since the logic is not shared |
| One guest per email or phone | Advisory locks on the contact, then find or create | Inserting guests elsewhere; there is no unique index |

## Choices and limits

- "Today" comes from `PROPERTY_TZ` (default `Asia/Kolkata`), not the `properties.timezone` column.
- The webhook secret falls back to `dev-shared-secret`. Production should refuse to start without one.
- Webhook timestamps are signed but their age is not checked.
- A channel cancel for a checked-in guest is ignored.
- A matched guest keeps the stored name and contact details; email is matched before phone.
- Check-in and no-show are not restricted by date.
- Reusing an `Idempotency-Key` with a different body returns 422. A replay returns the booking as it is now.
- Date checks run before the key lookup, so a retry made after the check-in date has passed gets 422.
- Creating a room block writes no `booking_events` row, because it has no booking.
- Availability ranges are limited to 395 nights.
- Locking a whole category is simple but makes its bookings queue.
- Some rare combinations (a channel modification racing the release of the same expired hold, or changes that lock two categories) could deadlock and return 500. There is no retry, and I have no test for this.
