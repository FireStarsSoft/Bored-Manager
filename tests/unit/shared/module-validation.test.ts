import { describe, expect, it } from 'vitest'
import { specProblems } from '@shared/module-ui'
import {
  MODULE_API_VERSION,
  manifestProblems,
  storageProblems,
  type ModuleManifest
} from '@shared/modules'

const manifest: ModuleManifest = {
  apiVersion: MODULE_API_VERSION,
  id: 'test-module',
  name: 'Test module',
  version: '1.0.0',
  description: 'Fixture',
  author: 'Tests',
  entries: { main: 'main/index.ts' },
  methods: [],
  streams: []
}

describe('module runtime validators', () => {
  it('reports non-array manifest collections instead of throwing', () => {
    const raw = {
      ...manifest,
      pages: 1,
      widgets: {},
      streams: 'bad'
    }
    expect(() => manifestProblems(raw)).not.toThrow()
    expect(manifestProblems(raw)).toEqual(
      expect.arrayContaining([
        'pages is not an array',
        'widgets is not an array',
        'streams is not an array'
      ])
    )
  })

  it('reports malformed nested UI entries instead of throwing', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'pie',
            source: { kind: 'core', stream: 'system' },
            slices: [null]
          }
        ]
      },
      manifest
    )
    expect(problems).toContain('blocks[0].slices[0] is not an object')
  })

  it('handles cyclic in-memory values used by callers outside JSON parsing', () => {
    const spec: { blocks: unknown[]; self?: unknown } = { blocks: [] }
    spec.self = spec
    expect(() => specProblems(spec, manifest)).not.toThrow()
    expect(specProblems(spec, manifest)).toEqual([])
  })

  it('turns malformed-but-valid manifest JSON into blocking problems', () => {
    const raw = JSON.parse(`{
      "apiVersion": 2,
      "id": "valid-id",
      "name": "Name",
      "version": "1.0.0",
      "description": "Description",
      "author": "Author",
      "entries": {"main": ["not", "a", "path"]},
      "pages": [null, {"id": "main", "label": 1, "icon": {}, "order": "first"}],
      "widgets": [false, {"id": "summary", "label": "Summary", "defaultEnabled": "yes"}],
      "streams": [null, {"event": "tick", "kind": "latest"}, {"event": "tick", "kind": "bad"}],
      "methods": ["run", "run", null],
      "fastInterval": {},
      "slowInterval": []
    }`)
    expect(() => manifestProblems(raw)).not.toThrow()
    expect(manifestProblems(raw)).toEqual(
      expect.arrayContaining([
        'entries.main is not a path',
        'pages contains something that is not an object',
        'widgets contains something that is not an object',
        'streams contains something that is not an object',
        'stream event "tick" is declared twice',
        'methods is not an array of strings',
        'method "run" is declared twice',
        'fastInterval is not a non-empty string',
        'slowInterval is not a non-empty string'
      ])
    )
  })

  it('exhaustively rejects malformed required UI collections without throwing', () => {
    const raw = JSON.parse(`{
      "blocks": [
        {"type": "section", "blocks": {}},
        {"type": "keyValue", "source": null, "rows": [null, {"key": 1}]},
        {"type": "list", "source": {"kind": "core", "stream": "bad"}, "columns": {}},
        {"type": "table", "source": {"kind": "invoke", "method": "missing"}, "columns": [null], "rowActions": {}, "rowDetail": "bad"},
        {"type": "actions", "actions": [null]},
        {"type": "form", "fields": [null], "submit": null},
        {"type": "conditional", "when": [], "blocks": null, "else": {}}
      ],
      "window": "forever"
    }`)
    expect(() => specProblems(raw, manifest)).not.toThrow()
    expect(specProblems(raw, manifest)).toEqual(
      expect.arrayContaining([
        'spec.window is not a valid number',
        'blocks[0].blocks is not an array',
        'blocks[1].rows[0] is not an object',
        'blocks[2].columns is not a non-empty array',
        'blocks[3].columns[0] is not an object',
        'blocks[3].rowActions is not an array',
        'blocks[3].rowDetail is not an array',
        'blocks[4].actions[0] is not an object',
        'blocks[5].fields[0] is not an object',
        'blocks[5].submit is not an object',
        'blocks[6].when is not an object',
        'blocks[6].blocks is not an array',
        'blocks[6].else is not an array'
      ])
    )
  })

  it('bounds deeply nested valid JSON instead of overflowing the stack', () => {
    let block: unknown = { type: 'stat', label: 'end', source: { kind: 'core', stream: 'system' } }
    for (let depth = 0; depth < 100; depth++) block = { type: 'section', blocks: [block] }
    const parsed = JSON.parse(JSON.stringify({ blocks: [block] }))
    expect(() => specProblems(parsed, manifest)).not.toThrow()
    expect(specProblems(parsed, manifest).some((problem) => problem.includes('nesting depth'))).toBe(
      true
    )
  })

  it('accepts subnav, file input and static note specs', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'subnav',
            initial: 'files',
            items: [
              {
                id: 'files',
                label: 'Files',
                icon: 'FileText',
                blocks: [
                  {
                    type: 'note',
                    title: 'Input format',
                    tone: 'info',
                    lines: ['Use one record per line.']
                  },
                  {
                    type: 'form',
                    fields: [
                      {
                        key: 'contents',
                        label: 'Text file',
                        input: 'file',
                        accept: '.txt,text/plain',
                        maxKb: 1024
                      }
                    ],
                    submit: { label: 'Read', method: 'read' }
                  }
                ]
              },
              { id: 'jobs', label: 'Jobs', icon: 'ListTree', blocks: [] }
            ]
          }
        ]
      },
      { ...manifest, methods: ['read'] }
    )

    expect(problems).toEqual([])
  })

  it('validates subnav items and recursively checks their blocks', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'subnav',
            initial: 'missing',
            items: [
              {
                id: 'main',
                label: 'Main',
                icon: 'UnknownIcon',
                blocks: [{ type: 'note', lines: [] }]
              },
              { id: 'main', label: 'Duplicate', blocks: [] },
              { id: 'Bad', label: '', blocks: [] }
            ]
          }
        ]
      },
      manifest
    )

    expect(problems).toEqual(
      expect.arrayContaining([
        'blocks[0].items[0].icon "UnknownIcon" is not a module icon',
        'blocks[0].items[1].id "main" is used twice',
        'blocks[0].items[2].id is not a valid subnav id',
        'blocks[0].items[2].label is missing',
        'blocks[0].initial must name a subnav leaf',
        'blocks[0].items[0].blocks[0].lines must be an array of 1 to 32 non-empty strings'
      ])
    )
    expect(specProblems({ blocks: [{ type: 'subnav', items: [] }] }, manifest)).toContain(
      'blocks[0].items must be an array of 1 to 32 items'
    )
    expect(
      specProblems(
        {
          blocks: [
            {
              type: 'subnav',
              items: Array.from({ length: 33 }, (_, index) => ({
                id: `item-${index}`,
                label: `Item ${index}`,
                blocks: []
              }))
            }
          ]
        },
        manifest
      )
    ).toContain('blocks[0].items must be an array of 1 to 32 items')
  })

  it('accepts a subnav group of leaves and an initial naming one of them', () => {
    expect(
      specProblems(
        {
          blocks: [
            {
              type: 'subnav',
              initial: 'pools',
              items: [
                {
                  id: 'dialer',
                  label: 'PPPoE Dialer',
                  icon: 'Cable',
                  items: [
                    { id: 'pools', label: 'Pools', icon: 'Activity', blocks: [] },
                    { id: 'daemon', label: 'Daemon settings', blocks: [] }
                  ]
                },
                { id: 'jobs', label: 'Jobs', blocks: [] }
              ]
            }
          ]
        },
        manifest
      )
    ).toEqual([])
  })

  it('refuses a group that is also a leaf, a group inside a group, and a reused id', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'subnav',
            items: [
              {
                id: 'one',
                label: 'Both',
                blocks: [],
                items: [
                  { id: 'leaf', label: 'Leaf', blocks: [] },
                  {
                    id: 'deep',
                    label: 'Deeper',
                    items: [{ id: 'deeper', label: 'Deeper still', blocks: [] }]
                  }
                ]
              },
              { id: 'leaf', label: 'Reused across groups', blocks: [] }
            ]
          }
        ]
      },
      manifest
    )

    expect(problems).toEqual(
      expect.arrayContaining([
        'blocks[0].items[0] declares both blocks and items - a group holds items, a leaf holds blocks',
        'blocks[0].items[0].items[1].items: a subnav group cannot contain another group',
        'blocks[0].items[1].id "leaf" is used twice'
      ])
    )
  })

  it('refuses an initial that names a group rather than one of its leaves', () => {
    expect(
      specProblems(
        {
          blocks: [
            {
              type: 'subnav',
              initial: 'dialer',
              items: [
                {
                  id: 'dialer',
                  label: 'PPPoE Dialer',
                  items: [{ id: 'pools', label: 'Pools', blocks: [] }]
                }
              ]
            }
          ]
        },
        manifest
      )
    ).toContain('blocks[0].initial must name a subnav leaf')
  })

  it('checks the blocks inside a nested subnav leaf', () => {
    expect(
      specProblems(
        {
          blocks: [
            {
              type: 'subnav',
              items: [
                {
                  id: 'group',
                  label: 'Group',
                  items: [
                    { id: 'leaf', label: 'Leaf', blocks: [{ type: 'note', lines: [] }] }
                  ]
                }
              ]
            }
          ]
        },
        manifest
      )
    ).toContain(
      'blocks[0].items[0].items[0].blocks[0].lines must be an array of 1 to 32 non-empty strings'
    )
  })

  it('accepts either detail view on a table and a card wall, and refuses anything else', () => {
    const withStream: ModuleManifest = {
      ...manifest,
      streams: [{ event: 'snapshot', kind: 'latest' }]
    }
    const table = (detailView: unknown): unknown => ({
      blocks: [
        {
          type: 'table',
          source: { kind: 'stream', event: 'snapshot' },
          columns: [{ key: 'name', label: 'Name' }],
          rowDetail: [],
          detailView
        }
      ]
    })
    expect(specProblems(table('modal'), withStream)).toEqual([])
    expect(specProblems(table('drawer'), withStream)).toEqual([])
    expect(specProblems(table(undefined), withStream)).toEqual([])
    expect(specProblems(table('sheet'), withStream)).toContain(
      'blocks[0].detailView must be drawer or modal'
    )

    // A container with nothing to put in it is a spec that reads as
    // configured and does nothing.
    expect(
      specProblems(
        {
          blocks: [
            {
              type: 'table',
              source: { kind: 'stream', event: 'snapshot' },
              columns: [{ key: 'name', label: 'Name' }],
              detailView: 'modal'
            }
          ]
        },
        withStream
      )
    ).toContain('blocks[0].detailView needs rowDetail, or there is nothing for it to open')

    expect(
      specProblems(
        {
          blocks: [
            {
              type: 'statusCards',
              source: { kind: 'stream', event: 'snapshot' },
              rowKey: 'id',
              titleKey: 'name',
              statusKey: 'status',
              items: { key: 'chips' },
              rowDetail: [],
              detailView: 'popover'
            }
          ]
        },
        withStream
      )
    ).toContain('blocks[0].detailView must be drawer or modal')
  })

  it('restricts file-only field options and validates note bounds', () => {
    const fieldProblems = specProblems(
      {
        blocks: [
          {
            type: 'form',
            fields: [
              { key: 'name', label: 'Name', input: 'text', accept: '.txt', maxKb: 1 },
              { key: 'file', label: 'File', input: 'file', accept: 42, maxKb: 0 }
            ],
            submit: { label: 'Save', method: 'save' }
          }
        ]
      },
      { ...manifest, methods: ['save'] }
    )
    expect(fieldProblems).toEqual(
      expect.arrayContaining([
        'blocks[0].fields[0].accept only applies to a file input',
        'blocks[0].fields[0].maxKb only applies to a file input',
        'blocks[0].fields[1].accept is not a string',
        'blocks[0].fields[1].maxKb is not a valid number'
      ])
    )

    const noteProblems = specProblems(
      {
        blocks: [
          { type: 'note', lines: ['   '], tone: 'danger' },
          { type: 'note', lines: Array.from({ length: 33 }, () => 'line') }
        ]
      },
      manifest
    )
    expect(noteProblems).toEqual(
      expect.arrayContaining([
        'blocks[0].lines must be an array of 1 to 32 non-empty strings',
        'blocks[0].tone must be info or warning',
        'blocks[1].lines must be an array of 1 to 32 non-empty strings'
      ])
    )
  })
})

describe('bulk action arguments', () => {
  const withMethods = { ...manifest, methods: ['stopMany'] }
  const block = (action: Record<string, unknown>): Record<string, unknown> => ({
    blocks: [
      {
        type: 'table',
        source: { kind: 'invoke', method: 'stopMany' },
        rowKey: 'id',
        selectable: true,
        columns: [{ key: 'id', label: 'Id' }],
        bulkActions: [action]
      }
    ]
  })

  /**
   * A bulk action is handed the whole selection, so there is no row to read a
   * key off. Accepting the field and dropping it would shift every argument
   * the module declared after it, which is worse than refusing the spec.
   */
  it('refuses argsFromRow on a bulk action', () => {
    const problems = specProblems(
      block({ label: 'Stop', method: 'stopMany', argsFromRow: ['id'] }),
      { ...withMethods, methods: ['stopMany'] } as ModuleManifest
    )
    expect(problems).toContain(
      'blocks[0].bulkActions[0].argsFromRow is not allowed on a bulk action: it acts on the selection, not on one row'
    )
  })

  it('accepts the same action without it', () => {
    expect(
      specProblems(block({ label: 'Stop', method: 'stopMany' }), {
        ...withMethods,
        methods: ['stopMany']
      } as ModuleManifest)
    ).toEqual([])
  })
})

describe('section columns bound', () => {
  it('accepts up to 4 columns', () => {
    const problems = specProblems(
      { blocks: [{ type: 'section', columns: 4, blocks: [] }] },
      manifest
    )
    expect(problems).toEqual([])
  })

  it('rejects a section asking for 5 columns - the renderer only has grid classes for up to 4', () => {
    const problems = specProblems(
      { blocks: [{ type: 'section', columns: 5, blocks: [] }] },
      manifest
    )
    expect(problems).toContain('blocks[0].columns is not a valid number')
  })
})

describe('table column cross-references', () => {
  const withMethods = { ...manifest, methods: ['run'] }
  const table = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    blocks: [
      {
        type: 'table',
        source: { kind: 'invoke', method: 'run' },
        columns: [
          { key: 'name', label: 'Name' },
          { key: 'status', label: 'Status' }
        ],
        ...overrides
      }
    ]
  })

  it('accepts filterKeys, sortDefault.key and groupModes[].key that all name a real column', () => {
    const problems = specProblems(
      table({
        filterKeys: ['name'],
        sortDefault: { key: 'status', dir: 'asc' },
        groupModes: [{ id: 'byStatus', label: 'By status', key: 'status' }]
      }),
      withMethods
    )
    expect(problems).toEqual([])
  })

  it('rejects a filterKeys entry not among columns[].key', () => {
    const problems = specProblems(table({ filterKeys: ['name', 'bogus'] }), withMethods)
    expect(problems).toContain('blocks[0].filterKeys: "bogus" is not one of columns[].key')
  })

  it('rejects a sortDefault.key not among columns[].key', () => {
    const problems = specProblems(
      table({ sortDefault: { key: 'bogus', dir: 'asc' } }),
      withMethods
    )
    expect(problems).toContain('blocks[0].sortDefault.key: "bogus" is not one of columns[].key')
  })

  it('rejects a groupModes[].key not among columns[].key', () => {
    const problems = specProblems(
      table({ groupModes: [{ id: 'g', label: 'G', key: 'bogus' }] }),
      withMethods
    )
    expect(problems).toContain('blocks[0].groupModes[0].key: "bogus" is not one of columns[].key')
  })

  it('accepts a rowKey that is intentionally not one of the displayed columns', () => {
    const problems = specProblems(table({ rowKey: 'id' }), withMethods)
    expect(problems).toEqual([])
  })

  /**
   * A tree groupMode's `key` names each row's own parent-reference field,
   * matched against another row's `parentIdKey` (table-logic.ts's buildTree) -
   * the same "id, not necessarily displayed" role as `parentIdKey` itself, not
   * "group by this column". Only a flat groupMode (no parentIdKey) needs its
   * `key` to be a real, visible column.
   */
  it('accepts a tree groupMode whose key is a parent-reference field, not a displayed column', () => {
    const problems = specProblems(
      table({
        groupModes: [{ id: 'tree', label: 'By parent', key: 'parentId', parentIdKey: 'id' }]
      }),
      withMethods
    )
    expect(problems).toEqual([])
  })

  it('skips the cross-check entirely when columns itself is invalid, instead of cascading confusing errors', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'table',
            source: { kind: 'invoke', method: 'run' },
            columns: [],
            filterKeys: ['bogus']
          }
        ]
      },
      withMethods
    )
    expect(problems).toContain('blocks[0].columns is not a non-empty array')
    expect(problems).not.toContain('blocks[0].filterKeys: "bogus" is not one of columns[].key')
  })
})

describe('section slowAt', () => {
  const withStream: ModuleManifest = {
    ...manifest,
    streams: [
      { event: 'storage', kind: 'latest' },
      { event: 'series', kind: 'series' }
    ]
  }

  it('accepts a slowAt pointing at a declared stream', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'section',
            slowTarget: 'storage',
            slowAt: { kind: 'stream', event: 'storage', path: 't' },
            blocks: []
          }
        ]
      },
      withStream
    )
    expect(problems).toEqual([])
  })

  it('reports a slowAt naming a stream the manifest never declared', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'section',
            slowTarget: 'storage',
            slowAt: { kind: 'stream', event: 'missing', path: 't' },
            blocks: []
          }
        ]
      },
      withStream
    )
    expect(problems).toContain(
      'blocks[0].slowAt: stream "missing" is not declared in manifest.streams'
    )
  })

  it('does not require slowAt at all', () => {
    const problems = specProblems(
      { blocks: [{ type: 'section', slowTarget: 'storage', blocks: [] }] },
      withStream
    )
    expect(problems).toEqual([])
  })
})

/**
 * `storage.secrets` is declared apart from `storage.config` because the two
 * have opposite rules, and it is budgeted by entry count rather than by bytes:
 * the number that matters is how many credentials a module keeps, not how much
 * room it would like.
 */
describe('storage.secrets declaration', () => {
  it('accepts a well-formed block, with and without maxValueKB', () => {
    expect(storageProblems({ secrets: { maxEntries: 8 } }, 'test-module')).toEqual([])
    expect(storageProblems({ secrets: { maxEntries: 8, maxValueKB: 2 } }, 'test-module')).toEqual([])
    // A number over the ceiling is clamped at grant time, never rejected here:
    // a module is not made uninstallable by a figure somebody guessed.
    expect(storageProblems({ secrets: { maxEntries: 100_000 } }, 'test-module')).toEqual([])
  })

  it('does not require the block at all', () => {
    expect(storageProblems(undefined, 'test-module')).toEqual([])
    expect(storageProblems({ config: { maxKB: 16 } }, 'test-module')).toEqual([])
    expect(storageProblems({}, 'test-module')).toEqual([])
  })

  it('names what is wrong instead of throwing', () => {
    expect(storageProblems({ secrets: 'yes please' }, 'test-module')).toEqual([
      'storage.secrets is not an object'
    ])
    expect(storageProblems({ secrets: [] }, 'test-module')).toEqual([
      'storage.secrets is not an object'
    ])
    expect(storageProblems({ secrets: {} }, 'test-module')).toEqual([
      'storage.secrets.maxEntries is not a number'
    ])
    expect(storageProblems({ secrets: { maxEntries: '8' } }, 'test-module')).toEqual([
      'storage.secrets.maxEntries is not a number'
    ])
    expect(storageProblems({ secrets: { maxEntries: 1.5 } }, 'test-module')).toEqual([
      'storage.secrets.maxEntries is not a whole number'
    ])
    expect(storageProblems({ secrets: { maxEntries: 0 } }, 'test-module')).toEqual([
      'storage.secrets.maxEntries is not greater than zero'
    ])
    expect(storageProblems({ secrets: { maxEntries: 4, maxValueKB: 'big' } }, 'test-module')).toEqual(
      ['storage.secrets.maxValueKB is not a number']
    )
    expect(storageProblems({ secrets: { maxEntries: 4, maxValueKB: -1 } }, 'test-module')).toEqual([
      'storage.secrets.maxValueKB is not greater than zero'
    ])
  })

  it('reaches a whole manifest through manifestProblems', () => {
    expect(manifestProblems({ ...manifest, storage: { secrets: { maxEntries: 4 } } })).toEqual([])
    expect(
      manifestProblems({ ...manifest, storage: { secrets: { maxEntries: 'lots' } } })
    ).toContain('storage.secrets.maxEntries is not a number')
  })
})

/**
 * A spec says *when* something is urgent; the app decides what urgent looks
 * like. A module never picks a colour, a timing or an animation, so the whole
 * clause is `source`/`path`/`op`/`value` and nothing else.
 */
describe('attention on meter, stat and pie', () => {
  const withStream: ModuleManifest = {
    ...manifest,
    streams: [{ event: 'fans', kind: 'latest' }]
  }
  const meter = (attention?: unknown): Record<string, unknown> => ({
    blocks: [
      {
        type: 'meter',
        label: 'CPU',
        source: { kind: 'core', stream: 'system' },
        ...(attention === undefined ? {} : { attention })
      }
    ]
  })

  it('accepts a well-formed clause on all three block types', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'meter',
            label: 'CPU',
            source: { kind: 'core', stream: 'system' },
            attention: { source: { kind: 'core', stream: 'system' }, path: 'cpu', op: 'gt', value: 90 }
          },
          {
            type: 'stat',
            label: 'Fans',
            source: { kind: 'core', stream: 'system' },
            format: 'number',
            attention: { source: { kind: 'stream', event: 'fans', path: 'failed' }, op: 'exists' }
          },
          {
            type: 'pie',
            source: { kind: 'core', stream: 'system' },
            slices: [{ key: 'used', label: 'Used', status: 'bad' }],
            attention: { source: { kind: 'core', stream: 'system' }, op: 'eq', value: 'critical' }
          }
        ]
      },
      withStream
    )
    expect(problems).toEqual([])
  })

  it('does not require attention at all', () => {
    expect(specProblems(meter(), manifest)).toEqual([])
  })

  it('rejects a bad op, a bad source and a clause that is not an object', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'meter',
            label: 'A',
            source: { kind: 'core', stream: 'system' },
            attention: { source: { kind: 'core', stream: 'system' }, op: 'lt' }
          },
          {
            type: 'stat',
            label: 'B',
            source: { kind: 'core', stream: 'system' },
            format: 'number',
            attention: { source: { kind: 'nonsense' }, op: 'gt' }
          },
          {
            type: 'pie',
            source: { kind: 'core', stream: 'system' },
            slices: [{ key: 'k', label: 'L', status: 'ok' }],
            attention: 'always'
          }
        ]
      },
      manifest
    )
    expect(problems).toEqual(
      expect.arrayContaining([
        'blocks[0].attention.op must be exists, eq or gt',
        'blocks[1].attention.source.kind "nonsense" is not a data source kind',
        'blocks[2].attention is not an object'
      ])
    )
  })

  it('rejects a clause with no source, and a non-string path', () => {
    expect(specProblems(meter({ op: 'exists' }), manifest)).toContain(
      'blocks[0].attention.source is missing'
    )
    expect(
      specProblems(
        meter({ source: { kind: 'core', stream: 'system' }, path: 7, op: 'exists' }),
        manifest
      )
    ).toContain('blocks[0].attention.path is not a string')
  })

  it('rejects a stream the manifest never declared, the same as any other source', () => {
    expect(
      specProblems(meter({ source: { kind: 'stream', event: 'ghost' }, op: 'exists' }), withStream)
    ).toContain('blocks[0].attention.source: stream "ghost" is not declared in manifest.streams')
  })
})

describe('attentionKey on statusCards', () => {
  const cards = (attentionKey?: unknown): Record<string, unknown> => ({
    blocks: [
      {
        type: 'statusCards',
        source: { kind: 'core', stream: 'system' },
        rowKey: 'id',
        titleKey: 'name',
        statusKey: 'status',
        items: { key: 'chips' },
        ...(attentionKey === undefined ? {} : { attentionKey })
      }
    ]
  })

  it('accepts a string naming a per-row boolean field, and does not require one', () => {
    expect(specProblems(cards('urgent'), manifest)).toEqual([])
    expect(specProblems(cards(), manifest)).toEqual([])
  })

  it('rejects a number', () => {
    expect(specProblems(cards(1), manifest)).toContain('blocks[0].attentionKey is not a string')
    expect(specProblems(cards(true), manifest)).toContain('blocks[0].attentionKey is not a string')
  })
})

/**
 * The property that makes `attention`, `attentionKey` and every later optional
 * addition safe to ship without an apiVersion bump: an older app reading a
 * newer module's spec ignores the fields it does not know instead of refusing
 * the whole page. `minAppVersion` is how a module says it needs the newer
 * behaviour; the validator's job is only not to stand in the way.
 */
describe('forward compatibility of a spec', () => {
  it('passes a known block type carrying fields this app has never heard of', () => {
    const problems = specProblems(
      {
        blocks: [
          {
            type: 'meter',
            label: 'CPU',
            source: { kind: 'core', stream: 'system' },
            attention: { source: { kind: 'core', stream: 'system' }, op: 'gt', value: 90 },
            // Whatever some future release adds next.
            shimmer: 'rainbow',
            attentionStyle: { pulseMs: 400, tone: 'danger' },
            futureThing: [{ deeply: ['nested'] }]
          },
          {
            type: 'statusCards',
            source: { kind: 'core', stream: 'system' },
            rowKey: 'id',
            titleKey: 'name',
            statusKey: 'status',
            attentionKey: 'urgent',
            items: { key: 'chips', somethingNew: 'ignored' },
            escalation: 'loud'
          }
        ],
        somethingNewAtTheTop: true
      },
      manifest
    )
    expect(problems).toEqual([])
  })

  it('still refuses a block type it does not know, which is not the same thing', () => {
    expect(specProblems({ blocks: [{ type: 'hologram' }] }, manifest)).toContain(
      'blocks[0].type "hologram" is not a known block type'
    )
  })

  it('lets a manifest carry an unknown top-level field', () => {
    expect(manifestProblems({ ...manifest, somethingNewEntirely: { a: 1 } })).toEqual([])
  })
})

describe('paged sources and minAppVersion', () => {
  const table = {
    blocks: [
      {
        type: 'table',
        source: { kind: 'invoke', method: 'rows', paged: true },
        columns: [{ key: 'name', label: 'Name' }]
      }
    ]
  }
  const select = {
    blocks: [
      {
        type: 'form',
        fields: [
          {
            key: 'wan',
            label: 'WAN',
            input: 'select',
            optionsFrom: { kind: 'invoke', method: 'rows', paged: true }
          }
        ],
        submit: { label: 'Save', method: 'rows' }
      }
    ]
  }
  const problems = (spec: unknown, minAppVersion?: string) =>
    specProblems(spec, { ...manifest, methods: ['rows'], minAppVersion })

  it('refuses a paged source in a module that installs on an app without it', () => {
    for (const minAppVersion of [undefined, '0.7.9']) {
      expect(problems(table, minAppVersion)).toEqual([
        'blocks[0].source: a paged source needs "minAppVersion": "0.8.0" or later in module.json'
      ])
      expect(problems(select, minAppVersion)).toEqual([
        'blocks[0].fields[0].optionsFrom: a paged source needs "minAppVersion": "0.8.0" or later in module.json'
      ])
    }
  })

  it('accepts it from 0.8.0 on, and asks nothing of a source that is not paged', () => {
    for (const minAppVersion of ['0.8.0', '0.10.0', '1.0.0']) {
      expect(problems(table, minAppVersion)).toEqual([])
      expect(problems(select, minAppVersion)).toEqual([])
    }
    const plain = structuredClone(table)
    plain.blocks[0]!.source.paged = false
    expect(problems(plain)).toEqual([])
  })
})
