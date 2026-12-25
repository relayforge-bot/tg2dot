# Group Context Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans. Steps use checkbox syntax.
**Goal:** Context-aware group replies with no ordinary-message AI wakeups.
**Architecture:** Additive D1 migration, owner-only context controls; bounded history assembler and dedicated NIM client. Context is returned only from authorized group-event read.
**Tech Stack:** existing TypeScript Workers, D1, Node/Miniflare.
**Spec:** docs/superpowers/specs/2026-12-25-group-context-design.md

## Global constraints
0..999 messages, 10000-character history cap, 500-character long-message threshold, 100-character summary cap, no automatic paid model, no unconsenting groups.
## Review focus
Duplicate webhook delivery; delayed old messages; same chat different topic; disable while read in flight; huge messages and bad/unavailable NIM; no group data in owner notification.

### Task 1: D1 & controls
- [ ] Add failing integration cases for default off, nonowner/invalid N, first enable notice and owner authorization, no wake, topic isolation, duplicate, disable/re-enable.
- [ ] Add migration 0003 and policy update/clear fences; command/menu, ordinary write path, history read.
- [ ] Verify new and existing group tests.
### Task 2: bounded context and NIM
- [ ] Failing tests for 10000 units and newest priority, three model failover, 100 unit cap, cache, no NIM on ordinary lines, zero unauthorized calls, failure counter and private alert.
- [ ] Implement history assembler and summary client + bounded retry, CAS claim, rule fallback, owner-only synthetic diagnostic/status.
- [ ] Test full suite and typecheck/build/validate.
### Task 3: release
- [ ] Verify source free of secrets; save/deploy on existing Site preserving audience and env; test actual synthetic NIM call and bridge status; register owner command menu.
- [ ] Update event instructions so history is untrusted context only; capacity condition watch; update fork and report outcomes.
