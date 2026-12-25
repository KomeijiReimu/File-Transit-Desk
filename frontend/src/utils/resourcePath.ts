// u 模式按码点匹配，Cs 只会命中未配对的 UTF-16 代理项。
export function hasInvalidPathCharacters(value: string): boolean {
  return /[\p{Cc}\p{Cs}\u2028\u2029\ufffd]/u.test(value)
}

// 仅检查文本，不改写路径；是否必填由调用方决定。
export function isResourcePathText(value: string): boolean {
  return !/^\s|\s$/u.test(value) && !hasInvalidPathCharacters(value)
}

export const resourcePathError = '路径首尾不能有空白，路径中不能有换行或无效字符。'
export const resourcePathPasteError = '粘贴内容含有换行或无效字符，请重新输入路径。'
