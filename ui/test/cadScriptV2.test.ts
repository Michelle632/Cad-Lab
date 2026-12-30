import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import type { CadEntity } from '../src/autocad/types.ts'

const require = createRequire(import.meta.url)
const jiti = require('jiti')(import.meta.url)

const {
  SAMPLE_MACROS,
  checkJsSandboxSafety,
  runCadScript,
  runJsMacro,
  runLispLite,
} = jiti('../src/autocad/cadScript.ts')
const {
  BUILTIN_CORE_PLUGIN,
  clearCadPlugins,
  exportAgentToolSchemas,
  invokeCadTool,
  listCadPlugins,
  listCadTools,
  registerBuiltinCorePlugin,
  registerCadPlugin,
  unregisterCadPlugin,
} = jiti('../src/autocad/cadPluginApi.ts')
const { createDocument } = jiti('../src/autocad/geometry.ts')

function makeLine(id: string, layerId = '0', x2 = 10): CadEntity {
  return {
    id,
    type: 'line',
    layerId,
    color: 'ByLayer',
    linetype: 'ByLayer',
    lineweight: 0,
    transparency: 0,
    material: 'ByLayer',
    thickness: 0,
    x: 0,
    y: 0,
    x2,
    y2: 0,
  }
}

describe('JS Macro Sandbox v2', () => {
  it('blocks constructor, __proto__, prototype, eval, Function, and dynamic import escapes', () => {
    const doc = createDocument('SecV2', false)
    const attacks = [
      '({}).constructor.constructor("return 1")()',
      'const p = obj.__proto__;',
      'Array.prototype.push = null;',
      'eval("1+1")',
      'new Function("return 1")()',
      'import("./evil.js")',
      'const x = `${({}).constructor}`;',
    ]
    for (const src of attacks) {
      assert.equal(checkJsSandboxSafety(src).ok, false, `Expected block for: ${src}`)
      const res = runJsMacro(doc, src)
      assert.equal(res.ok, false)
    }
    // Comments and plain strings mentioning blocked words remain allowed
    assert.equal(checkJsSandboxSafety('// constructor note\ncad.print("eval is disabled")').ok, true)
  })

  it('supports cad.query, layerList, bounds, transform, translate, rotate, and remove with locked-layer guards', () => {
    const doc = createDocument('QueryTest', false)
    doc.layers = doc.layers.map((l: { id: string }) => (l.id === 'walls' ? { ...l, locked: true } : l))
    doc.entities = [makeLine('l1', '0', 10), makeLine('w1', 'walls', 8)]

    const res = runJsMacro(
      doc,
      `
        const layers = cad.layerList();
        cad.print('layers=' + layers.length);
        const all = cad.query({ type: 'line' });
        let blocked = false;
        try { all[0].x2 = 999; } catch { blocked = true; }
        cad.print('frozen=' + blocked);
        cad.transform(['l1', 'w1'], (e) => ({ ...e, color: '#ef4444' }));
        cad.translate(['l1'], 5, 2);
        cad.rotate(['l1'], 5, 2, 90);
        cad.remove(['w1']);
      `,
    )
    assert.equal(res.ok, true)
    assert.equal(res.modifiedCount, 1)
    assert.equal(res.deletedCount, 0) // walls layer is locked
    const l1 = res.entities.find((e: CadEntity) => e.id === 'l1')
    assert.equal(l1.color, '#ef4444')
    assert.equal(doc.entities[0].x2, 10) // original untouched
    assert.ok(Math.abs((l1.y2 ?? 0) - 12) < 1e-6)
  })

  it('supports polyline, polygon, dim, block, solid3d, promptIR, and dryRun preview', () => {
    const doc = createDocument('CreateV2', false)
    const code = `
      cad.polyline([{x:0,y:0},{x:5,y:0},{x:5,y:4}], true, [0, 0.25, 0]);
      cad.polygon(10, 5, 2, 6);
      cad.dim(0, 0, 5, 0, -1.5);
      cad.block('Door', 2, 0, { rotationDeg: 90, attribs: { MARK: 'D1' } });
      cad.solid3d({ kind: 'cone', x: 8, y: 0, radius: 2, height: 5 });
      cad.promptIR('box 4x4x2 m');
    `
    const dry = runJsMacro(doc, code, { dryRun: true })
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)
    assert.ok(dry.addedCount >= 6)
    assert.equal(dry.entities.length, 0)

    const live = runJsMacro(doc, code, { dryRun: false })
    assert.equal(live.ok, true)
    assert.ok(live.entities.some((e: CadEntity) => e.solid3d?.kind === 'cone'))
    assert.ok(live.entities.some((e: CadEntity) => e.type === 'block' && e.attribs?.MARK === 'D1'))
  })

  it('runs all built-in SAMPLE_MACROS cleanly', () => {
    const doc = createDocument('Samples', false)
    for (const s of SAMPLE_MACROS) {
      const res = runCadScript(doc, s.mode, s.code)
      assert.equal(res.ok, true, `Sample "${s.id}" failed: ${res.error}`)
      assert.ok(res.addedCount > 0, `Sample "${s.id}" added 0 entities`)
    }
  })
})

describe('Zero-eval AutoLISP-lite v2', () => {
  it('stops evaluation when the wall clock exceeds maxMs', (t) => {
    const doc = createDocument('Timeout', false)
    const clock = t.mock.method(Date, 'now', () => 51)
    clock.mock.mockImplementationOnce(() => 0)
    const res = runLispLite(doc, '(+ 1 2) '.repeat(100), { maxMs: 50 })
    assert.equal(res.ok, false)
    assert.match(res.error, /execution time limit exceeded \(50ms\)/)
  })

  it('logs invalid solid kinds and incomplete commands without creating entities', () => {
    const doc = createDocument('InvalidCommands', false)
    const res = runLispLite(doc, '(command "SOLID3D" "unknown" 0 0 1) (command "LINE" 0 1)')
    assert.equal(res.addedCount, 0)
    assert.ok(res.logs.includes('Unsupported SOLID3D kind: unknown'))
    assert.ok(res.logs.includes('Unsupported LISP command: LINE'))
  })

  it('supports defun, if, cond, when, while, foreach, lists, trig, and command helpers', () => {
    const doc = createDocument('LispV2', false)
    const code = `
      (defun add-peg (cx cy r)
        (command "CIRCLE" cx cy r))
      (setq pts (list 0 4 8))
      (foreach px pts
        (if (> px 0)
          (add-peg px (round (sin (/ pi 2))) 0.5)
          (add-peg px 0 1.0)))
      (setq k 0)
      (while (< k 2)
        (command "LINE" k 0 k 3)
        (setq k (+ k 1)))
      (command "SOLID3D" "box" 5 5 4 3 2 0)
      (cond
        ((= (length pts) 3) (princ (strcat "len=" (rtos (length pts) 0))))
        (T (princ "bad")))
    `
    const res = runLispLite(doc, code)
    assert.equal(res.ok, true, res.error)
    assert.equal(res.addedCount, 6) // 3 circles + 2 lines + 1 solid3d box
    assert.ok(res.logs.some((l: string) => l.includes('len=3')))
    assert.ok(res.entities.some((e: CadEntity) => e.solid3d?.kind === 'box'))
  })

  it('reports syntax errors with line numbers and stops infinite recursion', () => {
    const doc = createDocument('LispErr', false)
    const unclosed = runLispLite(doc, ';\n(setq x 1\n(+ x 2')
    assert.equal(unclosed.ok, false)
    assert.ok(typeof unclosed.errorLine === 'number' && unclosed.errorLine >= 2)
    assert.match(unclosed.error, /Unclosed/i)

    const extra = runLispLite(doc, '(setq x 1))')
    assert.equal(extra.ok, false)
    assert.equal(extra.errorLine, 1)

    const rec = runLispLite(doc, '(defun boom (n) (boom (+ n 1))) (boom 0)')
    assert.equal(rec.ok, false)
    assert.match(rec.error, /depth/i)
  })
})

describe('CadPluginApi & Agent Tool Bus', () => {
  it('preserves parameter choices and isolates synchronous tool errors', (t) => {
    clearCadPlugins()
    t.after(() => clearCadPlugins())
    registerCadPlugin({
      id: 'test.plugin',
      name: 'Test',
      version: '0.1.0',
      description: 'Test plugin',
      permissions: ['read:doc'],
      tools: [
        {
          name: 'test.measure',
          description: 'Measure',
          permissions: ['read:doc'],
          parameters: {
            unit: { type: 'string', description: 'Unit', enum: ['mm', 'cm'], default: 'mm' },
          },
          dryRunSupported: true,
          execute: () => { throw new Error('Measurement failed') },
        },
      ],
    })

    const [schema] = exportAgentToolSchemas()
    assert.deepEqual(schema.inputSchema.properties.unit.enum, ['mm', 'cm'])
    assert.equal(schema.inputSchema.properties.unit.default, 'mm')

    const doc = createDocument('PluginError', false)
    const result = invokeCadTool(doc, 'test.measure', {}, { dryRun: true })
    assert.equal(result.ok, false)
    assert.equal(result.error, 'Measurement failed')
    assert.equal(result.dryRun, true)
    assert.deepEqual([result.addedCount, result.modifiedCount, result.deletedCount], [0, 0, 0])
  })

  it('registers plugins, exports MCP/LLM schemas, enforces permissions, and supports dry-run', () => {
    clearCadPlugins()
    registerBuiltinCorePlugin()
    assert.equal(listCadPlugins().length, 1)
    assert.ok(listCadTools().length >= 4)

    const schemas = exportAgentToolSchemas()
    assert.ok(schemas.some((s: { name: string }) => s.name === 'cad.run_js_macro'))
    assert.ok(schemas.every((s: { inputSchema: { type: string } }) => s.inputSchema.type === 'object'))

    const doc = createDocument('PluginDoc', false)
    doc.entities = [makeLine('orig')]

    // Missing permission must fail safely
    const denied = invokeCadTool(doc, 'cad.run_js_macro', { code: 'cad.line(0,0,1,1);' }, { grantedPermissions: ['read:doc'] })
    assert.equal(denied.ok, false)
    assert.match(denied.error, /Missing permission/)

    // Dry-run must not alter doc
    const preview = invokeCadTool(doc, 'cad.generate_from_prompt', { prompt: 'box 6x4x3 m' }, { dryRun: true })
    assert.equal(preview.ok, true)
    assert.equal(preview.dryRun, true)
    assert.equal(doc.entities.length, 1)

    // Undeclared permission in custom manifest must throw
    assert.throws(() =>
      registerCadPlugin({
        id: 'bad.plugin',
        name: 'Bad',
        version: '0.1.0',
        description: 'bad',
        permissions: ['read:doc'],
        tools: [
          {
            name: 'bad.write',
            description: 'nope',
            permissions: ['write:entities'],
            parameters: {},
            dryRunSupported: true,
            execute: () => ({ ok: true, logs: [], addedCount: 0, modifiedCount: 0, deletedCount: 0, dryRun: false }),
          },
        ],
      }),
    )

    assert.equal(unregisterCadPlugin(BUILTIN_CORE_PLUGIN.id), true)
    clearCadPlugins()
  })
})
