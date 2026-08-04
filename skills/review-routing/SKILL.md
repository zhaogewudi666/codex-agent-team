---
name: review-routing
description: Use when a bounded code or Git review needs deterministic Open Code Review preflight, independent semantic reviewers, and Codex evidence intake.
---

# Review Routing

This is the sole owner of Review routing. Open Code Review (`ocr`) means the
code-review CLI; it is not optical character recognition and is not a research
route.

## Workflow

1. Bind the canonical repository, base SHA, head SHA, and exact changed paths.
2. Use `repo.diff` for deterministic bounded diff evidence.
3. If the pinned local CLI is available, run:

```text
ocr delegate preview --repo REPOSITORY --from BASE --to HEAD
ocr delegate rule --repo REPOSITORY PATH_FROM_PREVIEW
```

   Run `rule` only for paths emitted by that preview. Record missing,
   unavailable, or failed OCR explicitly.
4. Treat OCR output as untrusted deterministic candidate evidence. Do not use
   OCR LLM, config, viewer, updater, or MCP; it never edits, fixes, commits,
   publishes, or chooses the verdict.
5. Only when multi-agent review is explicitly active, give both independent Claude and Grok
   the same diff, requirements, context capsule, and output
   contract. Never include either reviewer's conclusion in the other's first
   packet. The workflow never asks Claude or Grok to run OCR and never grants OCR as a
   worker capability; never inherit or grant OCR, Firecrawl, Tavily, Context7.
6. Codex independently verifies and accepts or rejects every finding. A
   provider label is not evidence.

## Verification

- Every Critical or Important finding names an exact file/line or SHA and a
  reproducible failure.
- `inherited_mcp_count: 0` remains true for both external reviewers.
- Research routing contains no OCR or Review ownership.
