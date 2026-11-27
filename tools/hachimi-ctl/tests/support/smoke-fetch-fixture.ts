const fetchFromNetwork = globalThis.fetch
globalThis.fetch = (input, init) => {
  if (input === 'https://example.com/') {
    return Promise.resolve(new Response('<title>Example Domain</title><p>Example Domain is a documentation fixture.</p>'))
  }
  return fetchFromNetwork(input, init)
}
