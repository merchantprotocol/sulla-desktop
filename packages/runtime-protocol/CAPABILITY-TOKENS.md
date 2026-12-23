# Capability token signing

Cloud plugin access tokens use a dedicated signing key owned by Sulla Cloud. Never reuse the user-session JWT secret. This token format is intentionally `kid`-free; deploy a single active key for a verifier audience and rotate it by coordinated issuer/verifier rollout. Every verifier must pin the expected audience for its route or service; never accept a token merely because its signature is valid.
