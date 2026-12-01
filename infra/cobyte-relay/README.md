# CoByte relay

A self-hosted, stateless Go service for the opt-in remote gateway. It stores only active host routes, concurrency counters, and short-lived failure windows in memory. The relay has no application decryption keys, payload logging, database, outbound dial target, or generic HTTP proxy.

## Run

Use Go 1.25 or later. Set `COBYTE_RELAY_HOST_TOKEN` in both the relay and the CoByte host server process environments to the same private random operator secret of 32–256 bytes. Keep it out of QR codes, browser storage, command arguments and proxy access logs.

```sh
CGO_ENABLED=0 go build -trimpath -o cobyte-relay .
./cobyte-relay --listen 127.0.0.1:8787 --static-dir /srv/cobyte/remote/dist
```

Terminate HTTPS/WSS at a reverse proxy, and forward only this service's origin to its loopback listener. Disable body logging, HTTP caching, response buffering, and compression on the exchange/events routes. The relay reads the immediate peer address by default. Enable `--trust-loopback-proxy` only if that proxy appends the real peer address to `X-Forwarded-For` and access to the listener is trusted. Static hosting is optional. The first load of the PWA trusts its static origin.

## Transport contract

- The host opens a binary WebSocket at `/v1/host/connect`, sending `Authorization: Bearer <operator secret>` and `X-CoByte-Route: <route digest>`. The digest is unpadded base64url SHA-256 of the UTF-8 bytes of the client route token, a separate random 32-byte value encoded as unpadded base64url. Active routes cannot be replaced. Disconnect removes the route and closes its streams.
- The relay is the yamux **client**. The host is the yamux **server**. The relay opens one stream per browser request. Only POST to `/v1/remote/exchange` or `/v1/remote/events` is accepted. Query parameters are rejected. The outer bearer token selects the route. The optional `X-CoByte-Device` pseudonym supplies an additional quota, never authentication.
- On each stream, the host receives one HTTP/1.1 request with the original allowlisted path, fixed Host `remote-gateway`, `Content-Type: application/octet-stream`, a known Content-Length (maximum 2 MiB), and `Connection: close`. The host must dispatch only its remote gateway. It returns a standard HTTP/1.1 response. Use chunked encoding for an open SSE stream. Responses carry `application/octet-stream` or `text/event-stream`; event bodies contain encrypted envelopes. Cookies, credentials, redirects and arbitrary host response headers never cross this interface.
- E2EE, local SAS confirmation, device proofs, permissions and command deduplication belong to the endpoints. A valid outer token alone only enables transport. The relay cannot inspect a pair code. The host signals failed authentication/pairing with HTTP 401/403, letting the relay throttle repeated failures on that route and source IP.
- Eight rejected attempts within a minute open a source failure window. Unknown-token guesses cannot interrupt a valid established stream. Up to 32 hosts register; concurrent request caps are 32 per host, 8 per peer IP and 6 per device hint (peer IP by default).
- `GET /healthz` returns only `ok`; routes, occupancy, keys and payloads are private.

## Verification

```sh
go test ./...
go vet ./...
go test -bench=BenchmarkRelayRoundTrip -benchmem -run '^$'
go test -bench=BenchmarkRelayHop -run '^$'
```

The round-trip benchmark measures a **full loopback request/response**, including the HTTP client, WS/yamux muxing, host echo, and response read. Its allocation count covers the entire harness. To measure a separate relay process, start a **disposable loopback relay** with the test-only operator token from `relay_test.go` and set `COBYTE_RELAY_BENCH_URL` to its HTTP origin. Use OS working set/RSS metrics for that process while the benchmark runs. The hop benchmark measures each direction independently by timestamping arrival of the complete payload at the host using the same monotonic clock as the HTTP client.
