export const TAILWIND_BROWSER_URL = '/vendor/tailwindcss-browser.js'
export const TAILWIND_MARKER = '<!--hachimi:tailwind-->'

let cachedScript: string | null = null
let inflightRequest: Promise<string> | null = null

export function detectNeedsTailwind(html: string): boolean {
  return html.includes(TAILWIND_MARKER)
}

export async function loadTailwindBrowserScript(
  fetcher: (input: string) => Promise<Response> = (input) => fetch(input),
): Promise<string> {
  if (cachedScript !== null) return cachedScript
  if (inflightRequest) return inflightRequest
  const request = fetcher(TAILWIND_BROWSER_URL)
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`Failed to load bundled Tailwind runtime (${response.status})`)
      }
      const text = await response.text()
      cachedScript = text
      return text
    })
    .finally(() => {
      if (inflightRequest === request) inflightRequest = null
    })
  inflightRequest = request
  return request
}

export function resetTailwindScriptCacheForTest(): void {
  cachedScript = null
  inflightRequest = null
}
