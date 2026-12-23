# Reports and the admin queue (v1.2.69)

Any signed-in user can report another user from a message's menu
(Report → reason → optional detail). The reported user is never
notified; blocking remains the immediate self-protection. Reports
are stored in the accounts Durable Object (`report:` records),
deduplicated while open for the same reporter/target/message, and
rate-limited to 10 per reporter per day.

## Who sees the queue

Admins are named by the `ADMIN_USERNAMES` Worker variable
(comma-separated usernames, case-insensitive). Set it in Cloudflare
(Workers → voidchat → Settings → Variables) or as a Wrangler var,
for example `ADMIN_USERNAMES=abhishek`. Until it is set, reports are
stored but the queue is visible to nobody — there is no default or
hard-coded admin.

Admins get a "Report queue" row in Settings: open reports first,
with reporter, target, reason, detail, chat/message references, and
Resolve/Dismiss actions. Resolving never notifies either side.
Non-admins get 403 from `GET /api/reports` and the row never renders.
