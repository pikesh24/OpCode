/**
 * Build-time flags, replaced at compile time.
 *
 * Declared rather than imported because these are `define` substitutions, not
 * values: by the time the bundler is finished there is no identifier left, only
 * the literal it was replaced with.
 */

/**
 * Whether development-only affordances are compiled in.
 *
 * Set from Vite's `command` — `'serve'` for the dev server, `'build'` for a
 * build — and NOT from `import.meta.env.DEV`, which is derived from NODE_ENV
 * and is therefore a claim about the environment a build ran in rather than
 * about whether it is a build. A pipeline with NODE_ENV unset or set to `test`
 * would keep `DEV` true and ship the block. `command` has no such input.
 *
 * Every consumer must be `if (__OPCODE_DEVTOOLS__) { … }` so the whole block is
 * eliminated as dead code. `test/no-dev-globals.test.ts` reads the built bundle
 * to prove it was.
 */
declare const __OPCODE_DEVTOOLS__: boolean
