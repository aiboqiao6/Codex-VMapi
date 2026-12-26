import type { TestChatResult } from './test-chat-types'

/** Use the complete response, with the legacy content log as a fallback. */
export function testResultText(result: TestChatResult | null): string {
  return (
    result?.text ||
    result?.log.find((line) => line.level === 'content')?.message ||
    ''
  )
}

/** Count Unicode code points, so supplementary characters do not count twice. */
export function testResultCharacters(result: TestChatResult | null): number {
  return Array.from(testResultText(result)).length
}
