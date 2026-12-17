import { describe, expect, it } from 'bun:test'
import { getMimeType, withCharset } from '../src/mime-types.js'

describe('getMimeType', () => {
  it('maps a sample of extensions', () => {
    const expected: Record<string, string> = {
      'app.js': 'text/javascript',
      'app.mjs': 'text/javascript',
      'app.cjs': 'text/javascript',
      'site.webmanifest': 'application/manifest+json',
      'index.html': 'text/html',
      'feed.rss': 'application/rss+xml',
      'captions.vtt': 'text/vtt',
      'README.md': 'text/markdown',
      'photo.jxl': 'image/jxl',
      'clip.mov': 'video/quicktime',
      'playlist.m3u8': 'application/vnd.apple.mpegurl',
      'scene.glb': 'model/gltf-binary',
      'module.wasm': 'application/wasm',
      'font.ttc': 'font/collection',
    }
    for (const [file, type] of Object.entries(expected)) {
      expect([file, getMimeType(file)]).toEqual([file, type])
    }
  })

  it('reads the extension in any case, from a full path', () => {
    expect(getMimeType('/srv/public/LOGO.PNG')).toBe('image/png')
    expect(getMimeType('assets/App.JS')).toBe('text/javascript')
  })

  it('answers application/octet-stream for an unknown or missing extension', () => {
    expect(getMimeType('archive.bin')).toBe('application/octet-stream')
    expect(getMimeType('Makefile')).toBe('application/octet-stream')
  })
})

describe('withCharset', () => {
  it('adds utf-8 to text/*, JSON, JavaScript, XML and the +json / +xml suffixes', () => {
    for (const type of [
      'text/html',
      'text/javascript',
      'text/calendar',
      'application/json',
      'application/javascript',
      'application/xml',
      'image/svg+xml',
      'application/manifest+json',
      'application/rss+xml',
      'model/gltf+json',
    ]) {
      expect(withCharset(type)).toBe(`${type}; charset=utf-8`)
    }
  })

  it('compares the base type in any case', () => {
    expect(withCharset('Text/HTML')).toBe('Text/HTML; charset=utf-8')
    expect(withCharset('Application/LD+JSON')).toBe('Application/LD+JSON; charset=utf-8')
  })

  it('keeps a charset already there', () => {
    expect(withCharset('text/html; charset=iso-8859-1')).toBe('text/html; charset=iso-8859-1')
    expect(withCharset('text/plain;Charset=UTF-8')).toBe('text/plain;Charset=UTF-8')
  })

  it('leaves binary types alone', () => {
    for (const type of [
      'image/png',
      'application/octet-stream',
      'application/wasm',
      'model/gltf-binary',
      'font/woff2',
    ]) {
      expect(withCharset(type)).toBe(type)
    }
  })
})
