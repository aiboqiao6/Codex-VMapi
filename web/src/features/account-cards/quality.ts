export const qualityLabels = {
  unknown: '未记录',
  normal: '正常',
  degraded: '降智',
} as const

export type Quality = keyof typeof qualityLabels
