// @vitest-environment jsdom

/**
 * The tab styles hang on `data-active:` and `data-horizontal:`. Radix marks its
 * parts with `data-state` and `data-orientation`, so without the variants in
 * styles.css these rules compile to selectors nothing on the page matches: the
 * list sits beside its panel and the open tab looks like the others.
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { compile } from 'tailwindcss'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

const STYLES = resolve(__dirname, '../../../src/styles.css')
const require = createRequire(STYLES)
const MODULE_CSS: Record<string, string> = { tailwindcss: 'tailwindcss/index.css' }

let build: (candidates: string[]) => string

beforeAll(async () => {
  const compiled = await compile(readFileSync(STYLES, 'utf8'), {
    base: dirname(STYLES),
    loadStylesheet: async (id) => {
      // Only Tailwind itself takes part in the rules checked here.
      if (!MODULE_CSS[id]) return { path: id, base: dirname(STYLES), content: '' }
      const path = require.resolve(MODULE_CSS[id])
      return { path, base: dirname(path), content: readFileSync(path, 'utf8') }
    }
  })
  build = (candidates) => compiled.build(candidates)
})
afterEach(() => cleanup())

/** Does the compiled rule behind this class name apply to this element? */
function applies(el: Element, className: string): boolean {
  expect(el.classList.contains(className), `${className} is on the element`).toBe(true)
  const rule = `.${CSS.escape(className)}`
  const css = build([className])
  const from = css.indexOf(`${rule} {`)
  expect(from, `${className} compiles`).toBeGreaterThan(-1)
  const nested = /&([^{]*)\{/.exec(css.slice(from))
  return el.matches(`${rule}${(nested?.[1] ?? '').trim()}`)
}

function show(): void {
  render(
    <Tabs defaultValue="readme">
      <TabsList>
        <TabsTrigger value="readme">README</TabsTrigger>
        <TabsTrigger value="changelog">CHANGELOG</TabsTrigger>
      </TabsList>
      <TabsContent value="readme">text</TabsContent>
    </Tabs>
  )
}

it('puts the tabs above their text', () => {
  show()
  const root = screen.getByRole('tablist').parentElement as HTMLElement
  expect(applies(root, 'data-horizontal:flex-col')).toBe(true)
  expect(applies(screen.getByRole('tablist'), 'group-data-horizontal/tabs:h-8')).toBe(true)
  expect(applies(screen.getByRole('tablist'), 'group-data-vertical/tabs:flex-col')).toBe(false)
})

it('marks the open tab and only that one', () => {
  show()
  expect(applies(screen.getByRole('tab', { name: 'README' }), 'data-active:bg-background')).toBe(true)
  expect(applies(screen.getByRole('tab', { name: 'CHANGELOG' }), 'data-active:bg-background')).toBe(false)
})
