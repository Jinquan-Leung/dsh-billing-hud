import assert from 'node:assert/strict'
import test from 'node:test'
import { loadPlugin } from './harness.mjs'

const { internals } = loadPlugin()
const { formatCost, formatAmount, symbolOf, sumWallets, joinWallets } = internals

test('formatCost keeps sub-cent precision and groups larger amounts', () => {
  assert.equal(formatCost(0), '¥0.00')
  assert.equal(formatCost(0.0042), '¥0.0042')
  assert.equal(formatCost(0.42), '¥0.420')
  assert.equal(formatCost(1.5), '¥1.50')
  assert.equal(formatCost(1234.5), '¥1,234.50')
  assert.equal(formatCost(1234.5, '$', 'en'), '$1,234.50')
  assert.equal(formatCost(1234.5, 'CNY ', 'en'), 'CNY 1,234.50')
  assert.equal(formatCost(Number.NaN), '¥0.00')
})

test('formatAmount mirrors the platform wallet rules', () => {
  assert.equal(formatAmount(0, '¥'), '¥0.00')
  assert.equal(formatAmount('12', '¥'), '¥12.00')
  assert.equal(formatAmount('1234.567', '¥'), '¥1,234.56', 'positive amounts truncate to cents')
  assert.equal(formatAmount(0.004, '¥'), '<¥0.01')
  assert.equal(formatAmount(-0.5, '¥'), '-¥0.50')
  assert.equal(formatAmount(-0.004, '¥'), '-¥0.01')
  assert.equal(formatAmount('nope', '¥'), null)
  assert.equal(formatAmount(12.5, '$', 'en'), '$12.50')
})

test('symbolOf falls back to the currency code plus a space', () => {
  assert.equal(symbolOf('CNY'), '¥')
  assert.equal(symbolOf('USD'), '$')
  assert.equal(symbolOf('EUR'), 'EUR ')
})

test('sumWallets adds per currency and keeps decimal strings', () => {
  const summed = sumWallets([
    { currency: 'CNY', balance: '10.10' },
    { currency: 'CNY', balance: '0.20' },
    { currency: 'USD', balance: '3' },
    { currency: 'CNY', balance: 'broken' },
  ])
  assert.deepEqual(summed, [{ currency: 'CNY', balance: '10.3' }, { currency: 'USD', balance: '3' }])
  assert.deepEqual(sumWallets(undefined), [])
})

test('joinWallets renders every wallet in one compact line', () => {
  assert.equal(joinWallets([{ currency: 'CNY', balance: '12.5' }]), '¥12.50')
  assert.equal(
    joinWallets([{ currency: 'CNY', balance: '12.5' }, { currency: 'USD', balance: '3' }]),
    '¥12.50 $3.00',
  )
  assert.equal(joinWallets([]), '')
  assert.equal(joinWallets(null), '')
})