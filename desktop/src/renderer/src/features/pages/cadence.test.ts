import { describe as group, expect, it } from 'vitest'
import { cadenceJson, daily, describe, every, parseTime, picked, valid, weekly } from './cadence'

group('cadence', () => {
  it('reads a time as people type it', () => {
    expect(parseTime('9')).toEqual([9, 0])
    expect(parseTime(' 9:30 ')).toEqual([9, 30])
    expect(parseTime('09.05')).toEqual([9, 5])
    expect(parseTime('9：30')).toEqual([9, 30])
    expect(parseTime('930')).toEqual([9, 30])
    expect(parseTime('2130')).toEqual([21, 30])
    expect(parseTime('24:00')).toBeNull()
    expect(parseTime('9:60')).toBeNull()
    expect(parseTime('九点')).toBeNull()
    expect(parseTime('')).toBeNull()
  })

  it('writes cron from the form', () => {
    expect(every(15)).toBe('*/15 * * * *')
    expect(every(60)).toBe('0 * * * *')
    expect(every(360)).toBe('0 */6 * * *')
    expect(every(45)).toBe('every:2700000')
    expect(every(300)).toBe('every:18000000')
    expect(every(2880)).toBe('every:172800000')
    expect(describe(every(45))).toBe('Every 45 minutes')
    expect(describe(every(300))).toBe('Every 5 hours')
    expect(describe(every(1440))).toBe('Every day')
    expect(daily([9, 30])).toBe('30 9 * * *')
    expect(weekly([5, 1, 3], [18, 0])).toBe('0 18 * * 1,3,5')
    expect(weekly([1, 2, 3, 4, 5], [9, 0])).toBe('0 9 * * 1-5')
    expect(weekly([0, 1, 2, 3, 4, 5, 6], [9, 0])).toBe('0 9 * * *')
    expect(weekly([], [9, 0])).toBeNull()
  })

  it('fills the form again from an expression', () => {
    expect(picked('*/15 * * * *')).toEqual({ kind: 'every', count: 15, unit: 1 })
    expect(picked('0 * * * *')).toEqual({ kind: 'every', count: 1, unit: 60 })
    expect(picked('0 */6 * * *')).toEqual({ kind: 'every', count: 6, unit: 60 })
    expect(picked('every:172800000')).toEqual({ kind: 'every', count: 2, unit: 1440 })
    expect(picked('30 9 * * *')).toEqual({ kind: 'daily', time: [9, 30] })
    expect(picked('0 9 * * 1-5')).toEqual({ kind: 'weekly', days: [1, 2, 3, 4, 5], time: [9, 0] })
    expect(picked('0 9 1 * *')).toEqual({ kind: 'custom', expression: '0 9 1 * *' })
  })

  it('reads cron back in words', () => {
    expect(describe('*/30 * * * *')).toBe('Every 30 minutes')
    expect(describe('0 * * * *')).toBe('Every hour')
    expect(describe('30 9 * * *')).toBe('Every day at 9:30')
    expect(describe('0 9 * * 1-5')).toBe('Weekdays at 9:00')
    expect(describe('0 10 * * 0,6')).toBe('Weekends at 10:00')
    expect(describe('0 18 * * 1,3')).toBe('Mon, Wed at 18:00')
    expect(describe('0 18 * * 0,1,3')).toBe('Mon, Wed, Sun at 18:00')
    expect(describe('0 9 1 * *')).toBe('cron 0 9 1 * *')
    expect(describe('5 * * * *')).toBe('cron 5 * * * *')
  })

  it('sends an interval or cron with the zone', () => {
    expect(cadenceJson('every:60000')).toEqual({ type: 'every', everyMs: 60000 })
    expect(cadenceJson('0 9 * * *', 'Asia/Shanghai')).toEqual({
      type: 'cron',
      expression: '0 9 * * *',
      timezone: 'Asia/Shanghai',
    })
    expect(valid('0 9 * * 1-5')).toBe(true)
    expect(valid('0 9 * *')).toBe(false)
    expect(valid('every:1000')).toBe(false)
  })
})

group('cadence in Chinese', () => {
  it('reads back in Chinese words', () => {
    expect(describe(every(45), true)).toBe('每 45 分钟')
    expect(describe(every(1440), true)).toBe('每天')
    expect(describe('0 * * * *', true)).toBe('每小时')
    expect(describe('0 */6 * * *', true)).toBe('每 6 小时')
    expect(describe('30 9 * * *', true)).toBe('每天 9:30')
    expect(describe('0 9 * * 1-5', true)).toBe('工作日 9:00')
    expect(describe('0 10 * * 0,6', true)).toBe('周末 10:00')
    expect(describe('0 18 * * 0,1,3', true)).toBe('每周一、三、日 18:00')
    expect(describe('0 18 * * 1,3', false)).toBe('Mon, Wed at 18:00')
  })
})
