# Agent Guidelines

> This file is auto-generated and should be immutable. NEVER edit it by hand.

Read `AGENTS.local.md` before starting; it takes precedence over this file within its scope.
`Prefer` and `consider` mark defaults that allow task-specific judgment; follow the other rules as stated.

## Language and Internationalization

- Communicate in the user's preferred language, following the current conversation when none is stated.
- Write `AGENTS.md` and code identifiers in English.
  Keep established technical terms in English where precision benefits.
- Keep user-facing text translatable through the project's localization mechanism.

## Working Principles

- When recurring cases support a shared rule, state it and suggest the abstraction or convention that follows.
  Distinguish evidence from inference, and do not invent abstractions merely to claim novelty.
- When replacing a design, update its callers and remove the superseded path in the same change.
  Keep a compatibility layer only when the user explicitly requests one; state its scope and removal condition.
- Rule out mistakes with types first; test what types cannot express, such as ordering, effects, and wiring.
  Test each behavior once, at the lowest layer that can genuinely exhibit it;
  package consumers test only their own wiring.
  Each test should catch a failure no other test does; revert the change to check,
  both when adding and when removing tests.
- When behavior can reject input, pair valid inputs with rejected counterparts,
  and assert the intended error and relevant failure invariants.
  Retain bug reproducers as regression tests.
- Before reporting a change as complete, run the project's documented build, lint, and test commands,
  and report any failures with their output.
- Commit after each phase of work is done.

## Code Design

Where these rules are silent, follow the language's idioms and the project's existing conventions.

Make invalid states unrepresentable, so that the compiler rejects a mistake before any test has to.
Represent semantic states, internal messages, and errors with domain types.
Keep data in the variant where it is valid instead of in parallel flags or optional fields,
and match variants exhaustively.

Parse external text into structured data early; use strings only for data that is itself textual.
Use string-keyed maps for text storage or interning, and records or interfaces for structured data.

Prefer declarative transformations such as map, filter, and fold over mutable accumulators,
except for essential sequential state or where a functional rewrite would materially harm clarity or performance.

Prefer direct construction of plain data; add a constructor only when it performs additional work,
enforces an invariant, or establishes a visibility boundary.

Prefer generated implementations that exactly match the intended semantics;
write manual ones only when additional local invariants require them.

## Project Documentation and Design Records

- Record the project's document layout, file roles, and canonical design location in `AGENTS.local.md`.
- Keep one home per canonical rule, in the document that owns its semantic boundary.
  Elsewhere, prefer concise pointers, and keep dependent examples and links consistent with the rule.
- Adopting, changing, or promoting a canonical design requires user permission;
  an approval given earlier in the conversation or recorded in the design record suffices.
- When moving or merging content, remove superseded sections or files and update incoming links in the same change.

## Documentation Style

Keep every README concise: state the purpose, give the reader what they need to get started,
and link to the home of detailed guidance.

Establish motivation and context before machinery, and explain which question each mechanism answers.
Introduce concepts before relying on them, and let information density rise gradually.
Use technical terminology where it adds precision,
and explain specialized terms at first use with source-level intuition or a concrete example.

Connect paragraphs with reasoning that explains the next step, especially before technical detail increases.
Use connectives that state the actual logical relationship.
Use direct subjects and verbs, and name concrete operations.
Prefer positive explanations; keep negation that clarifies a live alternative, formal exclusion,
or implementation limit.

Give each paragraph one overarching point, developed through motivation, mechanism, evidence, or consequence;
split the paragraph when its question changes.
Use lists or tables for independent inventories,
and parallel construction where it clarifies a comparison, enumeration, or invariant.
Let paragraph and sentence lengths follow the argument,
avoiding formulaic rhythms and repeated contrastive phrasing.

During prose-only revisions, including compression, preserve technical scope, equations, examples,
established terminology, and the short explanations that connect technical facts.
Then read the whole document to check its progression and concept order.

Wrap English prose around 90–120 characters, breaking after sentence or clause punctuation, including commas,
or before connectives.
Keep complete sentences together when they fit, allow short final lines, and preserve structural Markdown.
Use the project's documented reflow command where available.

## Commit Messages

Use `prefix: lowercase description` on one line with no trailing period, describing what changed.
For `feat`, name the capability directly; use a leading `add` only when it improves clarity.

| Prefix | When to use |
|--------|-------------|
| `feat` | A capability users did not have before. |
| `incr` | Incremental progress: fixes, polish, tuning, or extensions of an existing capability. |
| `sisy` | Mechanical changes or internal restructuring with no behavior change. |
| `vibe` | Exploratory or prototype work that may be revised or replaced. |
| `repo` | Repository housekeeping, dependencies, migrations, or file reorganization. |
| `docs` | Documentation-only changes, including doc comments and code comments. |
| `test` | Test changes without production code changes. |

Use the prefix of the commit's primary intent, and split commits whose intents are independent.

## Release Versioning

Follow [Semantic Versioning 2.0.0](https://semver.org/) for every new release.

- At `0.x.x`, choose only patch increments on your own; a minor increment requires explicit user authorization.
- At `1.0.0` or higher, default to a patch increment, or choose a minor one when SemVer warrants it.
- A major increment always requires explicit direction from the user.
