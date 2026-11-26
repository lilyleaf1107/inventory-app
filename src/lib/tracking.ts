/**
 * 快递单号识别：判断是不是单号、哪家快递、完不完整。
 * 规则来自实际使用的真实单号样本：
 *   极兔 JT5531798340095   = JT  + 13 位数字
 *   圆通 YT0709598390133   = YT  + 13 位数字
 *   德邦 DPK365097070216   = DPK + 12 位数字
 *   中通 79145855339938    = 14 位纯数字
 *   韵达 465714996603549   = 15 位纯数字
 *   申通 773444071831024   = 15 位纯数字
 *   邮政 9819597068602     = 13 位纯数字
 * 认不出的不拒绝，只提示核对（autoBind=false，需手动确认）。
 */

export interface TrackingAnalysis {
  /** 过滤掉非字母数字并统一大写（用于显示和存储，避免大小写导致查重对不上） */
  cleaned: string
  /** 位数 */
  length: number
  /** 快递名；空字符串 = 未识别 */
  courier: string
  /** 是否达到完整长度 */
  complete: boolean
  /** 是否允许自动绑定（仅识别出快递且完整时才为 true） */
  autoBind: boolean
  /** 页面展示用提示 */
  hint: string
}

/** 字母开头 + 固定数字位数的快递 */
const LETTER_RULES: { prefix: string; courier: string; digits: number }[] = [
  { prefix: 'DPK', courier: '德邦', digits: 12 },
  { prefix: 'JT', courier: '极兔', digits: 13 },
  { prefix: 'YT', courier: '圆通', digits: 13 },
]

/** 纯数字单号：按位数识别 */
const DIGIT_RULES: { length: number; courier: string }[] = [
  { length: 13, courier: '邮政' },
  { length: 14, courier: '中通' },
  { length: 15, courier: '韵达/申通' },
]

export function analyzeTracking(raw: string): TrackingAnalysis {
  const cleaned = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  const length = cleaned.length
  const upper = cleaned

  const base = { cleaned, length }

  if (!cleaned) {
    return { ...base, courier: '', complete: false, autoBind: false, hint: '等待扫码' }
  }

  // 字母开头的快递单号
  for (const rule of LETTER_RULES) {
    if (!upper.startsWith(rule.prefix)) continue
    const digits = cleaned.slice(rule.prefix.length)
    const digitsOk = /^\d*$/.test(digits)
    const complete = digitsOk && digits.length === rule.digits
    return {
      ...base,
      courier: rule.courier,
      complete,
      autoBind: complete,
      hint: complete
        ? `${rule.courier} · ${length} 位 · 完整`
        : digitsOk
          ? `${rule.courier} · 数字 ${digits.length}/${rule.digits} 位 · 不完整，继续扫`
          : `${rule.courier} · 数字部分混有字母，请核对`,
    }
  }

  // 纯数字单号
  if (/^\d+$/.test(cleaned)) {
    const rule = DIGIT_RULES.find((r) => r.length === length)
    if (rule) {
      return {
        ...base,
        courier: rule.courier,
        complete: true,
        autoBind: true,
        hint: `${rule.courier} · ${length} 位 · 完整`,
      }
    }
    return {
      ...base,
      courier: '',
      complete: false,
      autoBind: false,
      hint: `纯数字 ${length} 位 · 常见单号为 13/14/15 位，请核对`,
    }
  }

  // 其他字母数字组合：不拒绝，但不自动绑定
  if (length >= 10 && length <= 24) {
    return {
      ...base,
      courier: '',
      complete: true,
      autoBind: false,
      hint: `未识别快递 · ${length} 位 · 确认无误后点「绑定」`,
    }
  }

  return {
    ...base,
    courier: '',
    complete: false,
    autoBind: false,
    hint: `仅 ${length} 位 · 不完整，继续扫`,
  }
}
