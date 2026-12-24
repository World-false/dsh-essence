---
name: session-memory-distill
description: >-
  Use only when the user explicitly requests session memory distillation
  or comprehensive project memory maintenance. Read every existing card,
  review the available conversation, reconcile the collection and verify
  the index even when there is nothing new to save. Never run automatically.
---
<!-- managed-by: memory-init | Replaced on upgrade. Keep project rules in AGENTS.md or memory cards. -->

# Session Memory Distill

Review the entire project memory collection. Change only what improves
accuracy, future decisions or retrieval. A general conversation summary
does not request memory maintenance.

## 1. Establish coverage before editing

- Read root `AGENTS.md`, its complete index and applicable project rules.
- Enumerate Markdown files under `.agents/memory/` independently of the
  index. Read every card in full, including unindexed cards. Identify any
  unexpected files before treating them as memory.
- Track each card's topic, claims, scope, links and index entry. Process large
  collections in batches. Revisit originals before changing nuanced material.
- Review the entire available conversation, including earlier decisions,
  corrections, reversals and final outcomes. Use any available summary with
  its limitations. Do not assume access to other sessions or missing turns.
- If coverage is incomplete, report the gap, continue independent checks
  and defer merges or retirements that depend on missing evidence.
- Complete the audit even in a fresh conversation with no new knowledge.

## 2. Extract useful knowledge

Look for information likely to change future decisions or prevent repeated
work. Include indirect feedback grounded in context and repeated choices.
A clear correction can be enough. Questions, casual praise, temporary
exceptions and unaccepted proposals alone do not establish durable rules.

| Type | Keep |
| --- | --- |
| user | Relevant environment, stable habits and project-specific preferences |
| feedback | Reusable corrections, validated approaches and collaboration constraints |
| project | Decisions, trade-offs, hidden dependencies, verified traps and failed experiments |
| reference | Useful pointers and the conditions for consulting them |

Skip routine progress, logs, code inventories, volatile counts, credentials,
secrets and unnecessary personal details. Retain meaningful measurements
with test conditions, dates and limits. Avoid restating available global
rules, project instructions or tests unless essential local context is missing.

## 3. Audit every card

- Check accuracy, usefulness, scope, duplication, omissions and discoverability.
  Compare related claims across the collection and against current instructions.
- Verify consequential or suspect technical claims using relevant live files,
  tests, documentation or measurements. Keep observations, simulations,
  hypotheses and confirmed causes distinct. Code inspection alone cannot
  establish a runtime result.
- Resolve preferences by explicit corrections, intended scope and final
  decisions. Resolve technical facts using appropriate evidence. Preserve
  valid local exceptions and historically useful reasoning. Neither age nor
  a later card edit decides which claim is correct.
- If uncertainty remains, retain useful context with a clear qualification.
  Surface unresolved conflicts only when they matter to future work.

## 4. Consolidate within authorization

Write only project cards in `.agents/memory/` and the root `AGENTS.md`
index entries. Respect active permissions, including separate approval for
deletion. If read-only, complete the review and report proposed changes.

- Update existing topics first. Add a focused card for substantial distinct
  knowledge. Combine overlapping claims and split unwieldy topics when this
  improves retrieval. Leave accurate, useful text untouched.
- Correct demonstrably stale statements. Preserve reasons, meaningful negative
  results, applicable conditions and exceptions. Do not erase a whole card
  by emptying it or dropping its index entry to bypass deletion approval.
  If retirement needs approval, keep the source discoverable and report it.
- Use descriptive kebab-case Markdown filenames and valid YAML frontmatter:
  `name` (file stem), `description`, and a nested `metadata` mapping with
  `type` from the table above and `updated` as an actual YYYY-MM-DD date.
  Refresh dates only on substantive changes. Date significant decisions
  separately when known. Never invent historical dates.
- Aim for fewer than 100 lines per card. Explain why and how to apply
  lessons. Use the project's language and conventions.

## 5. Reconcile and verify

- Compare the entire final collection with the index in both directions.
  Update only changed entries within the `memory-index` markers. Preserve
  unmanaged text, rule blocks and useful ordering. If boundaries are unclear,
  avoid guessing and report what needs repair.
- Each active card needs one entry:
  `- [Title](.agents/memory/<slug>.md) — <when to read>`.
  Use concrete tasks, symptoms or decisions. Hook ≤150 characters, one
  line per entry, index <200 lines and <25 KB. Consolidate before exceeding
  limits. Never silently omit cards to fit.
- Check every index target, frontmatter field and `[[slug-name]]` link
  against actual files. Fix unambiguous references and flag unresolved ones.
  Recheck affected links after any authorized move or removal.
- Confirm unrelated files and rules remain unchanged. Do not create a
  separate `.agents/memory/MEMORY.md`.

## 6. Report briefly

In the user's language, summarize coverage, meaningful changes, remaining
uncertainties and any approvals needed. Distinguish completed edits from
recommendations. If nothing needed changing, say so without an audit log.
