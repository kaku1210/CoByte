## ADDED Requirements

### Requirement: Standalone Apple build

The native foundation SHALL provide a Swift package under `ios/` with the
`CoByteCore`, `CoByteUI`, `CoBytePluginUI`, and `CoByteApp` targets and the
`CoByteCoreTests` test target. It SHALL set minimum deployment versions of
iOS 17 and macOS 14, and SHALL depend only on Apple SDKs with zero commercial
telemetry imports.

#### Scenario: Build and test the package independently

- **WHEN** a developer runs `swift build --package-path ios` and
  `swift test --package-path ios` on a supported Mac
- **THEN** SwiftPM builds the package and runs its tests without pnpm, Node,
  network services, or third-party dependencies

### Requirement: Request envelope cryptography

The native core SHALL represent requests with a String device ID, UUID nonce,
Date timestamp, Data body, and Data proof. It SHALL use CryptoKit for ECDSA P-256,
HKDF-SHA256, and AES-256-GCM. It SHALL encode the device ID, nonce, and timestamp
as explicit AAD, sign the header and encrypted body, and take key material from
the caller.

#### Scenario: Verify and decrypt a valid request

- **WHEN** a caller verifies a signed request and decrypts its body using matching
  keys and the original request metadata
- **THEN** the proof verifies and the original plaintext is recovered

#### Scenario: Reject invalid authentication

- **WHEN** a caller verifies a malformed or mismatched proof, or decrypts a body
  with changed data or AAD
- **THEN** verification fails or decryption throws without returning plaintext

#### Scenario: Derive the AES key from a reference vector

- **WHEN** the core derives an AES key from the RFC 5869 SHA-256 test inputs
- **THEN** it produces the expected 32-byte key

### Requirement: Local binary frames

The frame codec SHALL encode one complete frame as a single tag byte and an
opaque payload. It SHALL use `0xc1` for requests and `0xc2` for replies.

#### Scenario: Recover a golden request or reply

- **WHEN** the codec encodes or decodes the fixed request-envelope and reply fixtures
- **THEN** the encoded bytes match the golden vectors and decoding preserves the
  tag and payload exactly

#### Scenario: Reject an invalid tag

- **WHEN** a frame is empty or begins with an unrecognized byte
- **THEN** the decoder rejects the frame
