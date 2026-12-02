# Remote transports

The hosted CoByte Connect account service and its relay have been retired. Existing Connect credentials and stored tunnel configuration cannot start a connector. Old Connect API calls return HTTP 410. Local pairing, service installation, CLI status, npm self-update, and desktop update use the host directly.

| Transport                | Activation and ownership                                                                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LAN or tailnet IP        | The host listens on the configured interface. Pair directly with the host using its address and a pairing credential.                                                              |
| Tailscale Serve          | The optional host integration uses the operator's Tailscale installation. The server starts the Serve integration only when enabled.                                               |
| ExternalTunnel           | The host tunnel service manages the configured external tunnel. Host control operations keep their existing approval requirements.                                                 |
| Self-hosted CoByte Relay | The remote gateway plugin opens an outbound connection to the configured Go or Cloudflare relay. The desktop connector pairs using an invitation and the host's verification code. |

Tailscale Serve and ExternalTunnel remain host services. Their lifecycle belongs to the host because they operate local processes and host settings. The remote gateway plugin owns relay pairing and encrypted transport. See the [desktop connector handoff](../cobyte/desktop-relay-connector-handoff.md) for its pairing flow.
