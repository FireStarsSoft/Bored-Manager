import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

/**
 * "engines" in package.json is where the Node.js minimum is set. Everything
 * else that has to state it, because it runs before that file can be read or is
 * read by a person, is compared with it here.
 */
const range: string = JSON.parse(read('package.json')).engines.node
const minimum = range.replace(/^>=/, '')
const [major, minor] = minimum.split('.')

describe('the Node.js minimum', () => {
  it('is a plain >=x.y.z, the only form the updaters read', () => {
    expect(range).toMatch(/^>=\d+\.\d+\.\d+$/)
  })

  it('is the one package-lock.json records', () => {
    expect(JSON.parse(read('package-lock.json')).packages[''].engines).toEqual({ node: range })
  })

  it('is the one install.sh checks', () => {
    expect(/^NODE_MIN="(.*)"$/m.exec(read('install.sh'))?.[1]).toBe(minimum)
  })

  it('is on the line .nvmrc names, which is what release.yml builds with', () => {
    expect(read('.nvmrc').trim()).toBe(major)
    expect(read('.github/workflows/release.yml')).toContain('node-version-file: .nvmrc')
  })

  it('is the oldest line CI runs, next to 24', () => {
    expect(read('.github/workflows/ci.yml')).toContain(`node: [${major}, 24]`)
  })

  it.each(['README.MD', 'docs/DEPLOYMENT.md', 'docs/DEVELOPMENT.md', 'docs/RELEASE.md'])(
    'is the one %s states',
    (path) => {
      const stated = [...read(path).matchAll(/Node(?:\.js)?\s+\**(\d+\.\d+)/g)].map((match) => match[1])
      expect(new Set(stated)).toEqual(new Set([`${major}.${minor}`]))
    }
  )
})
