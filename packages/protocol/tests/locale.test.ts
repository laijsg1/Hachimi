import { describe, expect, it } from 'vitest'
import {
  defaultFallbackLocale,
  languagePreferenceSchema,
  matchSupportedLocale,
  parseAcceptLanguage,
  resolveLocale,
  supportedLocaleSchema,
  supportedLocales,
  withoutMarkdownImages,
} from '../src/index.ts'

describe('protocol locale schema and negotiation', () => {
  it('exposes supported locales and schemas', () => {
    expect(supportedLocales).toEqual(['zh-CN', 'en'])
    expect(defaultFallbackLocale).toBe('en')
    expect(supportedLocaleSchema.parse('zh-CN')).toBe('zh-CN')
    expect(supportedLocaleSchema.parse('en')).toBe('en')
    expect(supportedLocaleSchema.safeParse('zh-TW').success).toBe(false)
    expect(languagePreferenceSchema.parse('system')).toBe('system')
    expect(languagePreferenceSchema.parse('zh-CN')).toBe('zh-CN')
    expect(languagePreferenceSchema.parse('en')).toBe('en')
    expect(languagePreferenceSchema.safeParse('ja-JP').success).toBe(false)
  })

  it('matches Chinese and English variants and skips wildcards or unsupported tags', () => {
    for (const tag of ['zh-CN', 'zh-Hans', 'zh-SG', 'zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh', 'zh_TW', ' ZH_hant_hk ']) {
      expect(matchSupportedLocale([tag])).toBe('zh-CN')
    }
    for (const tag of ['en', 'en-US', 'en-GB', 'en_AU', ' EN-ca ']) {
      expect(matchSupportedLocale([tag])).toBe('en')
    }
    expect(matchSupportedLocale([])).toBeUndefined()
    expect(matchSupportedLocale(['', '*', 'ja-JP', 'fr-FR'])).toBeUndefined()
    expect(matchSupportedLocale(['*', 'ja-JP', 'zh-HK'])).toBe('zh-CN')
    expect(matchSupportedLocale(['fr-FR', 'en-GB', 'zh-CN'])).toBe('en')
    expect(matchSupportedLocale(['zh-TW', 'en-US'])).toBe('zh-CN')
  })

  it('resolves explicit preferences and falls back when system tags are unsupported', () => {
    expect(resolveLocale('zh-CN', ['en-US'])).toBe('zh-CN')
    expect(resolveLocale('en', ['zh-CN'])).toBe('en')
    expect(resolveLocale('system', ['zh-TW', 'en-US'])).toBe('zh-CN')
    expect(resolveLocale('system', ['en-GB', 'zh-CN'])).toBe('en')
    expect(resolveLocale('system', ['ja-JP', 'fr-FR'])).toBe('en')
    expect(resolveLocale('system', [], 'zh-CN')).toBe('zh-CN')
  })

  it('parses RFC 9110 Accept-Language headers with quality weights and fault tolerance', () => {
    expect(parseAcceptLanguage(undefined)).toBeUndefined()
    expect(parseAcceptLanguage('')).toBeUndefined()
    expect(parseAcceptLanguage('   ')).toBeUndefined()
    expect(parseAcceptLanguage('ja-JP, fr-FR;q=0.9')).toBeUndefined()
    expect(parseAcceptLanguage('*')).toBeUndefined()

    expect(parseAcceptLanguage('en-US;q=0.8, zh-CN;q=0.9')).toBe('zh-CN')
    expect(parseAcceptLanguage('fr-FR;q=0.9, en-GB;q=0.8, zh-CN;q=0.8')).toBe('en')
    expect(parseAcceptLanguage('zh-CN;q=0, en-US;q=0.5')).toBe('en')
    expect(parseAcceptLanguage('zh-CN;q=0')).toBeUndefined()
    expect(parseAcceptLanguage('zh-CN;q=0.000')).toBeUndefined()
    expect(parseAcceptLanguage('*;q=0.9, zh-TW;q=0.5')).toBe('zh-CN')
    expect(parseAcceptLanguage('zh-CN;q=1.5, en-US;q=0.4')).toBe('en')
    expect(parseAcceptLanguage('zh-CN;q=-0.2, en-US;q=abc, zh-HK;q=0.3')).toBe('zh-CN')
    expect(parseAcceptLanguage('zh-CN;q=0x1, en-US;q=.5')).toBe('en')
    expect(parseAcceptLanguage('zh-CN;q=, en-US')).toBe('en')
  })
})

describe('withoutMarkdownImages', () => {
  it('keeps default placeholder and supports custom localized placeholders', () => {
    const sample = '看下 <img src="https://example.com/a.png" alt="a"> 和 ![alt](https://example.com/b.png) 还有 <img'
    expect(withoutMarkdownImages(sample)).toBe('看下 图片 和 [alt](https://example.com/b.png) 还有 &lt;img')
    expect(withoutMarkdownImages(sample, 'Image')).toBe('看下 Image 和 [alt](https://example.com/b.png) 还有 &lt;img')
    expect(withoutMarkdownImages('<img src="a">', '$1 Image')).toBe('$1 Image')
  })
})
