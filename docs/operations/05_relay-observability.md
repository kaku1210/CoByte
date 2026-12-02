# Self-hosted relay health

Both relay implementations expose `GET /healthz`. A successful response confirms that the relay process is reachable. Verify host registration and pairing separately using the [desktop connector guide](../cobyte/desktop-relay-connector-handoff.md).

Keep payload and credential logging disabled on the reverse proxy. See the [Go deployment guide](../../infra/cobyte-relay/README.md) and [Cloudflare configuration](../../infra/cobyte-relay-cf/README.md) for each transport.
