import CryptoKit
import Foundation
@testable import CoByteCore

/// Cross-language Track 0 golden vectors mirrored from `packages/surface-bridge/src/remote.test.ts`.
enum GoldenVector {
    static let hostPrivateScalar = Data(repeating: 0x11, count: 32)
    static let clientPrivateScalar = Data(repeating: 0x22, count: 32)
    static let identityPrivateScalar = Data(repeating: 0x33, count: 32)

    static let hostKey =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAhfmF_C2RDkoJ4-WmZ5pojpPLBUr321s32bluAKC1O0ZSn3ry5dxLS3aPKhaqHZaVvRfx1hZllLyiXxlMG5XlA"
    static let clientKey =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1lqTl3yqPRsIGFL_V6eeRl8WYFdzBLrq1QXdOkhYnPNQGF6JU3LfYiHqOhN1V-Rz_dtnVfBb1QfDxTP86ckShQ"
    static let deviceKey =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEUadYCDOJjqGxg8vXNQpAmQeMbvHB4Y6XDNdoMDXyXn0BEFInErC1p8_wgWhUhphKlOaDHtrEbnNg-p2DSnqBoQ"
    static let signingKey = "MCowBQYDK2VwAyEAu5S8y2b6A7k4D1r8T3v0X5z9N2q6W4e1R7y3U8i0O2M"
    static let inviteCode = "cobyte-pair-golden-code-v1"
    static let deviceId = "11111111-2222-4333-8444-555555555555"
    static let expiresAt: UInt64 = 1_760_000_060_000

    static let sharedSecretHex = "ccfc261f58193c98ca4ad4a53bbac6f0ee29bc4d48438090446908622ca79af6"
    static let transcriptDigestHex = "a89bf588eaa4b6e266b3ef525b0a3d6011a1f03fd8b9fb5bd99755bbebcba251"
    static let saltHex = "c5d5e8a18d044623a36cea173578bfd0d33231a608135790f43542a402722fc9"
    static let toHostHex = "bcf8b397ed1210eeee052cb30c4dd629419f0d02904d412e163ac9ce107a4fb2"
    static let toClientHex = "4feca76f4f6ebb484ab8af8b92b4d60a85d18a42f77632f4a7bc5e6def4fc93d"
    static let sasBitsHex = "ebf5f5d8"
    static let sas = "765016"

    static let pairProofIv = Data([
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
    ])
    static let pairProof = "AAECAwQFBgcICQoL0T40FMqmgqhxNai3IOPprw"

    static let reqTime: UInt64 = 1_760_000_000_000
    static let reqTimeBeHex = "00000199c82cc000"
    static let reqIv = Data([
        0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b,
    ])
    static let reqNonce = "EBESExQVFhcYGRob"
    static let reqAadJson =
        #"["cobyte.req.v1","11111111-2222-4333-8444-555555555555","EBESExQVFhcYGRob",1760000000000]"#
    static let reqAadHex =
        "5b22636f627974652e7265712e7631222c2231313131313131312d323232322d343333332d383434342d353535353535353535353535222c2245424553457851564668635947526f62222c313736303030303030303030305d"
    static let reqPlaintext = Data(#"{"op":"ping","params":{"seq":1}}"#.utf8)
    static let reqBody = "QHwLNM7BgVreiDSRlKjzSX6Aheyuowbh4IMc6G25lbw4G4b1rQpUVzbCCu82CZNC"
    static let reqProof =
        "OEb9-aot2UrPYjfZqKOGCWuJPMxYz3aZUQcsIfE1-7JDLc4NI5PG3M74AZOUeixih28OW1oWYGaHX4iFZ6ngXg"

    static let replyIv = Data([
        0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x2b,
    ])
    static let replyIvB64u = "ICEiIyQlJicoKSor"
    static let replyAadJson =
        #"["cobyte.reply.v1","cobyte.req.v1","11111111-2222-4333-8444-555555555555","EBESExQVFhcYGRob",1760000000000]"#
    static let replyAadHex =
        "5b22636f627974652e7265706c792e7631222c22636f627974652e7265712e7631222c2231313131313131312d323232322d343333332d383434342d353535353535353535353535222c2245424553457851564668635947526f62222c313736303030303030303030305d"
    static let replyPlaintext = Data(#"{"ok":true,"seq":1}"#.utf8)
    static let replyBody = "y_fpOHz39l6v8J0u9n_3qWG2wjeUfDo18fxhY-Ns2f1iUfo"

    static let frameC1Hex =
        "c131313131313131312d323232322d343333332d383434342d35353535353535353535353500000199c82cc000101112131415161718191a1b3846fdf9aa2dd94acf6237d9a8a386096b893ccc58cf769951072c21f135fbb2432dce0d2393c6dccef80193947a2c62876f0e5b5a166066875f888567a9e05e407c0b34cec1815ade88349194a8f3497e8085ecaea306e1e0831ce86db995bc381b86f5ad0a545736c20aef36099342"
    static let frameC2Hex =
        "c2202122232425262728292a2bcbf7e9387cf7f65eaff09d2ef67ff7a961b6c237947c3a35f1fc6163e36cd9fd6251fa"

    static var invite: RemoteInvite {
        RemoteInvite(
            code: inviteCode,
            hostKey: hostKey,
            signingKey: signingKey,
            expiresAt: expiresAt
        )
    }

    static var wireRequest: RemoteRequest {
        RemoteRequest(
            kind: "req",
            deviceId: deviceId,
            nonce: reqNonce,
            time: reqTime,
            body: reqBody,
            proof: reqProof
        )
    }

    static var wireReply: RemoteReply {
        RemoteReply(iv: replyIvB64u, body: replyBody)
    }

    static func hexToData(_ hex: String) -> Data {
        var bytes = Data()
        bytes.reserveCapacity(hex.count / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            let byte = UInt8(hex[index..<next], radix: 16)!
            bytes.append(byte)
            index = next
        }
        return bytes
    }

    static func dataToHex(_ data: Data) -> String {
        data.map { byte in
            let hex = String(byte, radix: 16, uppercase: false)
            return hex.count == 1 ? "0" + hex : hex
        }.joined()
    }
}
