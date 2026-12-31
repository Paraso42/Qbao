// ============================================================
// aiMaterials.js — 章节复习资料管理（v3.32 P2.1 自 stores/ai.js 拆分）
// chapterMaterials 元数据存 state（随同步走），二进制体存 IndexedDB。
// 工厂接收 { data, ui } store 实例；返回全部资料操作函数。
// ============================================================
import { generateMaterialId } from './utils'
import { idbStoreMaterial, idbDeleteMaterial, idbGetMaterial } from './materialsDb'
import { fetchWithAuth, readApiErrorSafe } from './api'
import * as filesApi from './filesApi'
import { AI_IMAGE_EXTS, AI_MAX_IMAGES, AI_IMAGE_MAX_BYTES, isAiImageName } from './aiImages'

function getExtIcon(name) {
  const ext = (name || '').split('.').pop().toLowerCase()
  if (ext === 'pdf') return 'file'
  if (ext === 'doc' || ext === 'docx') return 'edit'
  if (ext === 'ppt' || ext === 'pptx') return 'chart'
  if (ext === 'txt' || ext === 'md') return 'file'
  if (AI_IMAGE_EXTS.indexOf(ext) !== -1) return 'file'
  return 'paperclip'
}

export function createMaterialManager({ data, ui }) {
  function getChapterMaterials(cid) {
    if (!data.state.chapterMaterials) data.state.chapterMaterials = {}
    return data.state.chapterMaterials[cid] || []
  }

  function saveChapterMaterials(cid, materials) {
    if (!data.state.chapterMaterials) data.state.chapterMaterials = {}
    data.state.chapterMaterials[cid] = materials
    data.saveState()
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = reject
      reader.readAsDataURL(file)
    })
  }

  function isUsableMaterial(m) {
    return !!m && !m._needsResave && (isAiImageName(m.name) || m._poolFile === true)
  }

  function poolMaterial(file) {
    return {
      name: file.originalName,
      size: file.fileSize,
      addedAt: Date.now(),
      id: 'pool_' + file.id,
      _poolFile: true,
      _poolFileId: file.id,
      expiresAt: file.poolExpiresAt || null,
    }
  }

  // 文件已经在本人的有效文件池中时，上传接口返回 existingFileId；复用该文件并
  // 补上章节关联，不创建同名副本，也不退回本机资料。
  async function uploadDocumentToChapter(file, chapterId) {
    try {
      const up = await filesApi.uploadFile(file, chapterId)
      return up.file
    } catch (e) {
      if (e && e.existingFileId) {
        const assigned = await filesApi.assignFile(e.existingFileId, chapterId)
        return assigned.file
      }
      throw e
    }
  }

  async function addMaterialFiles(chapterId, fileList) {
    const ch = data.state.chapters[chapterId]
    if (!ch) { ui.toast('请先选择章节', 'err'); return }
    const materials = getChapterMaterials(chapterId)
    const allowedExts = ['pdf', 'doc', 'docx', 'pptx', 'txt', 'md'].concat(AI_IMAGE_EXTS)
    let imageCount = materials.filter((m) => isAiImageName(m.name)).length
    let added = 0
    for (const f of fileList) {
      const ext = f.name.split('.').pop().toLowerCase()
      if (allowedExts.indexOf(ext) === -1) { ui.toast(f.name + ' 类型不支持，已跳过', 'info'); continue }
      const isImage = isAiImageName(f.name)
      const maxBytes = isImage ? AI_IMAGE_MAX_BYTES : 20 * 1024 * 1024
      if (f.size > maxBytes) {
        ui.toast(f.name + ' 超过' + Math.round(maxBytes / 1024 / 1024) + 'MB，已跳过', 'info')
        continue
      }
      if (isImage && imageCount >= AI_MAX_IMAGES) {
        ui.toast('每章最多使用 ' + AI_MAX_IMAGES + ' 张图片，已跳过 ' + f.name, 'info')
        continue
      }
      if (materials.find((m) => m.name === f.name && m.size === f.size && isUsableMaterial(m))) {
        ui.toast(f.name + ' 已存在，已跳过', 'info')
        continue
      }
      if (isImage) {
        const dataUrl = await readFileAsDataUrl(f)
        const mid = generateMaterialId()
        materials.push({ name: f.name, size: f.size, addedAt: Date.now(), id: mid, type: f.type || '' })
        saveChapterMaterials(chapterId, materials)
        try { await idbStoreMaterial(mid, dataUrl) } catch (e) {
          ui.toast('保存资料失败：' + f.name, 'err')
          materials.pop()
          saveChapterMaterials(chapterId, materials)
          continue
        }
        added++
        imageCount++
        continue
      }
      // 文档只有文件池一份：上传并关联成功后才成为可用资料，不再先存本机再出题。
      try {
        const saved = await uploadDocumentToChapter(f, chapterId)
        const ref = poolMaterial(saved)
        if (!materials.some((m) => m._poolFile && String(m._poolFileId) === String(ref._poolFileId))) {
          materials.push(ref)
          saveChapterMaterials(chapterId, materials)
          added++
        }
      } catch (e) {
        ui.toast((e && e.message) || (f.name + ' 上传失败'), 'err')
      }
    }
    if (added > 0 && ch) ch._hasNewFilesSinceLastGen = true
    data.saveState()
  }

  async function removeMaterial(chapterId, idx) {
    const materials = getChapterMaterials(chapterId)
    const target = materials[idx]
    if (!target) return
    if (target._poolFile) {
      try {
        await filesApi.unassignFileFromChapter(target._poolFileId, chapterId)
      } catch (e) {
        ui.toast('移除资料失败：' + (e.message || '请稍后重试'), 'err')
        return
      }
    } else {
      await idbDeleteMaterial(target.id)
    }
    // 请求期间列表可能已改变；只移除仍指向原对象的一项。
    const at = materials.indexOf(target)
    if (at >= 0) materials.splice(at, 1)
    saveChapterMaterials(chapterId, materials)
  }

  // 过期/删除的文件池文件不再显示在复习资料里：移除 chapterMaterials 中
  // 已不在文件池（名称+大小不匹配）的 _poolFile 条目。
  function reconcilePoolMaterials(chapterId, poolFiles) {
    const materials = getChapterMaterials(chapterId)
    const active = (poolFiles || []).filter((f) => Array.isArray(f.chapterIds) &&
      f.chapterIds.map(String).includes(String(chapterId)))
    const byId = new Map(active.map((f) => [String(f.id), f]))
    const kept = []
    for (const m of materials) {
      if (isAiImageName(m.name)) { kept.push(m); continue }
      let f = m._poolFile ? byId.get(String(m._poolFileId)) : null
      if (!f) {
        // 旧版记录没有服务端 ID；只有当前章节中唯一同名同大小的有效文件才能证明
        // 它仍然存在。不能随便拿文件池中另一份同名文件替它续命。
        const matches = active.filter((x) => x.originalName === m.name && Number(x.fileSize) === Number(m.size))
        if (matches.length === 1) f = matches[0]
      }
      if (f) {
        kept.push({ ...m, ...poolMaterial(f), addedAt: m.addedAt || Date.now(), _needsResave: false })
      } else if (m._poolFile) {
        // 已到期或已删除的文件直接退出资料列表。
      } else {
        // 旧版本机文档：保留文件供用户主动重新保存，但任何出题逻辑都不再采用它。
        kept.push({ ...m, _needsResave: true })
      }
    }
    if (kept.length !== materials.length) {
      saveChapterMaterials(chapterId, kept)
      return true
    }
    if (kept.some((m, i) => m !== materials[i]) && JSON.stringify(kept) !== JSON.stringify(materials)) {
      saveChapterMaterials(chapterId, kept)
      return true
    }
    return false
  }

  async function refreshPoolMaterials(chapterId) {
    try {
      const res = await filesApi.listFiles({ pool: true })
      reconcilePoolMaterials(chapterId, (res && res.files) || [])
      return true
    } catch (e) {
      return false
    }
  }

  async function retryMaterial(chapterId, material) {
    if (!material || !material._needsResave) return
    const dataUrl = await idbGetMaterial(material.id)
    if (!dataUrl) { ui.toast('本机原文件已不存在，请重新添加', 'err'); return }
    try {
      const comma = dataUrl.indexOf(',')
      const bin = atob(dataUrl.slice(comma + 1))
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const file = new File([bytes], material.name, { type: material.type || 'application/octet-stream' })
      const saved = await uploadDocumentToChapter(file, chapterId)
      const materials = getChapterMaterials(chapterId)
      const at = materials.indexOf(material)
      if (at >= 0) materials.splice(at, 1)
      if (!materials.some((m) => m._poolFile && String(m._poolFileId) === String(saved.id))) {
        materials.push(poolMaterial(saved))
      }
      saveChapterMaterials(chapterId, materials)
      await idbDeleteMaterial(material.id)
      ui.toast('资料已重新保存，有效期 7 天', 'ok')
    } catch (e) {
      ui.toast('重新保存失败：' + (e.message || '请稍后重试'), 'err')
    }
  }

  async function assignPoolFileToChapter(chapterId, fileId) {
    const res = await fetchWithAuth('/files/' + fileId + '/assign', {
      method: 'POST',
      body: JSON.stringify({ chapterId })
    })
    if (!res || !res.ok) {
      const err = await readApiErrorSafe(res, '分配失败')
      throw new Error(err)
    }
    const data2 = await res.json()
    const f = data2.file
    const materials = getChapterMaterials(chapterId)
    // 同一章节重复关联同一池文件 → 幂等提示，不重复添加（多章节关联后更易误点）
    if (materials.some((m) => m._poolFile && String(m._poolFileId) === String(f.id))) {
      ui.toast('该文件已关联本章节', 'info')
      return
    }
    materials.push(poolMaterial(f))
    saveChapterMaterials(chapterId, materials)
    const ch = data.state.chapters[chapterId]
    if (ch) ch._hasNewFilesSinceLastGen = true
    data.saveState()
  }

  return {
    getChapterMaterials, saveChapterMaterials, getExtIcon,
    addMaterialFiles, removeMaterial, reconcilePoolMaterials, assignPoolFileToChapter,
    isUsableMaterial, refreshPoolMaterials, retryMaterial,
  }
}
