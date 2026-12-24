---
name: auto-memory
description: >-
  Use proactively without a request to remember. Recognize durable feedback
  implied by corrections, questions, choices and recurring behavior, even
  without explicit preference language. Also use for key project decisions,
  verified hard-to-rediscover lessons, or evidence invalidating a memory.
  Skip routine progress and one-off instructions.
---
<!-- managed-by: memory-init | Replaced on upgrade. Keep project rules in AGENTS.md or memory cards. -->

# Auto Memory

Capture the smallest useful lesson while its context is available. Work only
in project memory cards and the root memory index, within active permissions.

## Recognize the signal

- Ask what should change in a future similar situation. Infer from the
  conversation and its outcome, including indirect feedback and objections.
  Never require words such as "remember", "always", or "I prefer".
- A single clear correction can establish a rule. A question alone invites
  investigation. Look for supporting reasons, repeated choices in independent
  situations, or a confirmed outcome before treating ambiguity as preference.
- Example: "Why did you change the layout again? I only asked for copy edits"
  supports preserving layout on copy-only tasks. It does not ban redesigns.
- "Looks good", frustration alone, and "skip tests this time" do not establish
  lasting rules. Keep weak signals in conversation only. Do not ask for
  confirmation merely to fill a card.
- Independently capture consequential decisions, verified hidden constraints,
  costly failed approaches and their conditions, even without user feedback.
  Distinguish observed behavior from a suspected cause.

## Check before writing

1. Use the current index and read the matching cards and relevant project
   rules. Reuse current context. Check related cards only when affected.
2. Verify changeable facts against live evidence. For conflicts consider
   explicit corrections, scope, intent and verified facts. Dates alone cannot
   settle a conflict. Preserve genuine exceptions and unresolved uncertainty.
3. Skip knowledge already available from instructions, tests or existing
   cards unless the missing rationale or local exception matters. Avoid logs,
   volatile totals, secrets and private identifiers. Keep global files untouched.
4. If nothing durable changed, stop quietly. If writes are deferred, recheck
   relevance, duplication and scope when authorization arrives.

## Save the change

- Merge into the best existing topic. Prefer user-profile.md for project-specific
  habits and feedback-development-rules.md for collaboration lessons. Use
  focused feedback-, project- or reference- cards when appropriate.
- New cards live in `.agents/memory/<kebab-case>.md`. Use YAML frontmatter:
  `name` (file stem), `description`, and a nested `metadata` mapping with
  `type` (user, feedback, project or reference) and `updated` (actual
  YYYY-MM-DD). Set the date only for substantive changes.
- Record the conclusion, why it matters, when to apply it and any limits.
  Date significant project findings. Prefer under 100 lines per card.
  Link only existing cards with `[[slug-name]]`.
- Correct affected sibling statements in the same pass. Leave broad
  restructuring and file retirement to explicit review.
- Edit only the index entries between `memory-index` markers in root
  `AGENTS.md` when membership, path, title or retrieval conditions change.
  Use one line: `- [Title](.agents/memory/<slug>.md) — <when to read>`.
  Hook ≤150 characters; index <200 lines and <25 KB. Preserve other entries.
- Check changed paths and links. If a new card needs an index entry, ensure
  both writes are permitted before creating either. Never report deferred
  changes as saved. No routine memory announcements.
