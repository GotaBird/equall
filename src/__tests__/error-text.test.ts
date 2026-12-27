import { describe, it, expect } from 'vitest'
import { errorText } from '../utils/error-text.js'

describe('errorText', () => {
  it('gives the message of an error, or the thrown value as text', () => {
    expect(errorText(new Error('bad input'))).toBe('bad input')
    expect(errorText('bad input')).toBe('bad input')
    expect(errorText(undefined)).toBe('undefined')
  })

  it('never throws, whatever was thrown', () => {
    expect(errorText(Object.create(null))).toBe('unknown error')
    expect(errorText(Object.assign(new Error(), { message: 42 }))).toBe('42')
    expect(errorText(Object.assign(new Error(), { message: Object.create(null) }))).toBe('unknown error')
    expect(errorText(new Error(''))).toBe('unknown error')
  })

  it('stays on one line', () => {
    expect(errorText(new Error('first\r\n  second\n'))).toBe('first second')
  })

  it('cuts at the limit without splitting a character', () => {
    expect(errorText(new Error('a'.repeat(200)))).toBe('a'.repeat(100))
    expect(errorText(new Error('a'.repeat(200)), 120)).toBe('a'.repeat(120))
    expect(errorText(new Error('a'.repeat(99) + '😀b'))).toBe('a'.repeat(99) + '😀')
  })
})
