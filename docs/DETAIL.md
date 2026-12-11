Standalone companion plugin for `EvolvingLMMs-Lab/the-harness` (`@lmmslab/harness` 0.87+).
Connects to your local `harness` Session Host, inspects reactive behavior trees, blackboard memory,
and learned libraries, runs 0-Token dry-run simulations, ships a built-in ACP v1 stdio bridge (`lib/acp-bridge.js`)
for `@miorin/dsh-acp-agents`, and bridges background autonomous wakes into ACP conversations.

- Does not duplicate the ACP chat interface; install alongside `@miorin/dsh-acp-agents` (either standalone
  or via Runtime Atlas).
- Never starts orphan daemons or terminates your existing `harness` Session Host on disable.
- Upstream runs outside DSH's OS sandbox; review upstream permissions before enabling desktop automation.

[Read the full guide](https://github.com/miorin-chan/dsh-the-harness#readme)
