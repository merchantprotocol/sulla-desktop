# Memory codec v2

`@sulla/vault-crypto/memory` implements the shared, versioned record codec used for Cloud-managed at-rest memory encryption. Sulla Cloud Workers can decrypt records for the authenticated owner; this format protects stored records from plaintext disclosure in D1 and backups, with the Worker as the trusted decryption boundary. Cloud-managed key material must be supplied at runtime by the injected KEK provider and must never be embedded in source or logs.

## Key hierarchy

Each user receives an independently generated 32-byte data encryption key (DEK). The codec never derives key material from `userId`; the identifier is used only for authenticated context. `MemoryKeyring` wraps each DEK with a 32-byte Cloud key-encryption key (KEK) using AES-256-GCM and a fresh 12-byte nonce. KEK version `kv` is stored with the wrapping object so old keys remain available during rotation.

The compact JSON-safe wrapped form is:

```json
{"v":2,"kv":7,"w":"<base64 nonce || ciphertext || tag>"}
```

The decoded `w` is 60 bytes for a 32-byte DEK. Its AAD is UTF-8 `SVmemkek002|<userId>|<kekVersion>`. Rotation unwraps a DEK with the KEK version in the old object and wraps it with `currentVersion()`; the DEK itself remains unchanged.

HKDF-SHA-256 uses the DEK as IKM, an empty salt and exactly these UTF-8 info values:

| Purpose | HKDF info | Result |
| --- | --- | --- |
| Record encryption | `SVmem002-record` | AES-256-GCM key |
| Keyword/tag/kind index | `SVmem002-index` | HMAC-SHA-256 key |
| Record-state head | `SVmem002-head` | HMAC-SHA-256 key |

## Record envelope

The encrypted plaintext is compact UTF-8 JSON with this shape:

```json
{"format":2,"id":"record-id","kind":"note","text":"Example","tags":["sample"],"createdAt":"2026-12-23T00:00:00.000Z","sourceClient":"plugin"}
```

`tags` and `sourceClient` are optional. A record is encrypted with AES-256-GCM, a fresh 12-byte nonce and a 128-bit authentication tag. The exact AAD is compact JSON:

```json
["SVmem002","<userId>","<recordId>",<generation>,<keyVersion>]
```

The compact envelope stored for the record is:

```json
{"v":2,"kv":3,"n":"<base64 nonce>","c":"<base64 ciphertext || tag>"}
```

`kv` identifies the DEK version used for the record and must match the expected key version during decryption. A caller must pass the authenticated owner id, record id, generation and key version when opening an envelope. Any mismatch changes the AAD or is rejected before decryption. The default maximum plaintext is 16 KiB and can be lowered or raised through the codec constructor.

## Blind keyword index

Text indexing applies Unicode NFKC normalization, lowercases, splits on non-letter/non-number characters, drops terms shorter than two Unicode code points, deduplicates in first-seen order and caps each record at 256 distinct terms by default. Each term becomes the first 16 bytes of HMAC-SHA-256 under the per-user index key, encoded as unpadded base64url. Query terms use the same procedure. Tags and kinds are indexed as the exact prefixed normalized terms `tag:<tag>` and `kind:<kind>`; only their keyed hashes are searchable storage values. Tag and kind plaintext stays inside the encrypted envelope, not in plaintext columns.

The index leaks equality of terms under one user's index key and the count of distinct indexed terms (including equality/count patterns for tags and kinds). Those leaks are limited, keyed search hints; they avoid storing the search words themselves in plaintext. The Worker still decrypts the owning user's envelope before returning memory.

## Signed heads and token budget

`stateHash` is lowercase SHA-256 hex of compact JSON `[[id,generation,deleted],...]` sorted lexicographically by `id`. The head MAC is standard padded base64 of HMAC-SHA-256 over compact JSON `[seq,stateHash,deviceId]`, using the v2 head key. Verification recomputes the MAC and compares bytes without early exit.

`MemoryTokenEstimator` is a deterministic budget estimate: `ceil(UTF-8 byte length / 4)`. It is not a model tokenizer. Cloud should use this single estimator for stored-token quotas and its 10,000-token recall budget so those checks agree.

## Portability and compatibility

The memory subpath uses WebCrypto, `TextEncoder`/`TextDecoder`, and its small portable base64 helper. Its generated `dist/memory` module graph does not import the package's libsodium-backed root API. Existing root exports and Files Sync v1 / vault-item formats are unchanged. `src/memory/memory-codec-v2-vectors.json` is the deterministic known-answer vector data for the Unit Test Engineer; the vector inputs are synthetic.
