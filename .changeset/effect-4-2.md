---
"@effect-atom-query/query": minor
"@effect-atom-query/react": minor
"@effect-atom-query/devtools": minor
---

Raise the minimum supported Effect and `@effect/atom-react` versions to 4.2.1.
Keep shared registries bound while React Activity hides a provider, and flush
pending persistence writes when the app loses focus. While unfocused, mutation
changes are persisted right away; a persistence write that dies is logged
instead of stopping later writes.
