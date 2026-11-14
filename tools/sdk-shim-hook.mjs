// Node 模块解析钩子：把虚拟模块 echo:plugin-sdk 映射到本地测试替身
// （宿主运行时在 QML 引擎中注册该模块；Node 自测通过此钩子提供同语义实现）
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'echo:plugin-sdk') {
    return { shortCircuit: true, url: new URL('./sdk-shim.mjs', import.meta.url).href }
  }
  return nextResolve(specifier, context)
}
