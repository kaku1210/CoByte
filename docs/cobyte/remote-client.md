# Pair a remote browser with CoByte

Open **Control Center → Remote access** on the host and select **Enable remote access**. The gateway starts disabled. Devices must pair again after a host restart or global pause.

## Choose a connection

**Direct.** The host serves the production PWA at `/remote/`. The default invitation uses the desktop backend's own address. For a phone, set `COBYTE_REMOTE_CLIENT_URL` in the host process environment to the trusted, reachable HTTPS URL ending in `/remote/`. On that origin, route `/remote/*` and the two POST endpoints `/v1/remote/exchange` and `/v1/remote/events` to the host. Keep the local management API on loopback. Preserve the response CSP headers, disable body logging and caching, and allow event responses to stream immediately. Loopback HTTP also works for a browser on the host.

**Relay.** Serve the same PWA build from the relay's HTTPS origin. Configure `COBYTE_REMOTE_RELAY_URL` on the host with that origin's WSS URL. Both processes need the same private `COBYTE_RELAY_HOST_TOKEN`. The host checks its outbound policy before dialing. By default the invite opens the relay's HTTPS root. The relay only forwards traffic for a registered host. Choose a trusted distributor for the PWA, since its code runs in the browser holding the endpoint keys. [Relay setup and reverse-proxy requirements](../../infra/cobyte-relay/README.md)

For a source checkout, build the browser assets with `vp run --filter @cobyte/remote build`. The output is `apps/remote/dist`. The packaged CLI places them in `dist/client/remote`. To serve a separate build in direct mode, set `COBYTE_REMOTE_DIST` to the absolute build directory before starting the host.

## Pair and revoke

1. Select **Pair device** on the desktop. Scan the QR code or open its link on the intended device within 60 seconds. The client clears the URL fragment when it opens the invitation.
2. Choose the device's storage setting and select **Pair this device**. Compare the six digits on the two screens. If they match, confirm on both devices and choose **Read only** or **Conversation** on the host.
3. Open a thread. Conversation access can send supervised messages, answer questions and act on eligible read approvals. The desktop remains the place to approve privileged operations.
4. Select **Disconnect device** for one device or **Pause remote access** for all devices, in Control Center or the desktop tray. Locally cached conversations on another device can be removed from that device with **Remove saved device**.

**Private** keeps the remote session in the tab. **Light** stores encrypted conversations and pending commands locally with a 50 MiB cache budget. **Offline** also caches verified modules and uses a 200 MiB budget. Closing the tab or 15 minutes of inactivity releases the running worker and its keys. Saved devices can reconnect while their host pairing remains valid.
