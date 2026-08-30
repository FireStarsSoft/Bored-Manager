/**
 * The one "look at this" treatment in the app, for a block whose spec carries
 * an `attention` clause (`meter`, `stat`, `pie`) or a `statusCards` row whose
 * `attentionKey` reads true. A module says *when* something is urgent; what
 * urgent looks like is decided here, once, so no module can out-shout another.
 *
 * Two halves, and only one of them is guaranteed to be seen:
 *
 * - `ring-1 ring-destructive` is the still form and carries the whole meaning.
 * - `motion-safe:animate-attention-pulse` is the enhancement. `motion-safe` is
 *   `@media (prefers-reduced-motion: no-preference)`, so a reader who asked
 *   their system for less motion gets the ring alone - which is why the ring
 *   has to say "urgent" on its own rather than merely decorate the movement.
 *
 * A literal string rather than anything assembled at runtime: Tailwind only
 * ships class names it can find by scanning the source (see the same note on
 * `COLUMN_CLASSES` in SectionBlock, and on the grid template in
 * StatusCardsBlock), and a spec value can never become part of a class name.
 *
 * The keyframes and the `--animate-attention-pulse` registration live in
 * src/styles.css.
 */
export const ATTENTION_CLASS = 'ring-1 ring-destructive motion-safe:animate-attention-pulse'

/**
 * The third half: what a reader who sees none of it is told.
 *
 * A ring and a pulse are both light, and light is the one channel a screen
 * reader has no access to at all - so on its own this treatment says "urgent"
 * to sighted readers and nothing whatsoever to anybody else. Spreading these
 * props alongside the class gives the marked element a name for the state, so
 * the meaning survives the channel being missing rather than depending on it.
 *
 * Spread on the same element the class goes on, and only when attention is
 * actually true - an `aria-current` that is always there says nothing.
 */
export const ATTENTION_ARIA = {
  'aria-current': true as const,
  'data-attention': 'true'
} as const

/** The words behind the ring, for a block that has somewhere to put them. */
export const ATTENTION_LABEL = 'needs attention'
