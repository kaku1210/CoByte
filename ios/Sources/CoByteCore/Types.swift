import Foundation

/// Phase 0 request envelope. The request nonce is independent of the AES-GCM IV.
struct RemoteRequest: Codable, Equatable {
    let deviceId: String
    let nonce: UUID
    let time: Date
    let body: Data
    let proof: Data
}
