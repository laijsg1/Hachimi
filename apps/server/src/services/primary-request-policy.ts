const browserRequest = /(?:打开|浏览|访问|操作|登录)(?:[^。！？\n]{0,24})(?:网站|网页|页面|浏览器|https?:\/\/)|(?:网页|页面|浏览器)(?:[^。！？\n]{0,16})(?:截图|表单|点击)|\b(?:open|visit|browse|navigate to|interact with)\s+(?:[^.!?\n]{0,30})\b(?:website|web page|browser|site|page|https?):?/iu
const browserNegation = /(?:不要|请勿|别)(?:[^。！？\n]{0,12})(?:打开|访问|浏览|操作)|\b(?:don't|do not|never)\s+(?:open|visit|browse|navigate)\b/iu

export function requestsBrowser(text: string) {
  return browserRequest.test(text) && !browserNegation.test(text)
}
