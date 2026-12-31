// 面向用户的更新记录（同时用于设置里的更新记录与内容更新清单的更新说明）。
// 每次发布在顶部补一条：version 与 app/package.json 对齐；纯界面内容更新只递增
// app 版本并把 type 设为 content，桌面壳版本保持不变。
export const UPDATE_HISTORY = [
  {
    version: '3.44.1',
    date: '2027-01-01',
    type: 'content',
    title: 'AI 设置跟着账号走，换设备不用从头配',
    sections: [
      {
        title: 'AI 设置跨设备同步',
        items: [
          '环境提示词、供应商与模型、思考强度、AI 自动判定，以及自定义 API 地址、协议和模型列表会随同一账号同步；在新设备登录后自动取回。',
          '两台设备改过不同设置时逐项保留较新的修改，旧设备的默认值或旧设置不再覆盖新值。',
          'API 密钥仍只保存在当前设备，不上传账号，新设备首次仍需自行填写；设置页已明确显示这条提示。'
        ]
      }
    ]
  },
  {
    version: '3.43.1',
    date: '2026-12-30',
    type: 'content',
    title: '分享题目更好找了：按整轮、整章或答题历史选择',
    sections: [
      {
        title: '选好要分享的题目',
        items: [
          '题库右上角的「批量」改为「分享」；进入后可以直接勾选一整轮、一整章，或单独勾几道题。',
          '答题历史新增「分享题目」和每轮的「分享本轮」：可整轮分享，也可展开后逐题勾选。'
        ]
      }
    ]
  },
  {
    version: '3.43.0',
    date: '2026-12-30',
    type: 'installer',
    title: '界面内容更新也可以有版本号和更新记录了',
    sections: [
      {
        title: '界面版本',
        items: [
          '纯界面内容更新开始使用独立版本号（如 3.43.1、3.43.2），无需重新安装桌面客户端；桌面客户端版本仍单独显示。',
          '更新只涉及界面时，只需递增前端版本，不再被桌面壳版本校验挡住。'
        ]
      },
      {
        title: '内容更新由你决定',
        items: [
          '「检查更新」现在会同时检查桌面安装包与界面内容。有内容更新时显示更新说明，可选择「下载并应用」或「暂不」。',
          '下载并校验完成后自动刷新界面，无需重启客户端；后台自动检查只提示可用，不再擅自下载。',
          '设置 → 桌面端 → 软件更新会显示当前界面版本和可用内容更新，可随时回来下载。'
        ]
      },
      {
        title: '更新记录',
        items: [
          '设置 → 桌面端新增「更新记录」，按版本展示每次安装包更新和界面内容更新。'
        ]
      }
    ]
  },
  {
    version: '3.42.0',
    date: '2026-12-30',
    type: 'content',
    title: '出题任务列表更顺手',
    sections: [
      {
        title: '出题任务',
        items: [
          '任务弹窗改为「进行中 → 历史任务 → 失败任务」，历史与失败默认折叠。',
          '任务完成时给出一次提示；失败原因和「查看章节」仍保留在任务列表中。'
        ]
      }
    ]
  },
  {
    version: '3.42.0',
    date: '2026-12-30',
    type: 'installer',
    title: '聊天题目打包分享与出题失败提醒',
    sections: [
      {
        title: '题目分享',
        items: [
          '多题可打包为带标题的题包分享；好友可独立作答、保存进度并导入自己的章节。'
        ]
      },
      {
        title: 'AI 出题',
        items: [
          '出题失败会立即提醒，并在顶栏、侧栏与章节页保留可见入口。'
        ]
      }
    ]
  },
  {
    version: '3.41.0',
    date: '2026-12-29',
    type: 'installer',
    title: '不定项选择题',
    sections: [
      {
        title: '不定项选择题',
        items: [
          '设置中可配置选项数量、少选是否算部分正确；作答改为先选择后确认。',
          'AI 出题、题库导入、大考卷、聊天分享与统计均已支持不定项。'
        ]
      }
    ]
  },
  {
    version: '3.40.1',
    date: '2026-12-27',
    type: 'installer',
    title: 'AI 出题只走服务端，一轮任务只产生一轮题',
    sections: [
      {
        title: '出题与答题',
        items: [
          '移除本地出题队列，任务完成时由服务端原子生成一轮题，重复轮询不会复制。',
          '当前轮次固定，跨端同步与切换章节时不再误跳轮次或覆盖旧答案。'
        ]
      }
    ]
  },
  {
    version: '3.40.0',
    date: '2026-12-24',
    type: 'content',
    title: '答题字体设置与首次访问加载体验',
    sections: [
      {
        title: '答题字体',
        items: [
          '选项字号跟随“题目字体大小”设置并保持比题干小 2px，滑块下方可实时预览。'
        ]
      },
      {
        title: '加载体验',
        items: [
          '首次访问先显示启动占位，不再长时间白屏；公式排版改为挂载后异步加载。'
        ]
      }
    ]
  },
  {
    version: '3.40.0',
    date: '2026-12-24',
    type: 'installer',
    title: '桌面端：关闭到托盘与新消息提醒',
    sections: [
      {
        title: '桌面端',
        items: [
          '关闭窗口可选择每次询问、最小化到托盘或完全退出，并记住选择。',
          '聊天未读同步到托盘与任务栏数字角标，隐藏到托盘时仍会提醒。'
        ]
      }
    ]
  },
  {
    version: '3.39.0',
    date: '2026-12-23',
    type: 'installer',
    title: 'AI 高级设置与桌面端内容更新',
    sections: [
      {
        title: 'AI 高级设置',
        items: [
          '可自助配置兼容 OpenAI / Gemini 的接口地址、模型列表与能力覆盖，也可直接编辑配置文件。'
        ]
      },
      {
        title: '桌面端',
        items: [
          '上线免安装的界面内容更新机制，同一桌面壳版本内的前端小更新可在下次启动生效。'
        ]
      }
    ]
  }
]

export const UPDATE_TYPE_LABEL = {
  installer: '桌面安装包',
  content: '界面内容'
}

export function releaseNotesFor(version) {
  const hit = UPDATE_HISTORY.find((entry) => entry.version === String(version || ''))
  if (!hit) return { title: '', changes: [] }
  const changes = hit.sections.reduce((all, section) => {
    for (const item of section.items) all.push(section.title + '：' + item)
    return all
  }, [])
  return { title: hit.title, changes }
}
