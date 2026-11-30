import { describe, expect, it } from 'vitest'
import { addressUrl } from './store'

describe('addressUrl', () => {
  it('takes a URL as it is', () => {
    expect(addressUrl(' https://example.com/a ')).toBe('https://example.com/a')
    expect(addressUrl('about:blank')).toBe('about:blank')
  })
  it('makes a host a URL: http for this computer, https for the rest', () => {
    expect(addressUrl('localhost:3000/x')).toBe('http://localhost:3000/x')
    expect(addressUrl('127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    expect(addressUrl('example.com')).toBe('https://example.com')
  })
  it('searches for words', () => {
    expect(addressUrl('rust async book')).toBe('https://www.google.com/search?q=rust+async+book')
    expect(addressUrl('什么')).toBe('https://www.google.com/search?q=%E4%BB%80%E4%B9%88')
    expect(addressUrl('   ')).toBeNull()
  })
})
