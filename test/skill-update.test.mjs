import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFileSurfaceStore } from '../surface-persistence.js'
import { checkSkillUpdate, installSkill, skillDifference } from '../skill-update.js'

test('first open per day compares contents, not version or mtime, and prompts once', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsan-skill-update-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'bundled.md'), target = path.join(root, 'installed.md')
  fs.writeFileSync(source, '# current skill\n')
  fs.writeFileSync(target, '# changed by user\n')
  const store = createFileSurfaceStore({ root })
  const first = checkSkillUpdate({ source, target, store, day: '2026-11-13' })
  assert.equal(first.title, '随记 Skill 可更新')
  assert.doesNotMatch(first.body, /Surface|备份|旧版本/)
  assert.equal(checkSkillUpdate({ source, target, store, day: '2026-11-13' }), null)
  store.close(first.id)
  const nextDay = checkSkillUpdate({ source, target, store, day: '2026-11-14' })
  assert.notEqual(first.id, nextDay.id)
  assert.equal(store.list().queue.length, 1)
})

test('uninstalled and identical skills stay silent; installation directly overwrites without backup', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsan-skill-install-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'bundled.md'), target = path.join(root, 'global', 'SKILL.md')
  fs.writeFileSync(source, '# current skill\n')
  const store = createFileSurfaceStore({ root })
  assert.equal(checkSkillUpdate({ source, target, store, day: '2026-11-13' }), null)
  installSkill({ source, target })
  assert.equal(skillDifference(source, target).different, false)
  assert.equal(checkSkillUpdate({ source, target, store, day: '2026-11-14' }), null)
  fs.writeFileSync(target, 'custom')
  installSkill({ source, target })
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(source, 'utf8'))
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['SKILL.md'])
})


test('Skill installation includes its connector and detects script-only updates or missing helpers', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsan-skill-resource-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'bundled', 'SKILL.md'), target = path.join(root, 'global', 'SKILL.md')
  fs.mkdirSync(path.join(root, 'bundled', 'scripts'), { recursive: true })
  fs.writeFileSync(source, '# skill')
  const script = path.join(root, 'bundled', 'scripts', 'connect.py'), installed = path.join(root, 'global', 'scripts', 'connect.py')
  fs.writeFileSync(script, 'print("connector-v1")')
  installSkill({ source, target })
  assert.equal(fs.readFileSync(installed, 'utf8'), fs.readFileSync(script, 'utf8'))
  assert.equal(skillDifference(source, target).different, false)
  fs.writeFileSync(script, 'print("connector-v2")')
  assert.equal(skillDifference(source, target).different, true)
  installSkill({ source, target })
  assert.equal(skillDifference(source, target).different, false)
  fs.unlinkSync(installed)
  assert.equal(skillDifference(source, target).different, true)
  installSkill({ source, target })
  assert.deepEqual(fs.readdirSync(path.dirname(installed)), ['connect.py'])
  assert.deepEqual(fs.readdirSync(path.dirname(target)).sort(), ['SKILL.md', 'scripts'])
})

test('installing connector resources refuses a symlink destination without overwriting unrelated files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsan-skill-link-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'bundled', 'SKILL.md'), target = path.join(root, 'global', 'SKILL.md')
  for (const dir of ['bundled/scripts', 'global', 'outside']) fs.mkdirSync(path.join(root, dir), { recursive: true })
  fs.writeFileSync(source, '# new skill'); fs.writeFileSync(path.join(root, 'bundled/scripts/connect.py'), 'new helper')
  fs.writeFileSync(target, '# old skill'); fs.writeFileSync(path.join(root, 'outside/connect.py'), 'unrelated')
  fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'global/scripts'), 'dir')
  assert.throws(() => installSkill({ source, target }), /符号链接/)
  assert.equal(fs.readFileSync(path.join(root, 'outside/connect.py'), 'utf8'), 'unrelated')
  assert.equal(fs.readFileSync(target, 'utf8'), '# old skill')
})
