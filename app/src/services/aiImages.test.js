import { describe, it, expect } from 'vitest'
import {
  isAiImageName,
  aiImageMime,
  imageExt,
  AI_IMAGE_EXTS,
  AI_MAX_IMAGES,
  AI_IMAGE_MAX_BYTES,
} from './aiImages'

describe('AI 图像资料前端限制', () => {
  it('识别 png/jpg/jpeg/webp 图片，忽略大小写', () => {
    expect(isAiImageName('截图.PNG')).toBe(true)
    expect(isAiImageName('scan.jpeg')).toBe(true)
    expect(isAiImageName('page-1.jpg')).toBe(true)
    expect(isAiImageName('figure.webp')).toBe(true)
    expect(isAiImageName('notes.pdf')).toBe(false)
    expect(isAiImageName('animation.gif')).toBe(false)
    expect(isAiImageName('')).toBe(false)
  })

  it('MIME 与扩展名映射', () => {
    expect(aiImageMime('a.png')).toBe('image/png')
    expect(aiImageMime('a.JPG')).toBe('image/jpeg')
    expect(aiImageMime('a.webp')).toBe('image/webp')
    expect(aiImageMime('a.gif')).toBe('')
    expect(imageExt('a.b.PNG')).toBe('png')
    expect(AI_IMAGE_EXTS).toContain('webp')
    expect(AI_MAX_IMAGES).toBe(6)
    expect(AI_IMAGE_MAX_BYTES).toBe(10 * 1024 * 1024)
  })
})
