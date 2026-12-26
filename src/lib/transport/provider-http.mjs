// Keep legacy imports loadable without retaining a provider network transport.
export async function forwardProviderHttp() {
  throw Object.assign(new Error('第三方上游已移除'), { status: 410, code: 'provider_removed' })
}
