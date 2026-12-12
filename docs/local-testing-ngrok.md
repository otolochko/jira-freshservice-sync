# Local Testing with Polling

Automatic synchronization now uses outbound polling, so this guide no longer involves ngrok; the file keeps its historical name `local-testing-ngrok.md`. A public callback URL, ngrok tunnel, provider webhook and webhook token are not required.

1. Use Node.js 22 and run `npm ci`.
2. Copy `.env.example` to `.env`, generate a management secret with `openssl rand -hex 32`, and set `MANAGEMENT_API_TOKEN`.
3. Run `npm run build:css` and `npm run build:web`, then `npm run dev`.
4. Open `http://localhost:3000`, enter the management token, and create and test a Jira connection and a Freshworks connection on the **Connections** tab.
5. Create an integration that uses those two connections, with the intended direction and scoped filters. The default interval is 120 seconds; for a test account it can be set to 30 seconds.
6. Create or update a matching source ticket, wait for a discovery cycle plus queue processing, and check Activity logs and the destination.
7. Inspect **Settings → Scheduled Sync** for discovery errors and completed times. Changes older than the initial five-minute overlap require Bulk Migration.

Both provider APIs must be reachable from the service. If polling fails, the cursor is retained and the next attempt catches up. Old webhook URLs return 404. Outbound alert webhooks are configured independently.

See [Scheduled Synchronization](polling.md), [Deployment](deployment.md), and [Testing](testing.md).
