# Context Capsule Contract

Task packet version 3 may include a bounded `context_capsule` so an external
worker receives the few project facts needed for the current task without raw
orchestrator history or direct memory-system access.

Each item carries `source_uri`, `authority`, bounded `content`, and `sha256`.
The capsule carries its own SHA-256 over normalized item content. It accepts at
most 32 items, 16 KiB per item, and 64 KiB total. Raw session and peer-resource
URIs are rejected.

Capsule data is candidate context. It cannot authorize a provider, expand a
write set, alter frozen interfaces, or weaken forbidden actions. Credentials,
complete environment dumps, hidden reasoning, and another reviewer's
first-round conclusion are forbidden.
