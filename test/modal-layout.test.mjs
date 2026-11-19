import test from 'node:test'
import assert from 'node:assert/strict'
import { layoutFixture } from './modal-layout-fixture.mjs'

test('window modals use fixed viewport anchoring and the fixture reads real client code', () => {
  const html = layoutFixture()
  assert.match(html, /\.dsan-overlay\{position:fixed;inset:0;/)
  assert.match(html, /function Modal\(/)
  assert.match(html, /dsan-page dsan-note-page/)
  assert.match(html, /getBoundingClientRect\(\)/)
})
